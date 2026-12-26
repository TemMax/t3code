/**
 * Runs team flows. A run accepted as a flow starts no provider turn; this service reads the run's
 * state, starts the steps the graph allows as threads of their own, and feeds what they return
 * back through `team-flow.apply`, which decides what happens next. It keeps nothing that a
 * restart would lose: every decision is on the run.
 */
import type { AgentTeamMember } from "@t3tools/contracts/agentTeam";
import { CommandId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2TeamFlowInput,
  OrchestrationV2TeamFlowRunState,
  OrchestrationV2TeamFlowStep,
  OrchestrationV2TeamFlowStepOutcome,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import {
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowNode,
  type TeamFlowUsage,
  addTeamFlowUsage,
  isTextOnlyTeamFlowAgent,
  teamFlowAgentLeanSession,
} from "@t3tools/contracts/teamFlow";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  teamFlowHasWorkToRecover,
  teamFlowNeedsBegin,
  teamFlowNodeOf,
  teamFlowScriptDigest,
  teamFlowScriptPaths,
  teamFlowSourceStep,
  teamFlowStepDecides,
  teamFlowStepExecution,
  teamFlowStepInputs,
  teamFlowStepOutcome,
  teamFlowStepOutputSchema,
  teamFlowStepsRunning,
  teamFlowStepsToLaunch,
  teamFlowTextStepOutputSchema,
  teamFlowWorkspaceStep,
} from "@t3tools/shared/teamFlowRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { TeamFlowExecution } from "../agentTeams/TeamFlowExecution.ts";
import * as TeamFlowStore from "../agentTeams/TeamFlowStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import { narrowerRuntimeMode, refuseMemberModePick } from "./agentTeam.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { TeamFlowSteps, type TeamFlowStepWorkspace } from "./TeamFlowSteps.ts";
import { TEAM_FLOW_WORKFLOW, teamFlowStepOrigin } from "./teamFlowRuns.ts";
import {
  teamFlowCompactPrompt,
  teamFlowPromptHasRequest,
  teamFlowEarlierAttempt,
  teamFlowStepPrompt,
} from "./teamFlowStepPrompt.ts";

export class TeamFlowRuntime extends Context.Service<
  TeamFlowRuntime,
  {
    /** Follows every flow run: picks up the ones a restart left, then each change. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Brings one run's work in line with its state. Safe to call any time, any number of times. */
    readonly reconcile: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
    /** Goes on with the flow runs a restart left: each counts the restart once. */
    readonly resume: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/TeamFlowRuntime") {}

const LAUNCH_CONCURRENCY = 4;
const TRANSCRIPT_MESSAGES = 40;
const TRANSCRIPT_MAX_CHARS = 60_000;

const isActive = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "preparing" || run.status === "starting" || run.status === "running";

const clipEnd = (text: string, max: number) =>
  text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;

type Outcome = OrchestrationV2TeamFlowStepOutcome;

/** A script does no model work: its usage is known, and zero. */
const SCRIPT_USAGE: TeamFlowUsage = { inputTokens: 0, outputTokens: 0, requests: 0 };

/** The key of a step attempt's work in this process. */
const workKey = (
  run: Pick<OrchestrationV2Run, "id">,
  step: Pick<OrchestrationV2TeamFlowStep, "key">,
) => `${run.id}|${step.key}`;

const submittedResult = (output: unknown) =>
  typeof output === "object" &&
  output !== null &&
  typeof (output as { result?: unknown }).result === "string"
    ? (output as { result: string }).result.trim()
    : "";

/** An answer that says nothing and chooses nothing is not a finished step. */
const answered = (outcome: Outcome): Outcome =>
  outcome.ok &&
  outcome.result.trim() === "" &&
  outcome.call === undefined &&
  outcome.fields === undefined &&
  outcome.route === undefined &&
  outcome.returnTo === undefined
    ? {
        ok: false,
        error: "The step ended without an answer.",
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
      }
    : outcome;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * A text-only answer read as the step's outcome: plain text is the result as it is; a structured
 * reply is read against the step's schema. A call is never taken from it: a text-only agent has
 * no session to wait in.
 */
const textOutcome = (text: string, structured: boolean): Outcome => {
  if (!structured) return answered({ ok: true, result: text.trim() });
  const parsed = decodeJson(text);
  if (Option.isNone(parsed))
    return { ok: false, error: "The text-only answer was not in the form its step asks for." };
  const { call: _call, ...outcome } = teamFlowStepOutcome(parsed.value, "");
  return answered(outcome);
};

/** The agent ids a graph's steps run, subflows included. */
const agentIdsOf = (graph: TeamFlow) =>
  new Set(
    [...graph.nodes, ...(graph.subflows ?? []).flatMap((subflow) => subflow.nodes)].flatMap(
      (node) => (node.agentId === undefined ? [] : [node.agentId]),
    ),
  );

/** Why `agent` cannot run here now, or undefined. */
function agentModelProblem(
  agent: TeamFlowAgent,
  providers: ReadonlyArray<ServerProvider>,
  projectEnabled: boolean,
): string | undefined {
  const { instanceId, model } = agent.modelSelection;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined)
    return `Agent "${agent.name}" runs on provider ${instanceId}, which is not set up on this server.`;
  if (!provider.enabled || !projectEnabled)
    return `Agent "${agent.name}" runs on provider ${instanceId}, which is turned off${provider.enabled ? " for this project" : ""}.`;
  if (!provider.installed)
    return `Agent "${agent.name}" runs on provider ${instanceId}, which is not installed.`;
  const listed = provider.models.some(
    (candidate) => candidate.slug === model || candidate.aliases?.includes(model) === true,
  );
  if (!listed && provider.modelsIncomplete !== true && provider.models.length > 0)
    return `Agent "${agent.name}" runs ${model}, which provider ${instanceId} does not offer.`;
  return undefined;
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* TeamFlowStore.TeamFlowStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const steps = yield* TeamFlowSteps;
  const execution = yield* TeamFlowExecution;
  const locks = yield* KeyedLock.make<RunId>();
  const watchers = yield* FiberSet.make<void, never>();
  // A script or text answer under way in this process, by its step attempt.
  const executing = yield* FiberMap.make<string, void, never>();
  const quiescence = yield* Quiescence;
  const watched = new Set<string>();
  const retryingStops = new Set<RunId>();

  const apply = (
    run: Pick<OrchestrationV2Run, "id" | "threadId">,
    commandId: string,
    input: OrchestrationV2TeamFlowInput,
  ) =>
    engine
      .dispatch({
        type: "team-flow.apply",
        commandId: CommandId.make(commandId),
        threadId: run.threadId,
        runId: run.id,
        input,
      })
      .pipe(
        Effect.as(true),
        // A stale input is refused and changes nothing: another one got there first.
        Effect.catchCause((cause) =>
          Effect.logDebug("A team flow input was not applied", {
            runId: run.id,
            input: input.type,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );

  const fail = (run: OrchestrationV2Run, state: OrchestrationV2TeamFlowRunState, reason: string) =>
    apply(run, `team-flow:${run.id}:fail:${state.updatedAt}`, { type: "fail", reason });

  /** The message the run answers. It stays on the thread: the run's state keeps only its text. */
  const messageOf = (run: OrchestrationV2Run) =>
    projections
      .getThreadRecords(run.threadId, ["messages"], { messageIds: [run.userMessageId] })
      .pipe(
        Effect.orDie,
        Effect.map(({ messages }) =>
          messages.find((candidate) => candidate.id === run.userMessageId),
        ),
      );

  /**
   * The threads the agents of this team last worked in for this thread, for `conversation` steps:
   * those of an agent that is still the same one, with the same provider, workspace and reach.
   */
  const carriedThreadsOf = Effect.fn("TeamFlowRuntime.carriedThreadsOf")(function* (
    run: OrchestrationV2Run,
    state: OrchestrationV2TeamFlowRunState,
    graph: TeamFlow,
  ) {
    const conversing = new Set(
      [graph, ...(graph.subflows ?? [])].flatMap(({ nodes }) =>
        nodes.flatMap((node) =>
          node.context === "conversation" && node.agentId !== undefined ? [node.agentId] : [],
        ),
      ),
    );
    if (conversing.size === 0) return undefined;
    const { runs } = yield* projections.getThreadRecords(run.threadId, ["runs"]).pipe(Effect.orDie);
    const previous = runs.findLast(
      (candidate) =>
        candidate.ordinal < run.ordinal && candidate.teamFlowRun?.flowId === state.flowId,
    )?.teamFlowRun;
    if (
      previous === undefined ||
      (previous.status !== "completed" &&
        previous.status !== "failed" &&
        previous.status !== "cancelled")
    )
      return undefined;
    const before = yield* store.get(previous.flowId, previous.version).pipe(Effect.option);
    if (Option.isNone(before)) return undefined;
    // An agent the previous run did not reach keeps the session it had before that run.
    const threads = new Map(
      [...(previous.carriedThreads ?? []), ...previous.agentThreads].map(
        ({ agentId, threadId }) => [agentId, threadId] as const,
      ),
    );
    return graph.agents.flatMap((agent) => {
      const threadId = conversing.has(agent.id) ? threads.get(agent.id) : undefined;
      const old = before.value.graph.agents.find((candidate) => candidate.id === agent.id);
      return threadId !== undefined &&
        old !== undefined &&
        old.modelSelection.instanceId === agent.modelSelection.instanceId &&
        (old.workspace ?? "thread") === (agent.workspace ?? "thread") &&
        old.subagents === agent.subagents &&
        // A lean session fixes its skills when the thread is created.
        JSON.stringify(teamFlowAgentLeanSession(before.value.graph, old)) ===
          JSON.stringify(teamFlowAgentLeanSession(graph, agent))
        ? [{ agentId: agent.id, threadId }]
        : [];
    });
  });

  /** The graph's pinned version, or why the run cannot begin. */
  const prepareBegin = Effect.fn("TeamFlowRuntime.prepareBegin")(function* (
    run: OrchestrationV2Run,
    state: OrchestrationV2TeamFlowRunState,
    thread: OrchestrationV2AppThread,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.orDie);
    if (!current.enableAgentTeams) {
      return {
        ok: false as const,
        reason:
          "Agent teams are turned off, so this team flow did not run. Turn them on in Settings and send the message again.",
      };
    }
    const message = yield* messageOf(run);
    if (message === undefined) {
      return { ok: false as const, reason: "The message this team flow answers was not found." };
    }
    if (message.context?.guest !== undefined) {
      return { ok: false as const, reason: "A guest's message cannot start a team flow." };
    }
    const pinned = yield* store.get(state.flowId, state.version).pipe(Effect.option);
    if (pinned._tag === "None") {
      return {
        ok: false as const,
        reason: `Version ${state.version} of team ${state.flowId} is not on this server, so the flow did not run. Pick the team again and send the message again.`,
      };
    }
    const graph = pinned.value.graph;
    const providers = yield* providerRegistry.getProviders;
    const compactAgents = new Set(
      [...graph.nodes, ...(graph.subflows ?? []).flatMap((subflow) => subflow.nodes)].flatMap(
        (node) => (node.context === "compact" && node.agentId !== undefined ? [node.agentId] : []),
      ),
    );
    for (const agentId of agentIdsOf(graph)) {
      const agent = graph.agents.find((candidate) => candidate.id === agentId);
      if (agent === undefined) {
        return {
          ok: false as const,
          reason: `A step names agent ${agentId}, which the team lacks.`,
        };
      }
      const problem = agentModelProblem(
        agent,
        providers,
        resolveProjectProviderInstanceEnabled(
          current,
          thread.projectId,
          agent.modelSelection.instanceId,
        ),
      );
      if (problem !== undefined) {
        return { ok: false as const, reason: `${problem} The flow did not run.` };
      }
      // A text-only agent and a compact handoff need a tool-free answer: never a full turn instead.
      if (isTextOnlyTeamFlowAgent(agent) || compactAgents.has(agent.id)) {
        const textProblem = yield* execution.textProblem(agent.modelSelection, thread.projectId);
        if (textProblem !== undefined) {
          return {
            ok: false as const,
            reason: `Agent "${agent.name}" ${isTextOnlyTeamFlowAgent(agent) ? "is text-only" : "goes on from a summary"}, which needs a tool-free answer: ${textProblem} The flow did not run.`,
          };
        }
      }
      const member: AgentTeamMember = {
        role: "general",
        name: agent.name,
        modelSelection: agent.modelSelection,
        required: false,
      };
      const modeProblem = yield* refuseMemberModePick({
        member,
        runtimeMode: modeFor(thread, agent),
        parent: thread,
        providers,
      }).pipe(
        Effect.as(undefined),
        Effect.catch((failure) => Effect.succeed(failure.message)),
      );
      if (modeProblem !== undefined) {
        return {
          ok: false as const,
          reason: `Agent "${agent.name}" cannot run within this thread's access: ${modeProblem}`,
        };
      }
    }
    const prepared = {
      ok: true as const,
      graph,
      request: message.text,
      carriedThreads: yield* carriedThreadsOf(run, state, graph),
    };
    const paths = teamFlowScriptPaths(graph);
    if (paths.length === 0) return prepared;
    // Before any step works, so no agent of this run can have changed what a person approves.
    const digests = yield* execution.pinScripts({ thread, paths }).pipe(Effect.result);
    if (digests._tag === "Failure") {
      return {
        ok: false as const,
        reason: `Could not read this team's scripts: ${digests.failure.reason} The flow did not run.`,
      };
    }
    return { ...prepared, scriptDigests: digests.success };
  });

  const transcriptOf = Effect.fn("TeamFlowRuntime.transcriptOf")(function* (
    run: OrchestrationV2Run,
  ) {
    const { messages } = yield* projections
      .getThreadRecords(run.threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        completedRunMessagesOnly: true,
        recentMessageLimit: TRANSCRIPT_MESSAGES,
      })
      .pipe(Effect.orDie);
    const before = messages
      .filter(
        (message) =>
          message.id !== run.userMessageId &&
          message.runId !== run.id &&
          message.context?.guest === undefined &&
          message.text.trim() !== "",
      )
      .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.text.trim()}`)
      .join("\n\n");
    return clipEnd(before, TRANSCRIPT_MAX_CHARS);
  });

  /** The thread a step goes on in, or undefined for a new one. */
  const threadFor = (
    state: OrchestrationV2TeamFlowRunState,
    step: OrchestrationV2TeamFlowStep,
    node: TeamFlowNode,
    agent: TeamFlowAgent,
  ): ThreadId | undefined => {
    if (step.threadId !== undefined) return step.threadId;
    const agentThread = state.agentThreads.find((entry) => entry.agentId === agent.id)?.threadId;
    // A consulted agent answers where it already worked, with what it knows.
    if (step.callerKey !== undefined) return agentThread;
    if (node.context === "continue") return agentThread;
    if (node.context === "compact" || node.context === "from-step") return undefined;
    if (step.feedback !== undefined && node.context !== "fresh") {
      return state.steps.findLast(
        (candidate) =>
          candidate.nodeId === step.nodeId &&
          candidate.callerKey === undefined &&
          candidate.key !== step.key &&
          candidate.threadId !== undefined &&
          candidate.scope.join("/") === step.scope.join("/"),
      )?.threadId;
    }
    return node.context === "conversation" ? agentThread : undefined;
  };

  /**
   * The session an agent used for the thread's previous message to this team, while it still is
   * what a new one would be: the same access and workspace, and free. Never a reason to fail.
   */
  const carriedSession = Effect.fn("TeamFlowRuntime.carriedSession")(function* (
    state: OrchestrationV2TeamFlowRunState,
    thread: OrchestrationV2AppThread,
    agent: TeamFlowAgent,
    launchKey: string,
  ) {
    const threadId = state.carriedThreads?.find((entry) => entry.agentId === agent.id)?.threadId;
    if (threadId === undefined) return undefined;
    const session = yield* steps.earlierSession(threadId, launchKey).pipe(Effect.option);
    if (Option.isNone(session) || session.value === undefined) return undefined;
    const { runtimeMode, worktreePath } = session.value;
    if (runtimeMode !== modeFor(thread, agent)) return undefined;
    const sameWorkspace =
      agent.workspace === "isolated"
        ? worktreePath !== null && worktreePath !== thread.worktreePath
        : worktreePath === thread.worktreePath;
    return sameWorkspace ? threadId : undefined;
  });

  /**
   * The session a `from-step` step goes on in: its source's thread, while nothing but the source
   * and this step's own earlier attempts has run in it. Work that went on there since would hand
   * the step a session it was not built from.
   */
  const fromStepThread = Effect.fn("TeamFlowRuntime.fromStepThread")(function* (
    state: OrchestrationV2TeamFlowRunState,
    step: OrchestrationV2TeamFlowStep,
    node: TeamFlowNode,
    launchKey: string,
  ) {
    const found = teamFlowSourceStep(state, step);
    if (!found.ok) return { ok: false as const, reason: found.reason };
    const source = found.source;
    const threadId = source?.threadId;
    if (source === undefined || threadId === undefined || source.turnId === undefined)
      return { ok: false as const, reason: `Step "${node.name}" has no session to go on in.` };
    const sourceName = (state.graph && teamFlowNodeOf(state.graph, source)?.name) ?? source.nodeId;
    const own = new Set<string>([source.turnId]);
    for (const attempt of state.steps)
      if (
        attempt.nodeId === step.nodeId &&
        attempt.callerKey === undefined &&
        attempt.threadId === threadId &&
        attempt.turnId !== undefined &&
        attempt.scope.join("/") === step.scope.join("/")
      )
        own.add(attempt.turnId);
    const latest = yield* steps.lastTurn(threadId, launchKey).pipe(Effect.option);
    if (Option.isNone(latest) || latest.value === undefined)
      return {
        ok: false as const,
        reason: `Step "${node.name}" goes on in the session of "${sourceName}", which no longer exists.`,
      };
    if (!own.has(latest.value.sent))
      return {
        ok: false as const,
        reason: `Step "${node.name}" goes on in the session of "${sourceName}", which has done other work since, so it is not the session this step goes on from. Change the step's context, then send the message again.`,
      };
    return { ok: true as const, threadId, expectedLatestRunId: latest.value.latest };
  });

  const modeFor = (thread: OrchestrationV2AppThread, agent: TeamFlowAgent) =>
    narrowerRuntimeMode(agent.runtimeMode ?? thread.runtimeMode, thread.runtimeMode);

  const workspaceOf = ({
    worktreePath,
    branch,
  }: TeamFlowStepWorkspace): OrchestrationV2ThreadLaunchWorkspaceStrategy =>
    worktreePath === null
      ? { type: "root" }
      : { type: "existing_worktree", worktreePath, ...(branch === null ? {} : { branch }) };

  /** Where a step's new thread works, or why it cannot. */
  const workspaceFor = Effect.fn("TeamFlowRuntime.workspaceFor")(function* (
    state: OrchestrationV2TeamFlowRunState,
    step: OrchestrationV2TeamFlowStep,
    node: TeamFlowNode,
    thread: OrchestrationV2AppThread,
    agent: TeamFlowAgent,
  ) {
    const found = teamFlowWorkspaceStep(state, step);
    if (!found.ok) return { ok: false as const, reason: found.reason };
    const { source } = found;
    if (source?.threadId !== undefined) {
      const there = yield* steps.workspace(source.threadId).pipe(Effect.option);
      if (Option.isSome(there) && there.value !== undefined)
        return { ok: true as const, workspace: workspaceOf(there.value) };
      const name = (state.graph && teamFlowNodeOf(state.graph, source)?.name) ?? source.nodeId;
      return {
        ok: false as const,
        reason: `Step "${node.name}" works in the worktree of "${name}", which no longer exists. Send the message again to start over.`,
      };
    }
    const workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy =
      agent.workspace === "isolated"
        ? { type: "worktree", baseRef: thread.branch ?? "HEAD" }
        : workspaceOf(thread);
    return { ok: true as const, workspace };
  });

  const watch = Effect.fn("TeamFlowRuntime.watch")(function* (
    run: OrchestrationV2Run,
    graph: TeamFlow,
    step: OrchestrationV2TeamFlowStep,
  ) {
    const threadId = step.threadId;
    const turnId = step.turnId;
    if (threadId === undefined || turnId === undefined) return;
    const id = `${run.id}|${step.key}|${turnId}`;
    if (watched.has(id)) return;
    watched.add(id);
    // The schema the turn was started with: a step without a choice gave none.
    const decides = teamFlowStepDecides(graph, step);
    const agentId = teamFlowNodeOf(graph, step)?.agentId;
    const subagents = graph.agents.some(
      (agent) => agent.id === agentId && agent.subagents === true,
    );
    yield* FiberSet.run(
      watchers,
      quiescence.waiting(steps.result({ threadId, turnId, subagents })).pipe(
        Effect.map((result): Outcome => {
          const usage = result.usage === undefined ? {} : { usage: result.usage };
          if (result.ending === "failed")
            return { ok: false, error: "The step's turn failed.", ...usage };
          if (result.ending === "stopped")
            return { ok: false, error: "The step's turn was stopped.", stopped: true, ...usage };
          const outcome = decides
            ? teamFlowStepOutcome(result.output, result.reply)
            : // Its reply is the answer; only an empty one falls back to a submitted result.
              { ok: true as const, result: result.reply.trim() || submittedResult(result.output) };
          return answered({
            ...outcome,
            ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
            ...usage,
          });
        }),
        Effect.catch((error) => Effect.succeed<Outcome>({ ok: false, error: error.reason })),
        Effect.flatMap((outcome) =>
          apply(run, `team-flow:${run.id}:finished:${step.key}:${turnId}`, {
            type: "finished",
            key: step.key,
            turnId,
            outcome,
          }),
        ),
        Effect.andThen(reconcile(run.threadId, run.id)),
        quiescence.busy,
        Effect.ensuring(
          Effect.sync(() => {
            watched.delete(id);
          }),
        ),
      ),
    );
  });

  /**
   * Runs a step's threadless work in a fiber of its own, outside the run's lock, and hands back
   * what it returns. Stop interrupts it by the step's key; a restart ends it for good.
   */
  const execute = (
    run: OrchestrationV2Run,
    step: OrchestrationV2TeamFlowStep,
    turnId: RunId,
    work: Effect.Effect<Outcome>,
  ) =>
    FiberMap.run(
      executing,
      workKey(run, step),
      quiescence.waiting(work).pipe(
        Effect.flatMap((outcome) =>
          apply(run, `team-flow:${run.id}:finished:${step.key}:${turnId}`, {
            type: "finished",
            key: step.key,
            turnId,
            outcome,
          }),
        ),
        Effect.andThen(
          FiberSet.run(watchers, reconcile(run.threadId, run.id).pipe(quiescence.busy)),
        ),
        Effect.asVoid,
        quiescence.busy,
      ),
      { onlyIfMissing: true },
    );

  const stop = Effect.fn("TeamFlowRuntime.stop")(function* (
    run: OrchestrationV2Run,
    step: OrchestrationV2TeamFlowStep,
  ) {
    if (step.turnId === undefined) return false;
    // A script or text answer has no thread: its fiber here is all there is to stop. After a
    // restart nothing runs it.
    if (step.threadId === undefined) {
      yield* FiberMap.remove(executing, workKey(run, step));
      return true;
    }
    return yield* steps
      .interrupt({
        threadId: step.threadId,
        turnId: step.turnId,
        reason: "Its team flow no longer needs this step.",
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not stop a team flow step", {
            key: step.key,
            cause: error,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  /** Records a threadless launch before its work starts, so a restart never runs it again. */
  const recordLaunch = (run: OrchestrationV2Run, step: OrchestrationV2TeamFlowStep) => {
    const turnId = RunId.make(`team-flow-work:${run.id}:${step.key}`);
    return apply(run, `team-flow:${run.id}:launched:${step.key}:${turnId}`, {
      type: "launched",
      key: step.key,
      turnId,
    }).pipe(Effect.map((recorded) => (recorded ? turnId : undefined)));
  };

  const launchScript = Effect.fn("TeamFlowRuntime.launchScript")(function* (
    run: OrchestrationV2Run,
    state: OrchestrationV2TeamFlowRunState,
    thread: OrchestrationV2AppThread,
    step: OrchestrationV2TeamFlowStep,
    node: TeamFlowNode,
  ) {
    const script = node.script;
    if (script === undefined)
      return yield* fail(run, state, `Script step "${node.name}" names no file to run.`);
    const inputs = teamFlowStepInputs(state, step);
    if (!inputs.ok) return yield* fail(run, state, inputs.reason);
    // Run data reaches the script as JSON on stdin only; the path and arguments are the graph's.
    const stdin = yield* encodeJson({
      request: state.request ?? "",
      inputs: inputs.inputs,
    }).pipe(Effect.orDie);
    const turnId = yield* recordLaunch(run, step);
    if (turnId === undefined) return;
    yield* execute(
      run,
      step,
      turnId,
      execution
        .runScript({ thread, script, stdin, sha256: teamFlowScriptDigest(state, script.path) })
        .pipe(
          Effect.map((result): Outcome => ({ ok: true, result, usage: SCRIPT_USAGE })),
          Effect.catch((error) =>
            Effect.succeed<Outcome>({ ok: false, error: error.reason, usage: SCRIPT_USAGE }),
          ),
        ),
    );
  });

  const launchText = Effect.fn("TeamFlowRuntime.launchText")(function* (
    run: OrchestrationV2Run,
    state: OrchestrationV2TeamFlowRunState,
    graph: TeamFlow,
    thread: OrchestrationV2AppThread,
    step: OrchestrationV2TeamFlowStep,
    node: TeamFlowNode,
    agent: TeamFlowAgent,
  ) {
    const found = teamFlowSourceStep(state, step);
    if (!found.ok) return yield* fail(run, state, found.reason);
    const source = node.context === "compact" ? found.source : undefined;
    const schema = teamFlowTextStepOutputSchema(graph, step) as
      | Readonly<Record<string, Schema.Json>>
      | undefined;
    const message = yield* messageOf(run);
    const promptFor = (handoff: { readonly from: string; readonly summary: string } | undefined) =>
      teamFlowStepPrompt({
        graph,
        state,
        step,
        agent,
        node,
        transcript: undefined,
        resumes: false,
        hasRequest: teamFlowPromptHasRequest(graph, state, step, node, undefined),
        answer: schema === undefined ? "reply" : "submit",
        textOnly: true,
        request:
          state.request === undefined || message?.context === undefined
            ? undefined
            : projectComposerContextForProvider({
                text: state.request,
                records: message.context.records,
              }),
        unseenFiles: message?.attachments.map((attachment) => attachment.name) ?? [],
        handoff,
      });
    const turnId = yield* recordLaunch(run, step);
    if (turnId === undefined) return;
    const ask = (prompt: string, outputSchema?: Readonly<Record<string, Schema.Json>>) =>
      execution.answer({
        projectId: thread.projectId,
        modelSelection: agent.modelSelection,
        prompt,
        outputSchema,
      });
    const work = Effect.gen(function* () {
      let spent: TeamFlowUsage | undefined;
      let handoff: { readonly from: string; readonly summary: string } | undefined;
      if (source !== undefined) {
        const from = teamFlowNodeOf(graph, source)?.name ?? source.nodeId;
        const summary = yield* ask(
          teamFlowCompactPrompt({ graph, state, source, next: node }),
        ).pipe(Effect.result);
        if (summary._tag === "Failure")
          return {
            ok: false as const,
            error: `Could not summarize "${from}": ${summary.failure.reason}`,
          };
        spent = summary.success.usage ?? { partial: true };
        handoff = { from, summary: summary.success.text };
      }
      const reply = yield* ask(promptFor(handoff), schema).pipe(Effect.result);
      if (reply._tag === "Failure")
        return {
          ok: false as const,
          error: reply.failure.reason,
          ...(spent === undefined ? {} : { usage: { ...spent, partial: true } }),
        };
      const usage =
        spent === undefined ? reply.success.usage : addTeamFlowUsage(spent, reply.success.usage);
      const outcome = textOutcome(reply.success.text, schema !== undefined);
      return usage === undefined ? outcome : { ...outcome, usage };
    });
    yield* execute(run, step, turnId, work);
  });

  const launch = Effect.fn("TeamFlowRuntime.launch")(function* (
    run: OrchestrationV2Run,
    state: OrchestrationV2TeamFlowRunState,
    graph: TeamFlow,
    thread: OrchestrationV2AppThread,
    step: OrchestrationV2TeamFlowStep,
  ) {
    const node = teamFlowNodeOf(graph, step);
    const executionKind = teamFlowStepExecution(graph, step);
    if (node === undefined || executionKind === undefined) {
      return yield* fail(run, state, `Step ${step.key} has no agent to run it.`);
    }
    const current = yield* settings.getSettings.pipe(Effect.orDie);
    if (!current.enableAgentTeams) {
      return yield* fail(run, state, "Agent teams were turned off while this team flow ran.");
    }
    if (executionKind === "script") return yield* launchScript(run, state, thread, step, node);
    const agent = graph.agents.find((candidate) => candidate.id === node.agentId);
    if (agent === undefined) {
      return yield* fail(run, state, `Step ${step.key} has no agent to run it.`);
    }
    if (executionKind === "text")
      return yield* launchText(run, state, graph, thread, step, node, agent);

    const launchKey = `${run.id}|${step.key}|${step.turnId ?? "first"}`;
    let continueIn = threadFor(state, step, node, agent);
    if (continueIn === undefined && node.context === "conversation")
      continueIn = yield* carriedSession(state, thread, agent, launchKey);
    let expectedLatestRunId: RunId | undefined;
    let handoff: { readonly from: string; readonly summary: string } | undefined;
    const fromSource = continueIn === undefined && step.callerKey === undefined;
    if (fromSource && node.context === "from-step") {
      const session = yield* fromStepThread(state, step, node, launchKey);
      if (!session.ok) return yield* fail(run, state, session.reason);
      continueIn = session.threadId;
      expectedLatestRunId = session.expectedLatestRunId;
    }
    if (fromSource && node.context === "compact") {
      const found = teamFlowSourceStep(state, step);
      if (!found.ok) return yield* fail(run, state, found.reason);
      const source = found.source;
      if (source === undefined)
        return yield* fail(run, state, `Step "${node.name}" names no step to go on from.`);
      const from = teamFlowNodeOf(graph, source)?.name ?? source.nodeId;
      if (step.input === undefined) {
        const turnId = yield* recordLaunch(run, step);
        if (turnId === undefined) return;
        return yield* execute(
          run,
          step,
          turnId,
          execution
            .answer({
              projectId: thread.projectId,
              modelSelection: agent.modelSelection,
              prompt: teamFlowCompactPrompt({ graph, state, source, next: node }),
            })
            .pipe(
              Effect.map(({ text, usage }) =>
                answered({ ok: true, result: text, ...(usage === undefined ? {} : { usage }) }),
              ),
              Effect.catch((error) =>
                Effect.succeed<Outcome>({
                  ok: false,
                  error: `Could not summarize "${from}": ${error.reason}`,
                }),
              ),
            ),
        );
      }
      handoff = { from, summary: step.input };
    }
    const transcript =
      (node.context === "thread" || node.context === "conversation") &&
      continueIn === undefined &&
      step.callerKey === undefined
        ? yield* transcriptOf(run)
        : undefined;
    const decides = teamFlowStepDecides(graph, step);
    const resumes = continueIn !== undefined && continueIn === step.threadId;
    const hasRequest = teamFlowPromptHasRequest(graph, state, step, node, continueIn);
    const message = hasRequest ? yield* messageOf(run) : undefined;
    // A step that goes on in a thread keeps that thread's workspace.
    const place =
      continueIn === undefined
        ? yield* workspaceFor(state, step, node, thread, agent)
        : { ok: true as const, workspace: workspaceOf(thread) };
    if (!place.ok) return yield* fail(run, state, place.reason);
    const started = yield* steps
      .start({
        key: launchKey,
        projectId: thread.projectId,
        origin: {
          runId: run.id,
          workflow: TEAM_FLOW_WORKFLOW,
          step: teamFlowStepOrigin(run.threadId, agent.id),
        },
        thread: continueIn,
        ...(expectedLatestRunId === undefined ? {} : { expectedLatestRunId }),
        title: `${graph.name}: ${node.name}`,
        prompt: teamFlowStepPrompt({
          graph,
          state,
          step,
          agent,
          node,
          transcript,
          resumes,
          hasRequest,
          answer: decides ? "submit" : "reply",
          handoff,
          earlier: teamFlowEarlierAttempt(state, step, continueIn),
        }),
        message:
          message === undefined
            ? undefined
            : { attachments: message.attachments, context: message.context },
        // A step with nothing to choose submits nothing: its reply is its result.
        outputSchema: decides
          ? (teamFlowStepOutputSchema(graph, step) as Readonly<Record<string, Schema.Json>>)
          : undefined,
        modelSelection: agent.modelSelection,
        runtimeMode: modeFor(thread, agent),
        workspace: place.workspace,
        subagents: agent.subagents === true,
        leanSession: teamFlowAgentLeanSession(graph, agent),
      })
      .pipe(Effect.result);
    if (started._tag === "Failure") {
      return yield* fail(
        run,
        state,
        `Step "${node.name}" could not start: ${started.failure.reason}`,
      );
    }
    const turn = started.success;
    const recorded = yield* apply(run, `team-flow:${run.id}:launched:${step.key}:${turn.turnId}`, {
      type: "launched",
      key: step.key,
      threadId: turn.threadId,
      turnId: turn.turnId,
    });
    // The run moved on while the turn started, so nothing will read what it returns.
    if (!recorded) {
      const latest = yield* projections.getRun(run.threadId, run.id).pipe(Effect.orDie);
      const kept = latest?.teamFlowRun?.steps.some(
        (candidate) => candidate.key === step.key && candidate.turnId === turn.turnId,
      );
      if (kept !== true)
        yield* stop(run, { ...step, threadId: turn.threadId, turnId: turn.turnId });
    }
  });

  const reconcileLocked = Effect.fn("TeamFlowRuntime.reconcileLocked")(function* (
    threadId: ThreadId,
    runId: RunId,
    stopRetryMs: number,
  ) {
    for (let pass = 0; pass < 8; pass += 1) {
      const run = yield* projections.getRun(threadId, runId).pipe(Effect.orDie);
      const state = run?.teamFlowRun;
      if (run === undefined || state === undefined) return;
      if (state.pendingStops !== undefined) {
        const stopped: string[] = [];
        for (const step of state.steps) {
          if (state.pendingStops.includes(step.key) && (yield* stop(run, step)))
            stopped.push(step.key);
        }
        const recorded =
          stopped.length > 0 &&
          (yield* apply(run, `team-flow:${run.id}:stopped:${stopped[0]}`, {
            type: "stopped",
            keys: stopped,
          }));
        if (!recorded || stopped.length !== state.pendingStops.length) {
          // A cancelled run may never emit another event. Re-read it after releasing its lock.
          if (!retryingStops.has(runId)) {
            retryingStops.add(runId);
            yield* FiberSet.run(
              watchers,
              quiescence.waiting(Effect.sleep(stopRetryMs)).pipe(
                Effect.andThen(() => {
                  retryingStops.delete(runId);
                  return reconcile(threadId, runId, Math.min(60_000, stopRetryMs * 2));
                }),
                quiescence.busy,
              ),
            );
          }
          return;
        }
      }
      const ended =
        state.status === "completed" || state.status === "failed" || state.status === "cancelled";
      if (!isActive(run)) {
        if (!ended) {
          yield* apply(run, `team-flow:${run.id}:settle`, { type: "settle" });
          continue;
        }
        return;
      }
      if (teamFlowNeedsBegin(state)) {
        const thread = yield* projections.getThread(threadId).pipe(Effect.orDie);
        const prepared = yield* prepareBegin(run, state, thread);
        yield* prepared.ok
          ? apply(run, `team-flow:${run.id}:begin`, {
              type: "begin",
              graph: prepared.graph,
              request: prepared.request,
              agentThreads: [],
              carriedThreads: prepared.carriedThreads,
              scriptDigests: "scriptDigests" in prepared ? prepared.scriptDigests : undefined,
            })
          : fail(run, state, prepared.reason);
        continue;
      }
      if (
        !ended &&
        state.scriptDigests === undefined &&
        state.steps.some(
          (step) => step.current && step.kind === "script" && step.status === "waiting-approval",
        )
      ) {
        yield* fail(
          run,
          state,
          "The pending script approval has no file digest. Send the message again to verify the file and request a new approval.",
        );
        continue;
      }
      if (state.graph !== undefined)
        for (const step of teamFlowStepsRunning(state)) yield* watch(run, state.graph, step);
      // Check for pause and stop between batches, before issuing more starts.
      const pending = teamFlowStepsToLaunch(state).slice(0, LAUNCH_CONCURRENCY);
      const graph = state.graph;
      if (pending.length === 0 || graph === undefined || ended) return;
      const thread = yield* projections.getThread(threadId).pipe(Effect.orDie);
      yield* Effect.forEach(pending, (step) => launch(run, state, graph, thread, step), {
        concurrency: LAUNCH_CONCURRENCY,
        discard: true,
      });
    }
  });

  const reconcile = (threadId: ThreadId, runId: RunId, stopRetryMs = 5_000): Effect.Effect<void> =>
    locks
      .withLock(runId, reconcileLocked(threadId, runId, stopRetryMs))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A team flow run could not move on", { threadId, runId, cause }),
        ),
      );

  /** Only work in flight counts toward the restart limit. All runs still reconcile. */
  const resume = Effect.gen(function* () {
    const threadIds = yield* projections.getRecoveryThreadIds("team-flows").pipe(Effect.orDie);
    for (const threadId of threadIds) {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]).pipe(Effect.orDie);
      for (const run of runs) {
        const state = run.teamFlowRun;
        if (
          state === undefined ||
          (state.status !== "running" && state.status !== "paused" && !state.pendingStops)
        )
          continue;
        if (isActive(run) && teamFlowHasWorkToRecover(state)) {
          yield* apply(run, `team-flow:${run.id}:recovered:${state.restarts}`, {
            type: "recovered",
          });
        }
        yield* reconcile(threadId, run.id);
      }
    }
  }).pipe(
    Effect.withSpan("TeamFlowRuntime.resume"),
    Effect.catchCause((cause) => Effect.logWarning("Could not resume team flow runs", { cause })),
  );

  const start: TeamFlowRuntime["Service"]["start"] = Effect.fn("TeamFlowRuntime.start")(
    function* () {
      const runner = yield* KeyedLock.makeRunner<RunId>();
      // Include turns accepted while resume is reading the recovery set.
      const cursor = yield* events.latestSequence().pipe(Effect.orDie);
      yield* forkParked(
        resume.pipe(
          Effect.andThen(
            Stream.runForEach(engine.streamDomainEventsFrom(cursor), (event) =>
              event.type === "run.updated" &&
              (event.payload.teamFlowRun !== undefined || event.payload.teamFlow !== undefined)
                ? runner.run(event.payload.id, reconcile(event.threadId, event.payload.id))
                : Effect.void,
            ),
          ),
          Effect.catchCause((cause) => Effect.logError("The team flow runtime stopped", { cause })),
        ),
      );
    },
  );

  yield* Effect.addFinalizer(() =>
    Effect.andThen(FiberMap.clear(executing), FiberSet.clear(watchers)),
  );
  return TeamFlowRuntime.of({ start, reconcile, resume });
});

export const layer = Layer.effect(TeamFlowRuntime, make);

/** The runtime, following runs as soon as the server is up. */
export const layerStarted = Layer.effectDiscard(
  Effect.gen(function* () {
    const runtime = yield* TeamFlowRuntime;
    yield* runtime.start();
  }),
).pipe(Layer.provideMerge(layer));

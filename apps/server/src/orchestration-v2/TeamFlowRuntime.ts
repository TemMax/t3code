/**
 * Runs team flows. A run accepted as a flow starts no provider turn; this service reads the run's
 * state, starts the steps the graph allows as threads of their own, and feeds what they return
 * back through `team-flow.apply`, which decides what happens next. It keeps nothing that a
 * restart would lose: every decision is on the run.
 */
import {
  type AgentTeamMember,
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2TeamFlowInput,
  type OrchestrationV2TeamFlowRunState,
  type OrchestrationV2TeamFlowStep,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type RunId,
  type ServerProvider,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowNode,
  type ThreadId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  teamFlowHasWorkToRecover,
  teamFlowNeedsBegin,
  teamFlowNodeOf,
  teamFlowStepInputs,
  teamFlowStepOutcome,
  teamFlowStepOutputSchema,
  teamFlowStepsRunning,
  teamFlowStepsToLaunch,
} from "@t3tools/shared/teamFlowRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as TeamFlowStore from "../agentTeams/TeamFlowStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import { narrowerRuntimeMode, refuseMemberModePick } from "./agentTeam.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { TeamFlowSteps } from "./TeamFlowSteps.ts";
import { TEAM_FLOW_WORKFLOW, teamFlowStepOrigin } from "./teamFlowRuns.ts";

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
const TRANSCRIPT_MESSAGES = 20;
const TRANSCRIPT_MAX_CHARS = 12_000;

const isActive = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "preparing" || run.status === "starting" || run.status === "running";

const clipEnd = (text: string, max: number) =>
  text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;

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

/** What a step's agent is told. Its instructions reach it apart from this, as private context. */
function teamFlowStepPrompt(input: {
  readonly graph: TeamFlow;
  readonly state: OrchestrationV2TeamFlowRunState;
  readonly step: OrchestrationV2TeamFlowStep;
  readonly agent: TeamFlowAgent;
  readonly node: TeamFlowNode;
  readonly transcript: string | undefined;
  /** The step goes on in a thread that already worked on it. */
  readonly resumes: boolean;
}): string {
  const { graph, state, step, agent, node } = input;
  const finish =
    "Do this step yourself: start no subagents or other threads. When you are done, submit your result.";
  if (input.resumes && step.resume !== undefined) return `${step.resume}\n\n${finish}`;
  const skills = (agent.skills ?? []).map((skill) => `$${skill}`).join(" ");
  const lines: string[] = [];
  if (skills !== "") lines.push(skills, "");
  if (step.callerKey !== undefined) {
    const caller = state.steps.find((candidate) => candidate.key === step.callerKey);
    const callerNode = caller === undefined ? undefined : teamFlowNodeOf(graph, caller);
    lines.push(
      `You are "${agent.name}" in the team flow "${graph.name}". ${callerNode?.name ?? "Another step"} ${step.callKind === "delegate" ? "hands you this part of its work" : "asks you"}:`,
      "",
      step.input ?? "",
      "",
      `Answer only that${step.callKind === "delegate" ? " part" : ""}; the step that asked goes on with your answer. ${finish}`,
    );
    return lines.join("\n");
  }
  lines.push(
    `You are "${agent.name}", doing the step "${node.name}" of the team flow "${graph.name}".`,
  );
  if (node.task !== undefined && node.task.trim() !== "") lines.push("", "Your task:", node.task);
  if (node.kind === "router") lines.push("", "Decide which branch the work takes next.");
  if (state.request !== undefined && node.context !== "selected") {
    lines.push("", "The request:", state.request);
  }
  if (input.transcript !== undefined && input.transcript !== "") {
    lines.push("", "The conversation before it:", input.transcript);
  }
  const inputs = teamFlowStepInputs(state, step);
  if (inputs.ok && inputs.inputs.length > 0) {
    lines.push("", "Results of the steps before yours:");
    for (const earlier of inputs.inputs) lines.push("", `## ${earlier.name}`, "", earlier.result);
  }
  if (step.feedback !== undefined) {
    lines.push("", "This step runs again because:", step.feedback);
  }
  lines.push("", finish);
  return lines.join("\n");
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* TeamFlowStore.TeamFlowStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const steps = yield* TeamFlowSteps;
  const locks = yield* KeyedLock.make<RunId>();
  const watchers = yield* FiberSet.make<void, never>();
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
    const { messages } = yield* projections
      .getThreadRecords(run.threadId, ["messages"], { messageIds: [run.userMessageId] })
      .pipe(Effect.orDie);
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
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
      const member: AgentTeamMember = {
        role: "general",
        name: agent.name,
        modelSelection: agent.modelSelection,
        required: false,
      };
      const modeProblem = yield* refuseMemberModePick({
        member,
        runtimeMode: narrowerRuntimeMode(
          agent.runtimeMode ?? thread.runtimeMode,
          thread.runtimeMode,
        ),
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
    return { ok: true as const, graph, request: message.text };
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
    return undefined;
  };

  const workspaceFor = (
    thread: OrchestrationV2AppThread,
    agent: TeamFlowAgent,
  ): OrchestrationV2ThreadLaunchWorkspaceStrategy => {
    if (agent.workspace === "isolated") {
      return { type: "worktree", baseRef: thread.branch ?? "HEAD" };
    }
    return thread.worktreePath === null
      ? { type: "root" }
      : {
          type: "existing_worktree",
          worktreePath: thread.worktreePath,
          ...(thread.branch === null ? {} : { branch: thread.branch }),
        };
  };

  const watch = Effect.fn("TeamFlowRuntime.watch")(function* (
    run: OrchestrationV2Run,
    step: OrchestrationV2TeamFlowStep,
  ) {
    const threadId = step.threadId;
    const turnId = step.turnId;
    if (threadId === undefined || turnId === undefined) return;
    const id = `${run.id}|${step.key}|${turnId}`;
    if (watched.has(id)) return;
    watched.add(id);
    yield* FiberSet.run(
      watchers,
      quiescence.waiting(steps.result({ threadId, turnId })).pipe(
        Effect.map((result) =>
          result.ending === "completed"
            ? {
                ...teamFlowStepOutcome(result.output, result.reply),
                ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
              }
            : result.ending === "failed"
              ? { ok: false as const, error: "The step's turn failed." }
              : { ok: false as const, error: "The step's turn was stopped.", stopped: true },
        ),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.reason })),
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

  const stop = Effect.fn("TeamFlowRuntime.stop")(function* (step: OrchestrationV2TeamFlowStep) {
    if (step.threadId === undefined || step.turnId === undefined) return false;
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

  const launch = Effect.fn("TeamFlowRuntime.launch")(function* (
    run: OrchestrationV2Run,
    state: OrchestrationV2TeamFlowRunState,
    graph: TeamFlow,
    thread: OrchestrationV2AppThread,
    step: OrchestrationV2TeamFlowStep,
  ) {
    const node = teamFlowNodeOf(graph, step);
    const agent = graph.agents.find((candidate) => candidate.id === node?.agentId);
    if (node === undefined || agent === undefined) {
      return yield* fail(run, state, `Step ${step.key} has no agent to run it.`);
    }
    const current = yield* settings.getSettings.pipe(Effect.orDie);
    if (!current.enableAgentTeams) {
      return yield* fail(run, state, "Agent teams were turned off while this team flow ran.");
    }
    const continueIn = threadFor(state, step, node, agent);
    const transcript =
      node.context === "thread" && continueIn === undefined && step.callerKey === undefined
        ? yield* transcriptOf(run)
        : undefined;
    const started = yield* steps
      .start({
        key: `${run.id}|${step.key}|${step.turnId ?? "first"}`,
        projectId: thread.projectId,
        origin: {
          runId: run.id,
          workflow: TEAM_FLOW_WORKFLOW,
          step: teamFlowStepOrigin(run.threadId, agent.id),
        },
        thread: continueIn,
        title: `${graph.name}: ${node.name}`,
        prompt: teamFlowStepPrompt({
          graph,
          state,
          step,
          agent,
          node,
          transcript,
          resumes: continueIn !== undefined && continueIn === step.threadId,
        }),
        outputSchema: teamFlowStepOutputSchema(graph, step) as Readonly<
          Record<string, Schema.Json>
        >,
        modelSelection: agent.modelSelection,
        runtimeMode: narrowerRuntimeMode(
          agent.runtimeMode ?? thread.runtimeMode,
          thread.runtimeMode,
        ),
        workspace: workspaceFor(thread, agent),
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
      if (kept !== true) yield* stop({ ...step, threadId: turn.threadId, turnId: turn.turnId });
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
          if (state.pendingStops.includes(step.key) && (yield* stop(step))) stopped.push(step.key);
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
            })
          : fail(run, state, prepared.reason);
        continue;
      }
      for (const step of teamFlowStepsRunning(state)) yield* watch(run, step);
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

  yield* Effect.addFinalizer(() => FiberSet.clear(watchers));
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

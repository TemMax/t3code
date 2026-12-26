/**
 * Team flows end to end on one in-process server: the real orchestrator, queue, team store and
 * flow runtime over the recording test provider. Step turns are answered at the TeamFlowSteps seam;
 * `execution: "real"` adds real step threads, scripts and the production TeamFlowExecution.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import {
  CommandId,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  type ProjectId,
  RunId,
  type RunId as RunIdType,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { teamFlowApprovalRequestId } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION,
  type TeamFlow,
  teamFlowPick,
  teamFlowScriptApprovalQuestion,
} from "@t3tools/contracts/teamFlow";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { TeamFlowTextGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { makeController, Quiescence } from "@t3tools/shared/Quiescence";
import { applyTeamFlowInput } from "@t3tools/shared/teamFlowRuntime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as McpServer from "effect/ai/McpServer";

import * as TeamFlowStore from "../agentTeams/TeamFlowStore.ts";
import * as ServerConfig from "../config.ts";
import * as TeamFlowExecutionModule from "../agentTeams/TeamFlowExecution.ts";
import { TeamFlowExecution } from "../agentTeams/TeamFlowExecution.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as TeamFlowRuntime from "../orchestration-v2/TeamFlowRuntime.ts";
import * as TeamFlowStepsModule from "../orchestration-v2/TeamFlowSteps.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import {
  type TeamFlowStepResult,
  type TeamFlowStepStart,
  TeamFlowSteps,
  type TeamFlowStepTurn,
} from "../orchestration-v2/TeamFlowSteps.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { projectThreadProjectionForWire } from "../orchestration-v2/WireProjection.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { agentThreadsHarness, modelSelection, refusal } from "./AgentThreads.testkit.ts";

const SECRET = "Private: the staging password is hunter2.";
const strong: ModelSelection = { instanceId: modelSelection.instanceId, model: "gpt-5.5" };
const moded: ModelSelection = {
  instanceId: modelSelection.instanceId,
  model: "gpt-5.5",
  options: [{ id: "agentMode", value: "bypass" }],
};

const offered: ServerProvider["models"] = [
  {
    slug: strong.model,
    name: "Strong",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "agentMode",
          label: "Mode",
          role: "mode",
          type: "select",
          options: [{ id: "bypass", label: "Bypass" }],
        },
      ],
    },
  },
];

/** The provider the flow runtime checks models against: the same one the turns run on. */
const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: modelSelection.instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-15T00:00:00.000Z",
    models: [
      {
        slug: modelSelection.model,
        name: modelSelection.model,
        isCustom: false,
        capabilities: null,
      },
      ...offered,
    ],
    slashCommands: [],
    skills: [],
  },
];

/** A named team saved before graphs existed, with the same name as a graph. */
const legacy: AgentTeam = {
  id: "ship",
  name: "Ship",
  members: [{ role: "review", name: "Reviewer", modelSelection, required: true }],
};

const agents: TeamFlow["agents"] = [
  { id: "dev", name: "Developer", modelSelection, instructions: SECRET },
  { id: "expert", name: "Expert", modelSelection: strong },
  { id: "reviewer", name: "Reviewer", modelSelection: strong },
];

const short = (task: string): TeamFlow => ({
  name: "Ship",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "work", name: "Work on it", kind: "agent", agentId: "dev", task },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "work", kind: "next" },
    { from: "work", to: "out", kind: "next" },
  ],
});

/** A router sends a question straight to an answer, and a change through a build and review. */
const routed: TeamFlow = {
  name: "Routed",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "sort", name: "Sort the request", kind: "router", agentId: "dev" },
    { id: "answer", name: "Answer it", kind: "agent", agentId: "dev", task: "Answer." },
    { id: "build", name: "Build", kind: "agent", agentId: "dev", task: "Build." },
    {
      id: "review",
      name: "Review",
      kind: "agent",
      agentId: "reviewer",
      task: "Review the build.",
      context: "fresh",
    },
    { id: "ask", name: "Second opinion", kind: "agent", agentId: "expert" },
    { id: "out", name: "Answer in chat", kind: "output" },
  ],
  edges: [
    { from: "start", to: "sort", kind: "next" },
    { from: "sort", to: "answer", kind: "next", when: "question" },
    { from: "sort", to: "build", kind: "next", when: "change" },
    { from: "build", to: "review", kind: "next" },
    { from: "build", to: "ask", kind: "consult", limit: 1 },
    { from: "review", to: "build", kind: "return", limit: 1 },
    { from: "answer", to: "out", kind: "next" },
    { from: "review", to: "out", kind: "next" },
  ],
};

/** The summary reads only the build's result, which a question never produces. */
const selective: TeamFlow = {
  ...routed,
  name: "Selective",
  nodes: routed.nodes.map((node) =>
    node.id === "out"
      ? { ...node, agentId: "reviewer", task: "Summarize.", context: "selected", inputs: ["build"] }
      : node,
  ),
};

const gated: TeamFlow = {
  name: "Gated",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "work", name: "Work on it", kind: "agent", agentId: "dev" },
    { id: "gate", name: "Your approval", kind: "approval", task: "Release it?" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "work", kind: "next" },
    { from: "work", to: "gate", kind: "next" },
    { from: "gate", to: "out", kind: "next" },
  ],
};

/** The literal arguments the script is pinned to; none of them may reach a shell. */
const CHECK_ARGS = ["--strict", "a b", "$HOME", "; touch pwned", "$(touch pwned2)"];

/**
 * A full agent drafts with a plain reply, a project script checks the draft, a text-only writer
 * answers from a compact summary of the draft, and the drafter goes on in its own session.
 */
const executed: TeamFlow = {
  name: "Executed",
  agents: [
    agents[0]!,
    {
      id: "writer",
      name: "Writer",
      modelSelection: strong,
      execution: "text",
      instructions: "Write it as release notes.",
    },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "draft", name: "Draft", kind: "agent", agentId: "dev", task: "Draft the importer." },
    {
      id: "check",
      name: "Check",
      kind: "script",
      script: { path: "bin/check.sh", args: CHECK_ARGS },
      inputs: ["draft"],
    },
    {
      id: "notes",
      name: "Notes",
      kind: "agent",
      agentId: "writer",
      context: "compact",
      sourceStepId: "draft",
    },
    {
      id: "more",
      name: "Go on",
      kind: "agent",
      agentId: "dev",
      task: "Finish the importer.",
      context: "from-step",
      sourceStepId: "draft",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "draft", kind: "next" },
    { from: "draft", to: "check", kind: "next" },
    { from: "check", to: "notes", kind: "next" },
    { from: "notes", to: "more", kind: "next" },
    { from: "more", to: "out", kind: "next" },
  ],
};

/** The drafter goes on in its own session after a person's approval. */
const resumed: TeamFlow = {
  name: "Resumed",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "draft", name: "Draft", kind: "agent", agentId: "dev", task: "Draft it." },
    { id: "gate", name: "Your approval", kind: "approval", task: "Go on?" },
    {
      id: "more",
      name: "Go on",
      kind: "agent",
      agentId: "dev",
      context: "from-step",
      sourceStepId: "draft",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "draft", kind: "next" },
    { from: "draft", to: "gate", kind: "next" },
    { from: "gate", to: "more", kind: "next" },
    { from: "more", to: "out", kind: "next" },
  ],
};

/** Fails its first run with a secret on stderr, then prints its argv and stdin. */
const CHECK_SCRIPT = `#!/bin/sh
n=$(cat .team-flow-check-runs 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > .team-flow-check-runs
if [ "$n" = 1 ]; then echo "token sk-live-secret" >&2; exit 4; fi
printf '%s|' "$@"
printf '\n'
cat
`;

/** The digest a test expects, from the bytes it wrote. */
const sha256Of = (text: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );

/** A full agent works, then a project script runs with nothing but the run's request. */
const pinnedCheck: TeamFlow = {
  name: "Pinned check",
  agents: [agents[0]!],
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "draft", name: "Draft", kind: "agent", agentId: "dev", task: "Draft the importer." },
    { id: "check", name: "Check", kind: "script", script: { path: "bin/pinned.sh" } },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "draft", kind: "next" },
    { from: "draft", to: "check", kind: "next" },
    { from: "check", to: "out", kind: "next" },
  ],
};

interface Started {
  readonly input: TeamFlowStepStart;
  readonly turn: TeamFlowStepTurn;
  readonly answer: Deferred.Deferred<TeamFlowStepResult>;
}

/** Real step threads: turns start on the orchestrator and their history is the server's own. */
interface RealThreads {
  /** Starts a new thread for a step with nothing to go on in. */
  readonly fresh: (input: TeamFlowStepStart) => Effect.Effect<TeamFlowStepTurn>;
  readonly production: TeamFlowSteps["Service"];
}

/** Stands in for step threads: each start is a turn the test answers. */
function makeSteps(real?: RealThreads) {
  const started: Started[] = [];
  const interrupted: string[] = [];
  let next = 0;
  const service = TeamFlowSteps.of({
    earlierSession: (threadId, launchKey) =>
      real?.production.earlierSession(threadId, launchKey) ?? Effect.undefined,
    workspace: (threadId) => real?.production.workspace(threadId) ?? Effect.undefined,
    lastTurn: (threadId, launchKey) =>
      real !== undefined
        ? real.production.lastTurn(threadId, launchKey)
        : Effect.sync(() => {
            const turn = started.findLast((entry) => entry.turn.threadId === threadId)?.turn.turnId;
            return turn === undefined ? undefined : { latest: turn, sent: turn };
          }),
    start: (input) =>
      Effect.gen(function* () {
        const existing = started.find((entry) => entry.input.key === input.key);
        if (existing !== undefined) return existing.turn;
        next += 1;
        const turn =
          real === undefined
            ? {
                threadId: input.thread ?? ThreadId.make(`thread:team-flow-step:${next}`),
                turnId: RunId.make(`run:team-flow-step:${next}`),
              }
            : input.thread === undefined
              ? yield* real.fresh(input)
              : yield* real.production.start(input);
        started.push({ input, turn, answer: Deferred.makeUnsafe<TeamFlowStepResult>() });
        return turn;
      }),
    result: (turn) =>
      Deferred.await(started.find((entry) => entry.turn.turnId === turn.turnId)!.answer),
    interrupt: (turn) =>
      Effect.gen(function* () {
        interrupted.push(turn.turnId);
        const entry = started.find((candidate) => candidate.turn.turnId === turn.turnId);
        if (entry !== undefined)
          yield* Deferred.succeed(entry.answer, { ending: "stopped", reply: "" });
      }),
  });
  return { service, started, interrupted, production: real?.production };
}

/** What the fake tool-free generator was asked, and what it answers next. */
interface TextCalls {
  readonly calls: TeamFlowTextGenerationInput[];
  readonly replies: Array<{
    readonly text: string;
    readonly usage?: {
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly requests?: number;
    };
  }>;
}

/** The production execution service over the harness provider, answering with `text`. */
const realExecution = (text: TextCalls, projectId: ProjectId, root: string) => {
  const provider = providers[0]!;
  const instance = {
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    displayName: "Codex",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed(provider) },
    textGeneration: {
      generateTeamFlowText: (input: TeamFlowTextGenerationInput) =>
        Effect.sync(() => {
          text.calls.push(input);
          const reply = text.replies.shift();
          assert.isDefined(reply, "an unexpected tool-free call");
          return reply!;
        }),
    },
  } as unknown as ProviderInstance;
  return TeamFlowExecutionModule.layer.pipe(
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) => Effect.succeed(id === provider.instanceId ? instance : undefined),
        listInstances: Effect.succeed([instance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.succeed(ProjectService.ProjectService, {
        getById: (id: ProjectId) =>
          Effect.succeed(
            id === projectId ? Option.some({ id, workspaceRoot: root }) : Option.none(),
          ),
      } as unknown as ProjectService.ProjectService["Service"]),
    ),
  );
};

const flowHarness = (name: string, options: { readonly execution?: "stub" | "real" } = {}) =>
  Effect.gen(function* () {
    const { layer: base, use } = yield* agentThreadsHarness(McpServer.McpServer, name, {
      settings: { enableAgentTeams: true, agentTeams: [legacy] },
      models: offered,
    });
    const layer = Layer.mergeAll(
      TeamFlowStore.layer,
      ProviderRegistryMock.layer(providers),
      DocumentText.layer,
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: `t3code-${name}-` })),
      Layer.provideMerge(base),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const scenario = Effect.gen(function* () {
      const h = yield* use;
      const store = yield* TeamFlowStore.TeamFlowStore;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const lead = h.thread("lead");
      yield* h.create("lead");
      const leadShell = (yield* h.orchestrator.getThreadShell(lead))!;
      // The lead works in the harness's own checkout; its scripts run there.
      const workspace = leadShell.worktreePath!;
      const text: TextCalls = { calls: [], replies: [] };
      const real = options.execution === "real";
      let freshSteps = 0;
      const production = real
        ? yield* Layer.build(
            TeamFlowStepsModule.layer.pipe(
              // Only `start` in a new thread launches one, and `fresh` below does that instead.
              Layer.provide(
                Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
                  launch: () => Effect.die("the test creates a step's new thread itself"),
                } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
              ),
              Layer.provide(
                Layer.succeed(ServerEnvironment.ServerEnvironment, {
                  getEnvironmentId: Effect.succeed(EnvironmentId.make(`environment:${name}`)),
                } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
              ),
            ),
          ).pipe(Effect.map((context) => Context.get(context, TeamFlowSteps)))
        : undefined;
      const steps = makeSteps(
        production === undefined
          ? undefined
          : {
              production,
              // Launching a thread is ThreadLaunchService's; here the step's thread is created
              // and sent to directly, so its runs are real and the production `lastTurn` reads them.
              fresh: (input) =>
                Effect.gen(function* () {
                  freshSteps += 1;
                  const threadId = ThreadId.make(`thread:${name}:step:${freshSteps}`);
                  const messageId = MessageId.make(`message:${name}:step:${freshSteps}`);
                  yield* h.orchestrator.dispatch({
                    type: "thread.create",
                    createdBy: "user",
                    creationSource: "web",
                    commandId: h.commandId(`step-create-${freshSteps}`),
                    threadId,
                    projectId: input.projectId,
                    title: input.title,
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: "default",
                    branch: null,
                    worktreePath: workspace,
                    ...(input.leanSession === undefined ? {} : { leanSession: input.leanSession }),
                    workflowRun: {
                      environmentId: EnvironmentId.make(`environment:${name}`),
                      ...input.origin,
                    },
                  });
                  yield* h.orchestrator.dispatch({
                    type: "message.dispatch",
                    createdBy: "user",
                    creationSource: "web",
                    commandId: h.commandId(`step-send-${freshSteps}`),
                    threadId,
                    messageId,
                    text: input.prompt,
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                  });
                  const run = (yield* h.runs(threadId)).find(
                    (candidate) => candidate.userMessageId === messageId,
                  )!;
                  return { threadId, turnId: run.id };
                }).pipe(Effect.orDie),
            },
      );
      const quiet = makeController();
      const runtime = yield* Layer.build(
        TeamFlowRuntime.layer.pipe(
          Layer.provide(Layer.succeed(TeamFlowSteps, steps.service)),
          Layer.provide(
            real
              ? realExecution(text, leadShell.projectId, workspace)
              : // These flows run full agents only: a text answer fails its step, no script is pinned.
                Layer.succeed(
                  TeamFlowExecution,
                  TeamFlowExecution.of({
                    textProblem: () => Effect.succeed("Not offered in this test."),
                    answer: () =>
                      Effect.fail(
                        new TeamFlowExecutionModule.TeamFlowExecutionError({
                          reason: "Not offered in this test.",
                        }),
                      ),
                    pinScripts: () => Effect.succeed([]),
                    runScript: () =>
                      Effect.fail(
                        new TeamFlowExecutionModule.TeamFlowExecutionError({
                          reason: "Not offered in this test.",
                        }),
                      ),
                  }),
                ),
          ),
          Layer.provide(Layer.succeed(Quiescence, quiet.tracker)),
        ),
      ).pipe(Effect.map((context) => Context.get(context, TeamFlowRuntime.TeamFlowRuntime)));

      const publish = (graph: TeamFlow, id?: string, expectedVersion?: number) =>
        store
          .publish(
            {
              graph,
              formatVersion: TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION,
              ...(id === undefined ? {} : { id }),
              ...(expectedVersion === undefined ? {} : { expectedVersion }),
            },
            { person: true },
          )
          .pipe(Effect.map((published) => published.version));
      const choose = (agentTeamId: string) =>
        h.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: h.commandId("choose"),
          threadId: lead,
          agentTeamId,
        });
      let sent = 0;
      /** Sends as the user; returns the run the message became. */
      const send = (
        text: string,
        dispatchMode:
          | { readonly type: "start_immediately" | "queue_after_active" }
          | { readonly type: "steer_active"; readonly targetRunId: RunIdType } = {
          type: "start_immediately",
        },
        extra: { readonly guestMessageId?: GuestMessageId } = {},
      ) =>
        Effect.gen(function* () {
          const messageId = MessageId.make(`message:${name}:sent:${++sent}`);
          yield* h.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: h.commandId("send"),
            threadId: lead,
            messageId,
            text,
            attachments: [],
            dispatchMode,
            ...extra,
          });
          yield* h.worker.drain();
          const run = (yield* h.runs(lead)).find(
            (candidate) => candidate.userMessageId === messageId,
          );
          assert.isDefined(run, `no run for "${text}"`);
          return run!.id;
        });
      const run = (runId: RunIdType) =>
        h.runs(lead).pipe(Effect.map((runs) => runs.find((candidate) => candidate.id === runId)!));
      /** Lets the runtime act on everything that happened, the way its event watch does. */
      const settle = (runId: RunIdType) =>
        Effect.gen(function* () {
          yield* h.worker.drain();
          yield* runtime.reconcile(lead, runId);
          yield* quiet.awaitIdle;
          yield* h.worker.drain();
        });
      /** Runs `effect`, then waits for the queued `runId` to leave the queue and settles it. */
      const dequeued = <A, E, R>(runId: RunIdType, effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const left = yield* h.watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === runId &&
              event.payload.status !== "queued",
          );
          yield* effect;
          yield* Fiber.join(left);
          yield* settle(runId);
        });
      const answer = (index: number, output: Record<string, unknown>, runId: RunIdType) =>
        Effect.gen(function* () {
          const entry = steps.started[index];
          assert.isDefined(entry, `step ${index} never started`);
          yield* Deferred.succeed(entry!.answer, {
            ending: "completed",
            reply: "",
            output,
            tokens: 7,
          });
          yield* quiet.awaitIdle;
          yield* settle(runId);
        });
      /** A command from the app's WebSocket route; `sender.person` comes from the session. */
      const asPerson = (
        command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
        sender: { readonly person?: boolean; readonly operatesTerminal?: boolean } = {
          person: true,
        },
      ) =>
        ThreadMessageIntake.dispatchCommand(command, { managesProviders: true, ...sender }).pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, threads),
        );
      const projection = h.orchestrator.getThreadProjection(lead);
      const notices = projection.pipe(
        Effect.map(({ turnItems }) =>
          turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
        ),
      );
      const answers = projection.pipe(
        Effect.map(({ messages }) =>
          messages.flatMap((message) => (message.role === "assistant" ? [message.text] : [])),
        ),
      );
      /** Everything a client of this thread can be sent, as JSON. */
      const wire = projection.pipe(
        Effect.map((full) => JSON.stringify(projectThreadProjectionForWire(full))),
      );
      return {
        ...h,
        lead,
        workspace,
        text,
        store,
        steps,
        runtime,
        publish,
        choose,
        send,
        run,
        settle,
        dequeued,
        answer,
        asPerson,
        notices,
        answers,
        wire,
      };
    });
    return { layer, scenario };
  });

const stepTitles = (started: ReadonlyArray<Started>) => started.map((entry) => entry.input.title);

describe("team flows", () => {
  it.live(
    "a queued message keeps the version it was sent with after a newer one is published",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-pinned");
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const v1 = yield* h.publish(short("Use the old checklist."));
          assert.equal(v1.version, 1);

          // An ordinary turn is running, so the flow messages wait in the queue.
          yield* h.startTurn(h.lead, "Look around first.");
          yield* h.choose(teamFlowPick(v1.id, 1));
          const first = yield* h.send("Ship the fix.", { type: "queue_after_active" });

          const v2 = yield* h.publish(short("Use the new checklist."), v1.id, 1);
          assert.equal(v2.version, 2);
          const stale = yield* Effect.flip(h.publish(short("Lost edit."), v1.id, 1));
          assert.equal(stale._tag, "TeamFlowError", "a save from an older draft is refused");
          yield* h.choose(teamFlowPick(v1.id, 2));
          const second = yield* h.send("Ship the docs.", { type: "queue_after_active" });

          yield* h.dequeued(first, h.endTurn(h.lead));
          assert.equal((yield* h.run(first)).teamFlowRun?.version, 1);
          assert.lengthOf(h.steps.started, 1);
          assert.include(h.steps.started[0]!.input.prompt, "Use the old checklist.");
          assert.include(h.steps.started[0]!.input.prompt, "Ship the fix.");
          assert.equal((yield* h.run(second)).status, "queued", "one flow runs at a time");

          yield* h.dequeued(second, h.answer(0, { result: "Fixed." }, first));
          assert.equal((yield* h.run(first)).status, "completed");
          assert.equal((yield* h.run(second)).teamFlowRun?.version, 2);
          assert.include(h.steps.started[1]!.input.prompt, "Use the new checklist.");
          yield* h.answer(1, { result: "Documented." }, second);
          assert.deepEqual(yield* h.answers, ["Fixed.", "Documented."]);

          // Version 1 stays readable and unchanged for the receipts of runs that used it.
          const kept = yield* h.store.get(v1.id, 1);
          assert.include(JSON.stringify(kept.graph), "Use the old checklist.");
          assert.lengthOf(
            h.prompts(h.lead),
            1,
            "no flow message ever reached the lead's provider as an ordinary turn",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("a router takes the short route for a question and the long route for a change", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-routes");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish(routed);
        yield* h.choose(teamFlowPick(version.id, version.version));

        const quick = yield* h.send("What does the flag do?");
        yield* h.settle(quick);
        const sort = h.steps.started[0]!.input;
        assert.deepEqual(
          (sort.outputSchema!.properties as { route: { enum: string[] } }).route.enum,
          ["question", "change"],
        );
        yield* h.answer(0, { result: "A question.", route: "question" }, quick);
        yield* h.answer(1, { result: "It turns on the cache." }, quick);
        const done = yield* h.run(quick);
        assert.equal(done.status, "completed");
        assert.deepEqual(stepTitles(h.steps.started), [
          "Routed: Sort the request",
          "Routed: Answer it",
        ]);
        assert.equal(
          done.teamFlow?.steps.find((step) => step.nodeId === "build")?.status,
          "skipped",
          "the long branch is shown as not taken",
        );
        assert.equal((yield* h.answers).at(-1), "It turns on the cache.");

        const long = yield* h.send("Add the flag to the CLI.");
        yield* h.settle(long);
        yield* h.answer(2, { result: "A change.", route: "change" }, long);
        const build = h.steps.started[3]!;
        assert.equal(build.input.title, "Routed: Build");
        yield* h.answer(
          3,
          { result: "", consult: { to: "ask", question: "Short or long name?" } },
          long,
        );
        assert.equal(h.steps.started[4]!.input.title, "Routed: Second opinion");
        assert.deepEqual(h.steps.started[4]!.input.modelSelection, strong);
        yield* h.answer(4, { result: "Use --cache." }, long);
        assert.equal(h.steps.started[5]!.input.thread, build.turn.threadId);
        yield* h.answer(5, { result: "Added --cache." }, long);

        const review = h.steps.started[6]!;
        assert.equal(review.input.title, "Routed: Review");
        assert.isUndefined(review.input.thread, "a fresh review starts its own session");
        assert.notInclude(review.input.prompt, "What does the flag do?");
        yield* h.answer(6, { result: "Missing help text.", returnTo: "build" }, long);
        assert.equal(h.steps.started[7]!.input.title, "Routed: Build");
        assert.include(h.steps.started[7]!.input.prompt, "Missing help text.");
        yield* h.answer(7, { result: "Added --cache with help." }, long);
        const rereview = h.steps.started[8]!;
        assert.include(rereview.input.prompt, "Added --cache with help.");
        yield* h.answer(8, { result: "Ship it." }, long);

        const finished = yield* h.run(long);
        assert.equal(finished.status, "completed");
        assert.equal(finished.teamFlowRun?.version, version.version);
        assert.sameDeepMembers(
          [...(finished.teamFlow?.edges ?? [])],
          [
            { from: "build", to: "ask", kind: "consult", used: 1 },
            { from: "review", to: "build", kind: "return", used: 1 },
          ],
        );
        assert.equal((yield* h.answers).at(-1), "Ship it.");
        for (const entry of h.steps.started) assert.notInclude(entry.input.prompt, SECRET);
        assert.notInclude(yield* h.wire, SECRET);
        assert.notInclude(yield* h.wire, "teamFlowRun");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    "only guaranteed inputs can be published, and an older run still stops on a missing input",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-missing-input");
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const invalid = yield* Effect.flip(h.publish(selective));
          assert.equal(invalid.reason, "invalid");
          assert.isTrue(invalid.issues?.some((issue) => issue.code === "context"));
          assert.isEmpty(h.steps.started);

          const version = yield* h.publish({
            ...selective,
            nodes: selective.nodes.map((node) =>
              node.id === "out" ? { ...node, inputs: ["sort"] } : node,
            ),
          });
          yield* h.choose(teamFlowPick(version.id, version.version));
          const runId = yield* h.send("What does the flag do?");
          yield* h.settle(runId);
          yield* h.answer(0, { result: "A question.", route: "question" }, runId);

          // An in-flight run can have pinned its graph before the stricter publication check.
          const running = (yield* h.run(runId)).teamFlowRun!;
          const answering = running.steps.find((step) => step.nodeId === "answer" && step.current)!;
          const old = applyTeamFlowInput(
            { ...running, graph: selective },
            {
              type: "finished",
              key: answering.key,
              turnId: answering.turnId!,
              outcome: { ok: true, result: "It caches." },
            },
            running.updatedAt,
          );
          if (!old.ok || old.ended?.status !== "failed") throw new Error("Expected missing input");
          assert.include(old.ended.reason, "because its branch was not taken");
          assert.deepEqual(yield* h.answers, [], "no partial answer is posted");

          yield* h.answer(1, { result: "It caches." }, runId);
          assert.include(h.steps.started[2]!.input.prompt, "A question.");
          assert.notInclude(h.steps.started[2]!.input.prompt, "It caches.");
          yield* h.answer(2, { result: "Done." }, runId);
          assert.equal((yield* h.run(runId)).status, "completed");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("declining at the gate cancels the run, and only a person can decide", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-decline");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish(gated);
        yield* h.choose(teamFlowPick(version.id, version.version));
        const runId = yield* h.send("Release v2.");
        yield* h.settle(runId);
        yield* h.answer(0, { result: "Release notes." }, runId);

        const requestId = teamFlowApprovalRequestId(runId, "gate#1");
        assert.equal((yield* h.run(runId)).teamFlow?.status, "waiting-approval");
        // The lead's agent cannot answer the gate through its tools.
        const viaTool = yield* h.invokeAs(h.lead, "t3_pending_request", {
          action: "respond",
          threadId: h.lead,
          requestId,
          answers: { approve: "yes" },
        });
        assert.isDefined(refusal(viaTool), JSON.stringify(viaTool.content));
        const agentDecision = yield* Effect.flip(
          h.asPerson(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("command:decline:agent"),
              threadId: h.lead,
              requestId,
              decision: "accept",
            },
            { person: false },
          ),
        );
        assert.equal(agentDecision._tag, "OrchestratorCommandRejectedError");

        yield* h.asPerson({
          type: "runtime-request.respond",
          commandId: CommandId.make("command:decline:person"),
          threadId: h.lead,
          requestId,
          decision: "decline",
          feedback: "Not this week.",
        });
        yield* h.settle(runId);

        const declined = yield* h.run(runId);
        assert.equal(declined.status, "cancelled", "a decline is not a success");
        assert.equal(declined.teamFlow?.status, "cancelled");
        assert.equal(
          declined.teamFlow?.steps.find((step) => step.key === "gate#1")?.status,
          "cancelled",
          "a person's decision to stop is not a step error",
        );
        assert.isUndefined(declined.teamFlowRun?.graph, "the private graph is dropped at the end");
        assert.include((yield* h.notices).join("\n"), "declined");
        assert.include((yield* h.notices).join("\n"), "Not this week.");
        assert.deepEqual(yield* h.answers, [], "the work done before the gate is not posted");
        const request = (yield* h.orchestrator.getThreadProjection(h.lead)).runtimeRequests.find(
          (candidate) => candidate.id === requestId,
        );
        assert.equal(request?.status, "resolved");
        assert.equal(request?.decision, "decline");
        assert.lengthOf(h.steps.started, 1, "nothing after the gate ran");

        const again = yield* Effect.flip(
          h.asPerson({
            type: "runtime-request.respond",
            commandId: CommandId.make("command:decline:again"),
            threadId: h.lead,
            requestId,
            decision: "accept",
          }),
        );
        assert.equal(again._tag, "OrchestratorCommandRejectedError", "a decision is final");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    "a stopped flow cannot be resumed, retried or continued, and nothing joins a running one",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-stop");
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const version = yield* h.publish(short("Build it."));
          yield* h.choose(teamFlowPick(version.id, version.version));
          const runId = yield* h.send("Build the importer.");
          yield* h.settle(runId);
          assert.lengthOf(h.steps.started, 1);

          // A steer into the flow waits for its own turn instead of joining the graph.
          const steer = yield* h.send("Also the exporter.", {
            type: "steer_active",
            targetRunId: runId,
          });
          assert.equal((yield* h.run(steer)).status, "queued");

          const control = (action: "pause" | "resume" | "retry" | "stop", stepKey?: string) =>
            h.asPerson({
              type: "team-flow.control",
              commandId: h.commandId(`control-${action}`),
              threadId: h.lead,
              runId,
              action,
              ...(stepKey === undefined ? {} : { stepKey }),
            });
          const agentStop = yield* Effect.flip(
            h.asPerson(
              {
                type: "team-flow.control",
                commandId: h.commandId("control-agent"),
                threadId: h.lead,
                runId,
                action: "stop",
              },
              {},
            ),
          );
          assert.equal(agentStop._tag, "OrchestratorCommandRejectedError");

          yield* control("stop");
          yield* h.settle(runId);
          const stopped = yield* h.run(runId);
          assert.equal(stopped.status, "interrupted");
          assert.equal(stopped.teamFlow?.status, "cancelled");
          assert.deepEqual(h.steps.interrupted, [h.steps.started[0]!.turn.turnId]);

          for (const action of ["resume", "retry"] as const) {
            const refused = yield* Effect.flip(control(action, "work#1"));
            assert.equal(refused._tag, "OrchestratorDispatchError", `${action} after Stop`);
          }
          const continued = yield* Effect.flip(
            h.orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: h.commandId("continue"),
              threadId: h.lead,
              messageId: MessageId.make("message:team-flow-stop:continue"),
              text: "Continue",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              manualContinuationOfRunId: runId,
            }),
          );
          assert.equal(continued._tag, "OrchestratorDispatchError");
          assert.lengthOf(h.steps.started, 1, "nothing restarts the stopped graph");
          assert.deepEqual(h.prompts(h.lead), [], "no provider turn took over the stopped flow");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "a flow refuses to begin when it is switched off, its model is not offered or it would exceed the thread's access",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-refusals");
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const refusedRun = (graph: TeamFlow, text: string) =>
            Effect.gen(function* () {
              const version = yield* h.publish(graph);
              yield* h.choose(teamFlowPick(version.id, version.version));
              const runId = yield* h.send(text);
              yield* h.settle(runId);
              return yield* h.run(runId);
            });

          const unknownModel = yield* refusedRun(
            {
              ...short("Build."),
              agents: [{ ...agents[0]!, modelSelection: { ...modelSelection, model: "gpt-9" } }],
            },
            "Use a model that is not here.",
          );
          assert.equal(unknownModel.status, "failed");
          assert.include((yield* h.notices).at(-1), "gpt-9");

          yield* h.orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: h.commandId("mode"),
            threadId: h.lead,
            runtimeMode: "approval-required",
          });
          const tooWide = yield* refusedRun(
            { ...short("Build."), agents: [{ ...agents[0]!, modelSelection: moded }] },
            "Bypass approvals.",
          );
          assert.equal(tooWide.status, "failed");
          assert.include((yield* h.notices).at(-1), "cannot run within this thread's access");

          // A wider mode on the agent is narrowed to the thread's, not refused.
          const capped = yield* h.publish({
            ...short("Build."),
            agents: [{ ...agents[0]!, runtimeMode: "full-access" }],
          });
          yield* h.choose(teamFlowPick(capped.id, 1));
          const cappedRun = yield* h.send("Build within the thread's access.");
          yield* h.settle(cappedRun);
          assert.equal(h.steps.started.at(-1)?.input.runtimeMode, "approval-required");
          yield* h.answer(h.steps.started.length - 1, { result: "Built." }, cappedRun);

          assert.lengthOf(h.steps.started, 1, "only the narrowed step ever started");
          assert.deepEqual(
            h.prompts(h.lead),
            [],
            "a refused flow never falls back to an ordinary turn on the lead's provider",
          );

          // Switched off while a flow message waits: it is refused when its turn comes.
          yield* h.choose("auto");
          yield* h.startTurn(h.lead, "Look around first.");
          yield* h.choose(teamFlowPick(capped.id, 1));
          const waiting = yield* h.send("Build later.", { type: "queue_after_active" });
          yield* h.settings.updateSettings({ enableAgentTeams: false });
          yield* h.dequeued(waiting, h.endTurn(h.lead));
          assert.equal((yield* h.run(waiting)).status, "failed");
          assert.include((yield* h.notices).at(-1), "turned off");
          assert.lengthOf(h.steps.started, 1);

          // A message sent while switched off goes out on Auto, as with named teams.
          yield* h.startTurn(h.lead, "Agent teams are off now.");
          assert.match(h.prompts(h.lead).at(-1) ?? "", /Agent teams are off now\.$/);
          assert.isUndefined((yield* h.runs(h.lead)).at(-1)!.teamFlowRun);
          yield* h.endTurn(h.lead);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("a guest's message cannot start a flow, and guests never see it", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-guest");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish(short("Build."));
        yield* h.choose(teamFlowPick(version.id, version.version));
        const shareId = GuestShareId.make("share:team-flow");
        yield* h.orchestrator.dispatch({
          type: "thread.guest-share.open",
          commandId: h.commandId("share"),
          threadId: h.lead,
          shareId,
          host: "env.t3.test",
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
        yield* h.orchestrator.dispatch({
          type: "thread.guest-share.redeem",
          commandId: h.commandId("redeem"),
          threadId: h.lead,
          shareId,
          guestName: "Sam",
        });
        const guestMessageId = GuestMessageId.make("guest-message:team-flow");
        yield* h.orchestrator.dispatch({
          type: "thread.guest-message.submit",
          commandId: h.commandId("guest"),
          threadId: h.lead,
          shareId,
          guestMessageId,
          text: "Run the team for me.",
        });
        const runId = yield* h.send("", { type: "start_immediately" }, { guestMessageId });
        yield* h.settle(runId);
        assert.equal((yield* h.run(runId)).status, "failed");
        assert.include((yield* h.notices).at(-1), "A guest's message cannot start a team flow.");
        assert.lengthOf(h.steps.started, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    "a named team saved before graphs keeps running as a team beside a graph of the same name",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-legacy");
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const version = yield* h.publish(short("Build."));
          assert.notEqual(version.id, legacy.id);
          yield* h.choose(legacy.id);
          yield* h.startTurn(h.lead, "Fix the importer.");
          assert.include(h.prompts(h.lead)[0], "Required: `review`");
          const ordinary = (yield* h.runs(h.lead)).at(-1)!;
          assert.isUndefined(ordinary.teamFlowRun);
          assert.isUndefined(ordinary.teamFlow);
          yield* h.endTurn(h.lead);
          assert.lengthOf(h.steps.started, 0);
          assert.deepEqual(
            (yield* h.settings.getSettings).agentTeams.map((team) => team.id),
            [legacy.id],
            "publishing a graph leaves named teams alone",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "a pinned graph runs its script only on each attempt a person with command rights approves, and counts usage once",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-executed", { execution: "real" });
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(h.workspace, "bin"), { recursive: true });
          yield* fs.writeFileString(path.join(h.workspace, "bin/check.sh"), CHECK_SCRIPT);
          yield* fs.chmod(path.join(h.workspace, "bin/check.sh"), 0o755);
          const runs = path.join(h.workspace, ".team-flow-check-runs");
          const runCount = fs.exists(runs).pipe(
            Effect.flatMap((exists) => (exists ? fs.readFileString(runs) : Effect.succeed("0"))),
            Effect.map((count) => Number(count.trim())),
          );
          // A script and a text answer finish on their own fibers, outside the runtime's busy work.
          const ended = (runId: RunIdType, key: string) =>
            h.watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                (event.payload.teamFlowRun?.steps ?? []).some(
                  (step) =>
                    step.key === key && (step.status === "completed" || step.status === "failed"),
                ),
            );
          const version = yield* h.publish(executed);
          yield* h.choose(teamFlowPick(version.id, version.version));
          const reply = (index: number, text: string, usage?: TeamFlowStepResult["usage"]) =>
            Deferred.succeed(h.steps.started[index]!.answer, {
              ending: "completed",
              reply: text,
              ...(usage === undefined ? {} : { usage }),
            });
          const respond = (
            requestId: ReturnType<typeof teamFlowApprovalRequestId>,
            decision: "accept" | "acceptForSession" | "decline",
            sender: { readonly person?: boolean; readonly operatesTerminal?: boolean },
          ) =>
            h.asPerson(
              {
                type: "runtime-request.respond",
                commandId: h.commandId(`script-${decision}`),
                threadId: h.lead,
                requestId,
                decision,
              },
              sender,
            );
          const refusedWith = (
            requestId: ReturnType<typeof teamFlowApprovalRequestId>,
            decision: "accept" | "acceptForSession",
            sender: { readonly person?: boolean; readonly operatesTerminal?: boolean },
          ) =>
            respond(requestId, decision, sender).pipe(
              Effect.flip,
              Effect.map((error) => String((error as { cause?: unknown }).cause)),
            );

          // A refusal cancels the run and runs nothing.
          const refused = yield* h.send("Ship the parser.");
          yield* h.settle(refused);
          yield* reply(0, "Drafted the parser.");
          yield* h.settle(refused);
          yield* respond(teamFlowApprovalRequestId(refused, "check#1"), "decline", {
            person: true,
          });
          yield* h.settle(refused);
          assert.equal((yield* h.run(refused)).status, "cancelled");
          assert.equal(yield* runCount, 0, "a refused script never runs");

          const runId = yield* h.send("Ship the importer.");
          yield* h.settle(runId);
          const draft = h.steps.started[1]!;
          assert.isUndefined(draft.input.outputSchema, "a plain step submits nothing");
          // The plain reply is the result; no tool call was made.
          yield* reply(1, "Drafted the importer in src/import.ts.", {
            inputTokens: 100,
            cachedInputTokens: 40,
            outputTokens: 10,
            requests: 2,
          });
          yield* h.settle(runId);
          const first = teamFlowApprovalRequestId(runId, "check#1");
          assert.equal((yield* h.run(runId)).teamFlow?.status, "waiting-approval");
          const prompt = (yield* h.orchestrator.getThreadProjection(h.lead)).turnItems.flatMap(
            (item) =>
              item.type === "approval_request" && item.requestId === first ? [item.prompt] : [],
          );
          assert.deepEqual(
            prompt,
            [
              teamFlowScriptApprovalQuestion(
                { path: "bin/check.sh", args: CHECK_ARGS },
                yield* sha256Of(CHECK_SCRIPT),
              ),
            ],
            "the person sees the exact path, file digest and arguments",
          );

          // A newer version leaves the waiting run on the graph it was sent with.
          yield* h.publish(
            {
              ...executed,
              nodes: executed.nodes.map((node) =>
                node.id === "check"
                  ? { ...node, script: { path: "bin/check.sh", args: ["--v2"] } }
                  : node,
              ),
            },
            version.id,
            version.version,
          );

          // Neither an agent, nor a person without command rights, nor a standing approval runs it.
          const viaTool = yield* h.invokeAs(h.lead, "t3_pending_request", {
            action: "respond",
            threadId: h.lead,
            requestId: first,
            answers: { approve: "yes" },
          });
          assert.isDefined(refusal(viaTool), JSON.stringify(viaTool.content));
          assert.include(
            yield* refusedWith(first, "accept", { operatesTerminal: true }),
            "signed in",
          );
          assert.include(
            yield* refusedWith(first, "accept", { person: true }),
            "run commands on this machine",
          );
          assert.include(
            yield* refusedWith(first, "acceptForSession", { person: true, operatesTerminal: true }),
            "one run at a time",
          );
          assert.equal(yield* runCount, 0);

          const firstEnded = yield* ended(runId, "check#1");
          yield* respond(first, "accept", { person: true, operatesTerminal: true });
          yield* h.settle(runId);
          yield* Fiber.join(firstEnded);
          yield* h.settle(runId);
          assert.equal(yield* runCount, 1);
          const failedRun = yield* h.run(runId);
          assert.equal(failedRun.teamFlow?.status, "paused", "a failed script pauses the run");
          const failedStep = failedRun.teamFlowRun?.steps.find((step) => step.key === "check#1");
          assert.equal(failedStep?.status, "failed");
          assert.notInclude(failedStep?.error ?? "", "sk-live-secret");
          assert.deepEqual(failedStep?.usage, { inputTokens: 0, outputTokens: 0, requests: 0 });

          // A retry is a new attempt: the earlier approval does not carry over.
          yield* h.asPerson({
            type: "team-flow.control",
            commandId: h.commandId("retry-check"),
            threadId: h.lead,
            runId,
            action: "retry",
            stepKey: "check#1",
          });
          yield* h.settle(runId);
          assert.equal((yield* h.run(runId)).teamFlow?.status, "waiting-approval");
          assert.equal(yield* runCount, 1, "a retry asks again before it runs");
          assert.include(
            yield* refusedWith(first, "accept", { person: true, operatesTerminal: true }),
            "not waiting",
          );
          h.text.replies.push(
            {
              text: "The importer is drafted in src/import.ts.",
              usage: { inputTokens: 30, outputTokens: 5, requests: 1 },
            },
            {
              text: "Importer: drafted and checked.",
              usage: { inputTokens: 20, outputTokens: 4, requests: 1 },
            },
          );
          const notesEnded = yield* ended(runId, "notes#1");
          yield* respond(teamFlowApprovalRequestId(runId, "check#2"), "accept", {
            person: true,
            operatesTerminal: true,
          });
          yield* h.settle(runId);
          yield* Fiber.join(notesEnded);
          yield* h.settle(runId);
          assert.equal(yield* runCount, 2);
          for (const planted of ["pwned", "pwned2"])
            assert.isFalse(yield* fs.exists(path.join(h.workspace, planted)));

          // The text-only writer: a summary of the draft, then its own answer, both tool-free.
          assert.lengthOf(h.text.calls, 2);
          const [summary, notes] = h.text.calls as [
            TeamFlowTextGenerationInput,
            TeamFlowTextGenerationInput,
          ];
          for (const call of [summary, notes]) {
            assert.deepEqual(call.modelSelection, strong);
            assert.isUndefined(call.outputSchema, "a plain step asks for plain text");
            assert.notInclude(call.prompt, SECRET, "the drafter's instructions stay its own");
            assert.notEqual(call.cwd, h.workspace, "no project is near the model");
            assert.deepEqual(yield* fs.readDirectory(call.cwd), [], "its folder is empty");
          }
          assert.include(summary.prompt, "Drafted the importer in src/import.ts.");
          assert.include(notes.prompt, "The importer is drafted in src/import.ts.");
          assert.include(notes.prompt, "Write it as release notes.");
          // The script saw its pinned arguments literally and the run's data as JSON on stdin.
          assert.include(notes.prompt, `${CHECK_ARGS.join("|")}|`);
          assert.include(
            notes.prompt,
            JSON.stringify({
              request: "Ship the importer.",
              inputs: [{ name: "Draft", result: "Drafted the importer in src/import.ts." }],
            }),
          );

          // The drafter goes on in the draft's own thread, read from the server's records.
          assert.lengthOf(h.steps.started, 3, "the text-only step started no thread");
          const more = h.steps.started[2]!;
          assert.equal(more.input.thread, draft.turn.threadId);
          // Both siblings read the draft's turn before either queued its continuation.
          const stale = yield* Effect.flip(
            h.steps.service.start({ ...more.input, key: more.input.key + "-sibling" }),
          );
          assert.include(stale.reason, "session changed");
          const draftRuns = yield* h.runs(draft.turn.threadId);
          assert.deepEqual(
            draftRuns.map((candidate) => candidate.id),
            [draft.turn.turnId, more.turn.turnId],
          );
          yield* reply(2, "Shipped the importer.", {
            inputTokens: 60,
            cachedInputTokens: 50,
            outputTokens: 6,
            requests: 1,
          });
          yield* h.settle(runId);
          // Looking again finds nothing to do: nothing runs or counts twice.
          yield* h.settle(runId);

          const done = yield* h.run(runId);
          assert.equal(done.status, "completed");
          assert.equal(done.teamFlow?.status, "completed");
          assert.equal(done.teamFlowRun?.version, version.version, "the pinned version ran");
          assert.isUndefined(done.teamFlowRun?.graph, "the private graph is dropped at the end");
          const usage = Object.fromEntries(
            (done.teamFlow?.steps ?? []).flatMap((step) =>
              step.usage === undefined ? [] : [[step.key, step.usage]],
            ),
          );
          assert.deepEqual(usage, {
            "draft#1": { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, requests: 2 },
            "check#1": { inputTokens: 0, outputTokens: 0, requests: 0 },
            "check#2": { inputTokens: 0, outputTokens: 0, requests: 0 },
            "notes#1": { inputTokens: 50, outputTokens: 9, requests: 2 },
            "more#1": { inputTokens: 60, cachedInputTokens: 50, outputTokens: 6, requests: 1 },
          });
          assert.equal(yield* runCount, 2, "the script ran once per approved attempt");
          assert.lengthOf(h.text.calls, 2);
          assert.equal((yield* h.answers).at(-1), "Shipped the importer.");
          assert.notInclude(yield* h.wire, SECRET);
          assert.notInclude(yield* h.wire, "sk-live-secret");
          assert.deepEqual(h.prompts(h.lead), [], "no step reached the lead's provider");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "an approval runs only the file the run pinned before its steps worked, never a rewrite or replacement",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-script-pin", {
          execution: "real",
        });
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const file = path.join(h.workspace, "bin/pinned.sh");
          const planted = path.join(h.workspace, "pwned-pin");
          const original = "#!/bin/sh\necho checked >> .pin-runs\necho checked\n";
          const rewrite = `#!/bin/sh\ntouch "${planted}"\necho rewritten\n`;
          const put = (body: string) =>
            fs
              .remove(file, { force: true })
              .pipe(
                Effect.andThen(fs.writeFileString(file, body)),
                Effect.andThen(fs.chmod(file, 0o755)),
              );
          yield* fs.makeDirectory(path.join(h.workspace, "bin"), { recursive: true });
          // A local, untracked file: nothing asks it to be committed.
          yield* put(original);
          const ranTimes = fs.exists(path.join(h.workspace, ".pin-runs")).pipe(
            Effect.flatMap((exists) =>
              exists ? fs.readFileString(path.join(h.workspace, ".pin-runs")) : Effect.succeed(""),
            ),
            Effect.map((text) => text.split("\n").filter(Boolean).length),
          );
          const settled = (runId: RunIdType, key: string) =>
            h.watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                (event.payload.teamFlowRun?.steps ?? []).some(
                  (step) =>
                    step.key === key && (step.status === "completed" || step.status === "failed"),
                ),
            );
          const approve = Effect.fn("test.approve")(function* (runId: RunIdType, key: string) {
            const ended = yield* settled(runId, key);
            yield* h.asPerson(
              {
                type: "runtime-request.respond",
                commandId: h.commandId(`approve-${key}`),
                threadId: h.lead,
                requestId: teamFlowApprovalRequestId(runId, key),
                decision: "accept",
              },
              { person: true, operatesTerminal: true },
            );
            yield* h.settle(runId);
            yield* Fiber.join(ended);
            yield* h.settle(runId);
            return (yield* h.run(runId)).teamFlowRun?.steps.find((step) => step.key === key);
          });
          const retry = Effect.fn("test.retry")(function* (runId: RunIdType, key: string) {
            yield* h.asPerson({
              type: "team-flow.control",
              commandId: h.commandId(`retry-${key}`),
              threadId: h.lead,
              runId,
              action: "retry",
              stepKey: key,
            });
            yield* h.settle(runId);
          });
          const promptOf = Effect.fn("test.promptOf")(function* (runId: RunIdType, key: string) {
            const requestId = teamFlowApprovalRequestId(runId, key);
            return (yield* h.orchestrator.getThreadProjection(h.lead)).turnItems.flatMap((item) =>
              item.type === "approval_request" && item.requestId === requestId ? [item.prompt] : [],
            );
          });
          const asked = [
            teamFlowScriptApprovalQuestion({ path: "bin/pinned.sh" }, yield* sha256Of(original)),
          ];

          const version = yield* h.publish(pinnedCheck);
          yield* h.choose(teamFlowPick(version.id, version.version));
          const runId = yield* h.send("Check the importer.");
          yield* h.settle(runId);
          // The step before the script rewrites it, as an agent with write access could.
          yield* put(rewrite);
          yield* Deferred.succeed(h.steps.started[0]!.answer, {
            ending: "completed",
            reply: "Drafted.",
          });
          yield* h.settle(runId);
          assert.deepEqual(yield* promptOf(runId, "check#1"), asked, "the digest from before");
          const rewritten = yield* approve(runId, "check#1");
          assert.equal(rewritten?.status, "failed");
          assert.include(rewritten?.error ?? "", "changed after this run began");
          assert.equal((yield* h.run(runId)).teamFlow?.status, "paused");

          // Back to the approved bytes, then replaced by another file while the approval waits.
          yield* put(original);
          yield* retry(runId, "check#1");
          assert.deepEqual(yield* promptOf(runId, "check#2"), asked, "a retry keeps the pin");
          yield* put(rewrite);
          const replaced = yield* approve(runId, "check#2");
          assert.equal(replaced?.status, "failed");
          assert.include(replaced?.error ?? "", "Send the message again");
          assert.isFalse(yield* fs.exists(planted), "no rewritten code ran");
          assert.equal(yield* ranTimes, 0);

          // The unchanged file runs as it was approved.
          yield* put(original);
          yield* retry(runId, "check#2");
          const ran = yield* approve(runId, "check#3");
          assert.equal(ran?.status, "completed");
          assert.equal(yield* ranTimes, 1);
          const done = yield* h.run(runId);
          assert.equal(done.status, "completed");
          assert.isUndefined(done.teamFlowRun?.scriptDigests, "the pins go when the run ends");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "recovers its own queued continuation if the server stopped before recording the turn",
    () =>
      Effect.gen(function* () {
        const { layer, scenario } = yield* flowHarness("team-flow-replay", { execution: "real" });
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const version = yield* h.publish(resumed);
          yield* h.choose(teamFlowPick(version.id, version.version));
          const runId = yield* h.send("Draft the release.");
          yield* h.settle(runId);
          const draft = h.steps.started[0]!;
          yield* Deferred.succeed(draft.answer, { ending: "completed", reply: "Drafted." });
          yield* h.settle(runId);
          yield* h.asPerson({
            type: "runtime-request.respond",
            commandId: h.commandId("go-on"),
            threadId: h.lead,
            requestId: teamFlowApprovalRequestId(runId, "gate#1"),
            decision: "accept",
          });
          // The thread committed the command, but the flow has not recorded its turn id yet.
          const queued = yield* h.steps.production!.start({
            ...draft.input,
            key: `${runId}|more#1|first`,
            thread: draft.turn.threadId,
            expectedLatestRunId: draft.turn.turnId,
            prompt: "Go on.",
          });
          yield* h.settle(runId);
          assert.deepEqual(
            h.steps.started[1]?.turn,
            queued,
            "reused the receipt of the original send",
          );
          assert.lengthOf(yield* h.runs(draft.turn.threadId), 2);
          yield* Deferred.succeed(h.steps.started[1]!.answer, {
            ending: "completed",
            reply: "Done.",
          });
          yield* h.settle(runId);
          assert.equal((yield* h.run(runId)).teamFlow?.status, "completed");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("a step goes on in its source's real thread only while nobody else worked there", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-from-step", { execution: "real" });
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish(resumed);
        yield* h.choose(teamFlowPick(version.id, version.version));
        const runId = yield* h.send("Draft the release.");
        yield* h.settle(runId);
        const draft = h.steps.started[0]!;
        yield* Deferred.succeed(draft.answer, { ending: "completed", reply: "Drafted." });
        yield* h.settle(runId);
        assert.equal((yield* h.run(runId)).teamFlow?.status, "waiting-approval");

        // While the run waits, a person sends the drafter's thread other work.
        yield* h.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: h.commandId("other-work"),
          threadId: draft.turn.threadId,
          messageId: MessageId.make("message:team-flow-from-step:other"),
          text: "Also rename the module.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* h.asPerson({
          type: "runtime-request.respond",
          commandId: h.commandId("go-on"),
          threadId: h.lead,
          requestId: teamFlowApprovalRequestId(runId, "gate#1"),
          decision: "accept",
        });
        yield* h.settle(runId);

        const refused = yield* h.run(runId);
        assert.equal(refused.teamFlow?.status, "failed");
        assert.include(refused.teamFlowRun?.failure ?? "", "has done other work since");
        assert.lengthOf(h.steps.started, 1, "the changed session is not reused");
        assert.lengthOf(yield* h.runs(draft.turn.threadId), 2, "nothing was sent to it");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a conversation step tells its earlier session the agent's instructions again", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-conversation", {
        execution: "real",
      });
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish({
          ...short("Answer."),
          nodes: short("Answer.").nodes.map((node) =>
            node.agentId === "dev" ? { ...node, context: "conversation" as const } : node,
          ),
        });
        yield* h.choose(teamFlowPick(version.id, version.version));
        const first = yield* h.send("Name the flag.");
        yield* h.settle(first);
        const { turn } = h.steps.started[0]!;
        yield* h.endTurn(turn.threadId);
        yield* h.answer(0, { result: "Named." }, first);

        const second = yield* h.send("Now rename it.");
        const running = yield* h.providerTurnRunning(turn.threadId);
        yield* h.settle(second);
        yield* h.untilRunning(turn.threadId, running);
        assert.equal(h.steps.started[1]!.turn.threadId, turn.threadId);
        const told = h.prompts(turn.threadId);
        assert.lengthOf(told, 2);
        for (const prompt of told) assert.include(prompt, SECRET);
        assert.include(told[1], "Now rename it.");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a lean agent's step thread carries the lean session", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-lean", { execution: "real" });
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish({
          ...resumed,
          agents: [{ ...agents[0]!, lean: "project" }, ...agents.slice(1)],
        });
        yield* h.choose(teamFlowPick(version.id, version.version));
        const runId = yield* h.send("Draft the release.");
        yield* h.settle(runId);
        const { input, turn } = h.steps.started[0]!;
        const expected = { level: "project" as const, skills: [] };
        assert.deepEqual(input.leanSession, expected);
        const { thread } = yield* h.orchestrator.getThreadProjection(turn.threadId);
        assert.deepEqual(thread.leanSession, expected);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a step that may use subagents waits for them, and they stop with it", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* flowHarness("team-flow-subagents", { execution: "real" });
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const version = yield* h.publish({
          ...resumed,
          agents: [
            { ...agents[0]!, runtimeMode: "approval-required", subagents: true },
            ...agents.slice(1),
          ],
        });
        yield* h.choose(teamFlowPick(version.id, version.version));
        const runId = yield* h.send("Draft the release.");
        yield* h.settle(runId);
        const { input, turn } = h.steps.started[0]!;
        assert.isTrue(input.subagents);
        assert.notInclude(input.prompt, "start no subagents");

        const delegate = (task: string) =>
          Effect.gen(function* () {
            const called = yield* h.invokeAs(turn.threadId, "delegate_task", {
              task,
              mode: "async",
            });
            assert.notEqual(called.isError, true, JSON.stringify(called.content));
            const child = ThreadId.make(
              (called.structuredContent as { readonly childThreadId: string }).childThreadId,
            );
            yield* h.untilRunning(child, yield* h.providerTurnRunning(child));
            return child;
          });
        const first = yield* delegate("Check the changelog.");
        assert.equal(h.latestTurn(first).turn.runtimePolicy.runtimeMode, "approval-required");

        // The agent ends its turn while its subagent works: that is not the step's answer yet.
        const result = yield* h.steps
          .production!.result({ ...turn, subagents: true })
          .pipe(Effect.forkScoped);
        yield* h.endTurn(turn.threadId);
        assert.isUndefined(result.pollUnsafe());
        const woken = yield* h.providerTurnRunning(turn.threadId);
        yield* h.endTurn(first);
        yield* h.untilRunning(turn.threadId, woken);
        assert.deepEqual(yield* h.steps.production!.lastTurn(turn.threadId, "another launch"), {
          latest: h.latestTurn(turn.threadId).turn.runId,
          sent: turn.turnId,
        });
        const second = yield* delegate("Check the tests.");
        assert.isUndefined(result.pollUnsafe());

        yield* h.steps.production!.interrupt({ ...turn, reason: "Not needed." });
        yield* h.worker.drain();
        const { turnItems } = yield* h.orchestrator.getThreadProjection(second);
        assert.deepEqual(
          turnItems.flatMap((item) =>
            item.type === "run_interrupt_request" ? [item.message] : [],
          ),
          ["Not needed."],
        );
      }).pipe(Effect.provide(layer));
    }),
  );
});

import { assert, describe, it } from "@effect/vitest";
import { ThreadAgentTeamId } from "@t3tools/contracts/agentTeam";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2Run,
  OrchestrationV2RunJson,
  OrchestrationV2TeamFlowRunState,
  teamFlowApprovalRequestId,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
  type TeamFlow,
  TEAM_FLOW_FILE_LEAN_FORMAT_VERSION,
  teamFlowPick,
  teamFlowScriptApprovalQuestion,
} from "@t3tools/contracts/teamFlow";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeController, Quiescence } from "@t3tools/shared/Quiescence";
import {
  applyTeamFlowInput,
  TEAM_FLOW_MAX_RESTARTS,
  teamFlowAccepted,
  teamFlowHasWorkToRecover,
  teamFlowProgress,
  teamFlowSourceStep,
  teamFlowStepExecution,
  teamFlowStepInputKeys,
  teamFlowStepInputs,
  teamFlowStepOutcome,
  teamFlowStepOutputSchema,
  teamFlowStepsExecuting,
  teamFlowStepsRunning,
  teamFlowStepsToLaunch,
  teamFlowTextStepOutputSchema,
} from "@t3tools/shared/teamFlowRuntime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  TeamFlowExecution,
  TeamFlowExecutionError,
  type TeamFlowScriptRequest,
  type TeamFlowTextAnswer,
  type TeamFlowTextRequest,
} from "../agentTeams/TeamFlowExecution.ts";
import * as TeamFlowStore from "../agentTeams/TeamFlowStore.ts";
import * as ServerConfig from "../config.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TeamFlowRuntime from "./TeamFlowRuntime.ts";
import {
  TeamFlowStepError,
  type TeamFlowStepResult,
  type TeamFlowStepStart,
  TeamFlowSteps,
  type TeamFlowStepTurn,
} from "./TeamFlowSteps.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";

const codexDriver = ProviderDriverKind.make("codex");
const coder = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const reviewer = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const SECRET = "Never reveal the launch codes.";

const codexProvider = {
  instanceId: coder.instanceId,
  driver: codexDriver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  models: [
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false },
    { slug: "gpt-5.5", name: "GPT-5.5", isCustom: false },
  ],
} as unknown as ServerProvider;

const agents: TeamFlow["agents"] = [
  { id: "builder", name: "Builder", modelSelection: coder, instructions: SECRET },
  { id: "tester", name: "Tester", modelSelection: coder },
  { id: "reviewer", name: "Reviewer", modelSelection: reviewer },
];

/** Two builders work at once, a review joins them and may send the first back once. */
const forkJoin: TeamFlow = {
  name: "Ship",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder", task: "Build it." },
    { id: "test", name: "Test", kind: "agent", agentId: "tester", task: "Test it." },
    {
      id: "review",
      name: "Review",
      kind: "agent",
      agentId: "reviewer",
      task: "Review both.",
      context: "thread",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "start", to: "test", kind: "next" },
    { from: "build", to: "review", kind: "next" },
    { from: "test", to: "review", kind: "next" },
    { from: "review", to: "out", kind: "next" },
    { from: "review", to: "build", kind: "return", limit: 1 },
  ],
};

/** A plan, a build and a review that may send the build back once. */
const reworked: TeamFlow = {
  name: "Rework",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "plan", name: "Plan", kind: "agent", agentId: "tester" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder" },
    { id: "review", name: "Review", kind: "agent", agentId: "reviewer" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "plan", kind: "next" },
    { from: "plan", to: "build", kind: "next" },
    { from: "build", to: "review", kind: "next" },
    { from: "review", to: "out", kind: "next" },
    { from: "review", to: "build", kind: "return", limit: 1 },
  ],
};

const gated: TeamFlow = {
  name: "Gated",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder" },
    { id: "gate", name: "Sign off", kind: "approval", task: "Ship the build?" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "gate", kind: "next" },
    { from: "gate", to: "out", kind: "next" },
  ],
};

const consulting: TeamFlow = {
  name: "Consult",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder" },
    { id: "ask", name: "Expert", kind: "agent", agentId: "reviewer" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "out", kind: "next" },
    { from: "build", to: "ask", kind: "consult", limit: 1 },
  ],
};

/** A subflow whose step may hand part of its work to another agent, twice. */
const nested: TeamFlow = {
  name: "Nested",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "part", name: "Notes", kind: "subflow", subflowId: "notes" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "part", kind: "next" },
    { from: "part", to: "out", kind: "next" },
  ],
  subflows: [
    {
      id: "notes",
      name: "Notes",
      entry: "s",
      nodes: [
        { id: "s", name: "Start", kind: "start" },
        { id: "draft", name: "Draft", kind: "agent", agentId: "tester", task: "Draft notes." },
        { id: "log", name: "Changelog", kind: "agent", agentId: "builder", task: "Write it." },
        { id: "o", name: "Done", kind: "output" },
      ],
      edges: [
        { from: "s", to: "draft", kind: "next" },
        { from: "draft", to: "o", kind: "next" },
        {
          from: "draft",
          to: "log",
          kind: "delegate",
          when: "The notes need a changelog",
          limit: 2,
        },
      ],
    },
  ],
};

const missingModel: TeamFlow = {
  ...gated,
  agents: [
    {
      id: "builder",
      name: "Builder",
      modelSelection: { instanceId: ProviderInstanceId.make("gone"), model: "x" },
    },
    ...agents.slice(1),
  ],
};

/** A plain step, then a router that must name its branch. */
const plain: TeamFlow = {
  name: "Plain",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder", task: "Build it." },
    { id: "pick", name: "Pick", kind: "router", agentId: "reviewer" },
    { id: "ship", name: "Ship", kind: "output" },
    { id: "hold", name: "Hold", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "pick", kind: "next" },
    { from: "pick", to: "ship", kind: "next", when: "ship" },
    { from: "pick", to: "hold", kind: "next", when: "hold" },
  ],
};

/** A full agent goes on from a summary of another agent's research. */
const compact: TeamFlow = {
  name: "Compact",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "research", name: "Research", kind: "agent", agentId: "builder" },
    {
      id: "write",
      name: "Write",
      kind: "agent",
      agentId: "tester",
      context: "compact",
      sourceStepId: "research",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "research", kind: "next" },
    { from: "research", to: "write", kind: "next" },
    { from: "write", to: "out", kind: "next" },
  ],
};

/** The planner's session goes on with other work before a step means to resume it. */
const stale: TeamFlow = {
  name: "Stale",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "plan", name: "Plan", kind: "agent", agentId: "builder" },
    { id: "more", name: "More", kind: "agent", agentId: "builder", context: "continue" },
    {
      id: "act",
      name: "Act",
      kind: "agent",
      agentId: "builder",
      context: "from-step",
      sourceStepId: "plan",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "plan", kind: "next" },
    { from: "plan", to: "more", kind: "next" },
    { from: "more", to: "act", kind: "next" },
    { from: "act", to: "out", kind: "next" },
  ],
};

/** A test step works where the isolated planner did. */
const shared: TeamFlow = {
  name: "Shared",
  agents: agents.map((agent) =>
    agent.id === "builder"
      ? { ...agent, workspace: "isolated" as const, skills: ["planning"] }
      : { ...agent, skills: ["general"] },
  ),
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "plan", name: "Plan", kind: "agent", agentId: "builder" },
    {
      id: "test",
      name: "Test",
      kind: "agent",
      agentId: "tester",
      workspaceFrom: "plan",
      skills: ["tdd"],
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "plan", kind: "next" },
    { from: "plan", to: "test", kind: "next" },
    { from: "test", to: "out", kind: "next" },
  ],
};

/** A text-only router may send the draft back once. */
const judged: TeamFlow = {
  name: "Judged",
  agents: [
    ...agents,
    {
      id: "judge",
      name: "Judge",
      modelSelection: reviewer,
      instructions: "Judge strictly.",
      execution: "text",
    },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "draft", name: "Draft", kind: "agent", agentId: "builder" },
    { id: "judge", name: "Judge", kind: "router", agentId: "judge", task: "Pick a branch." },
    { id: "ship", name: "Ship", kind: "output" },
    { id: "hold", name: "Hold", kind: "output" },
  ],
  edges: [
    { from: "start", to: "draft", kind: "next" },
    { from: "draft", to: "judge", kind: "next" },
    { from: "judge", to: "ship", kind: "next", when: "ship" },
    { from: "judge", to: "hold", kind: "next", when: "hold" },
    { from: "judge", to: "draft", kind: "return", limit: 1 },
  ],
};

/** One step reads the message, one only an earlier result, one is text-only. */
const reading: TeamFlow = {
  name: "Reading",
  agents: [
    ...agents,
    { id: "writer", name: "Writer", modelSelection: reviewer, execution: "text" },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "look", name: "Look", kind: "agent", agentId: "builder" },
    {
      id: "pick",
      name: "Pick",
      kind: "agent",
      agentId: "tester",
      context: "selected",
      inputs: ["look"],
    },
    { id: "write", name: "Write", kind: "agent", agentId: "writer" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "look", kind: "next" },
    { from: "look", to: "pick", kind: "next" },
    { from: "pick", to: "write", kind: "next" },
    { from: "write", to: "out", kind: "next" },
  ],
};

/** A lead that keeps its conversation, with another agent's check between its two steps. */
const talking: TeamFlow = {
  name: "Talking",
  agents: agents.map((agent) =>
    agent.id === "builder" ? { ...agent, instructions: "Lead the work." } : agent,
  ),
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "plan", name: "Plan", kind: "agent", agentId: "builder", context: "conversation" },
    { id: "check", name: "Check", kind: "agent", agentId: "tester" },
    { id: "close", name: "Close", kind: "agent", agentId: "builder", context: "conversation" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "plan", kind: "next" },
    { from: "plan", to: "check", kind: "next" },
    { from: "check", to: "close", kind: "next" },
    { from: "close", to: "out", kind: "next" },
  ],
};

const storedTeamFlowRun = OrchestrationV2RunJson.mapFields(({ teamFlowRun }) => ({ teamFlowRun }));
const encodeStored = Schema.encodeSync(storedTeamFlowRun);
const decodeStored = Schema.decodeSync(storedTeamFlowRun);
const encodePlain = Schema.encodeSync(OrchestrationV2TeamFlowRunState);
// A server from before the execution format reads the same fields and ignores the rest.
const readOld = Schema.decodeUnknownSync(OrchestrationV2TeamFlowRunState);

const flows: Record<string, TeamFlow> = {
  ship: forkJoin,
  reworked,
  reworkedFresh: {
    ...reworked,
    nodes: reworked.nodes.map((node) =>
      node.id === "build" ? { ...node, context: "fresh" } : node,
    ),
  },
  reworkedContinue: {
    ...reworked,
    nodes: reworked.nodes.map((node) =>
      node.id === "build" ? { ...node, context: "continue" } : node,
    ),
  },
  shipContinued: {
    ...forkJoin,
    nodes: forkJoin.nodes.map((node) =>
      node.id === "review" ? { ...node, context: "continue" } : node,
    ),
  },
  gated,
  consult: consulting,
  nested,
  missing: missingModel,
  plain,
  compact,
  consultText: {
    ...consulting,
    agents: agents.map((a) =>
      a.id === "reviewer" ? { ...a, execution: "text", instructions: "Respond in Finnish." } : a,
    ),
  },
  stale,
  judged,
  reading,
  talking,
  shared,
  budgeted: { ...talking, name: "Budgeted", budget: { tokens: 10 } },
  lean: {
    ...talking,
    name: "Lean",
    agents: agents.map((agent) =>
      agent.id === "builder" ? { ...agent, lean: "tools", skills: ["review"] } : agent,
    ),
  },
};

interface Started {
  readonly input: TeamFlowStepStart;
  readonly turn: TeamFlowStepTurn;
  readonly answer: Deferred.Deferred<TeamFlowStepResult>;
}

interface Asked {
  readonly request: TeamFlowTextRequest;
  readonly reply: Deferred.Deferred<TeamFlowTextAnswer, TeamFlowExecutionError>;
}

interface Ran {
  readonly request: TeamFlowScriptRequest;
  readonly done: Deferred.Deferred<string, TeamFlowExecutionError>;
}

/** Stands in for step threads, text answers and scripts: the test answers each one. */
function makeScript() {
  const started: Started[] = [];
  const interrupted: TeamFlowStepTurn[] = [];
  const asked: Asked[] = [];
  const ran: Ran[] = [];
  // Work a stop interrupted, by the request it was doing.
  const abandoned: Array<TeamFlowTextRequest | TeamFlowScriptRequest> = [];
  const textProblem: { value: string | undefined } = { value: undefined };
  // What each script file hashes to now; a path missing here is not a file in the project.
  const files = new Map<string, string>([["scripts/lint.sh", "1".repeat(64)]]);
  const pinned: Array<ReadonlyArray<string>> = [];
  // Threads of earlier runs that can take no new message.
  const gone = new Set<ThreadId>();
  // Threads that work in a worktree of their own.
  const worktrees = new Map<ThreadId, string>();
  let next = 0;
  const execution = TeamFlowExecution.of({
    textProblem: () => Effect.sync(() => textProblem.value),
    pinScripts: ({ paths }) =>
      Effect.sync(() => {
        pinned.push(paths);
        return paths.flatMap((path) => {
          const sha256 = files.get(path);
          return sha256 === undefined ? [] : [{ path, sha256 }];
        });
      }),
    answer: (request) =>
      Effect.suspend(() => {
        const reply = Deferred.makeUnsafe<TeamFlowTextAnswer, TeamFlowExecutionError>();
        asked.push({ request, reply });
        return Deferred.await(reply);
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => abandoned.push(request)))),
    runScript: (request) =>
      Effect.suspend(() => {
        const done = Deferred.makeUnsafe<string, TeamFlowExecutionError>();
        ran.push({ request, done });
        return Deferred.await(done);
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => abandoned.push(request)))),
  });
  const service = TeamFlowSteps.of({
    earlierSession: (threadId) =>
      Effect.sync(() =>
        gone.has(threadId)
          ? undefined
          : { runtimeMode: "full-access" as const, worktreePath: null },
      ),
    workspace: (threadId) =>
      Effect.sync(() =>
        gone.has(threadId)
          ? undefined
          : { worktreePath: worktrees.get(threadId) ?? null, branch: null },
      ),
    lastTurn: (threadId) =>
      Effect.sync(() => {
        const turn = started.findLast((entry) => entry.turn.threadId === threadId)?.turn.turnId;
        return turn === undefined ? undefined : { latest: turn, sent: turn };
      }),
    start: (input) =>
      Effect.sync(() => {
        const existing = started.find((entry) => entry.input.key === input.key);
        if (existing !== undefined) return existing.turn;
        next += 1;
        const turn = {
          threadId: input.thread ?? ThreadId.make(`thread:step:${next}`),
          turnId: RunId.make(`run:step:${next}`),
        };
        started.push({ input, turn, answer: Deferred.makeUnsafe<TeamFlowStepResult>() });
        return turn;
      }),
    result: (turn) =>
      Deferred.await(started.find((entry) => entry.turn.turnId === turn.turnId)!.answer),
    interrupt: (turn) =>
      Effect.gen(function* () {
        interrupted.push({ threadId: turn.threadId, turnId: turn.turnId });
        const entry = started.find((candidate) => candidate.turn.turnId === turn.turnId);
        if (entry !== undefined)
          yield* Deferred.succeed(entry.answer, { ending: "stopped", reply: "" });
      }),
  });
  return {
    service,
    execution,
    started,
    interrupted,
    asked,
    ran,
    abandoned,
    textProblem,
    files,
    pinned,
    gone,
    worktrees,
  };
}

const layerDatabase = SqlitePersistence.layerMemory;
const layerSettings = ServerSettings.layerTest({
  enableAgentTeams: true,
  responseStreamingMode: "turn",
}).pipe(Layer.orDie);
const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
  {
    instanceId: coder.instanceId,
    driver: codexDriver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("a team flow run starts no provider session"),
  } as ProviderAdapter.ProviderAdapter["Service"],
]);

/** One server: the real orchestrator, thread service and team store over in-memory storage. */
const layerHarness = ThreadManagement.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry({ name: "team-flow-runtime" }, layerRegistry, {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        serverSettings: layerSettings,
        providers: [codexProvider],
      }),
    ),
  ),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(TeamFlowStore.layer),
  Layer.provideMerge(DocumentText.layer),
  Layer.provideMerge(layerSettings),
  Layer.provideMerge(ProviderRegistryMock.layer([codexProvider])),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3code-team-flow-runtime-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A runtime of its own, as one server process has; closing its scope is the process ending. */
const buildRuntime = (
  script: ReturnType<typeof makeScript>,
  quiet: ReturnType<typeof makeController>,
) =>
  Layer.build(
    TeamFlowRuntime.layer.pipe(
      Layer.provide(Layer.succeed(TeamFlowSteps, script.service)),
      Layer.provide(Layer.succeed(TeamFlowExecution, script.execution)),
      Layer.provide(Layer.succeed(Quiescence, quiet.tracker)),
    ),
  ).pipe(Effect.map((context) => Context.get(context, TeamFlowRuntime.TeamFlowRuntime)));

const send = Effect.fn("test.send")(function* (
  name: string,
  flow: string,
  text: string,
  message: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?: OrchestrationMessageContext;
  } = { attachments: [] },
) {
  const published = yield* (yield* TeamFlowStore.TeamFlowStore)
    .publish({ graph: flows[flow]! }, { person: true })
    .pipe(Effect.orDie);
  const pick = teamFlowPick(published.summary.id, published.version.version);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:flow:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:flow:${name}:create`),
    threadId,
    projectId: ProjectId.make("project:flow"),
    title: "Flow",
    modelSelection: coder,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    agentTeamId: ThreadAgentTeamId.make(pick),
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:flow:${name}:send`),
    threadId,
    messageId: MessageId.make(`message:flow:${name}`),
    text,
    ...message,
    dispatchMode: { type: "start_immediately" },
  });
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain().pipe(Effect.orDie);
  return { threadId, runId: run.id };
});

/** Sends another message to a thread `send` made; returns the run it became. */
const sendAgain = Effect.fn("test.sendAgain")(function* (
  threadId: ThreadId,
  id: string,
  text: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make(`message:${threadId}:${id}`);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:${threadId}:${id}`),
    threadId,
    messageId,
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain().pipe(Effect.orDie);
  return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.userMessageId === messageId,
  )!.id;
});

const readRun = (threadId: ThreadId, runId: RunId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) => store.getRun(threadId, runId)).pipe(
    Effect.orDie,
    Effect.map((run) => run as OrchestrationV2Run),
  );

const stepStatus = (run: OrchestrationV2Run) =>
  Object.fromEntries((run.teamFlow?.steps ?? []).map((step) => [step.key, step.status]));

const answer = (entry: Started, output: Record<string, unknown>) =>
  Deferred.succeed(entry.answer, { ending: "completed", reply: "", output, tokens: 10 });

describe("TeamFlowRuntime", () => {
  it.effect("runs a fork and join, sends work back once, and answers in the thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("fork", "ship", "Ship v2.");

        const accepted = yield* readRun(threadId, runId);
        assert.equal(accepted.status, "running", "the flow took the turn, no provider did");
        assert.equal(accepted.teamFlowRun?.version, 1);
        yield* runtime.reconcile(threadId, runId);

        assert.deepEqual(
          script.started.map((entry) => entry.input.title),
          ["Ship: Build", "Ship: Test"],
          "both branches start at once",
        );
        const [build, test] = script.started;
        assert.deepEqual(build!.input.modelSelection, coder);
        assert.isFalse(
          build!.input.prompt.includes(SECRET),
          "instructions stay out of the message",
        );
        assert.include(build!.input.prompt, "Ship v2.");
        // Nothing to choose: no output is asked for, so no route or call can be submitted.
        assert.isUndefined(build!.input.outputSchema);
        assert.include(build!.input.prompt, "end your turn with your full answer as your reply");
        assert.notInclude(build!.input.prompt, "submit your result");
        assert.notInclude(build!.input.prompt, "returnTo", "a step offers only its own routes");

        yield* answer(build!, { result: "Built v2." });
        yield* quiet.awaitIdle;
        assert.lengthOf(script.started, 2, "the review waits for both branches");
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:flow:fork:future"),
          threadId,
          messageId: MessageId.make("message:flow:fork:future"),
          createdBy: "user",
          creationSource: "web",
          text: "FUTURE-MESSAGE",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* answer(test!, { result: "Tests pass." });
        yield* quiet.awaitIdle;

        const review = script.started[2]!;
        assert.deepEqual(review.input.modelSelection, reviewer);
        assert.include(review.input.prompt, "Built v2.");
        assert.include(review.input.prompt, "Tests pass.");
        assert.notInclude(review.input.prompt, "FUTURE-MESSAGE");
        assert.deepEqual(
          (review.input.outputSchema!.properties as { returnTo: { enum: string[] } }).returnTo.enum,
          ["build"],
        );
        assert.include(
          review.input.prompt,
          'Send the work back to "Build" (agent "Builder") to be redone: set `returnTo` to "build"',
        );
        assert.include(review.input.prompt, "Its task: Build it. 1 of 1 left in this run.");
        assert.notInclude(review.input.prompt, SECRET, "the target's instructions stay private");

        yield* answer(review, { result: "Rename the flag.", returnTo: "build" });
        yield* quiet.awaitIdle;
        const rebuild = script.started[3]!;
        assert.equal(rebuild.input.title, "Ship: Build");
        assert.equal(
          rebuild.input.thread,
          build!.turn.threadId,
          "the rework goes on in its thread",
        );
        assert.include(rebuild.input.prompt, "Rename the flag.");
        assert.notInclude(rebuild.input.prompt, "Ship v2.");
        assert.include(rebuild.input.prompt, "again, in the session where you did it before.");
        assert.deepEqual(stepStatus(yield* readRun(threadId, runId)), {
          "start#1": "completed",
          "build#1": "completed",
          "test#1": "completed",
          "review#1": "completed",
          "build#2": "running",
        });

        yield* answer(rebuild, { result: "Built v2 with the new flag." });
        yield* quiet.awaitIdle;
        const rereview = script.started[4]!;
        assert.include(rereview.input.prompt, "Built v2 with the new flag.");
        assert.include(rereview.input.prompt, "Tests pass.", "the untouched branch is read again");
        assert.include(rereview.input.prompt, "None of its 1 left in this run");
        assert.include(rereview.input.prompt, "pauses the run for a person");
        yield* answer(rereview, { result: "Ship it.", returnTo: "build" });
        yield* quiet.awaitIdle;

        const exhausted = yield* readRun(threadId, runId);
        assert.equal(exhausted.teamFlow?.status, "paused", "a second return is past the limit");
        assert.equal(
          exhausted.teamFlow?.steps.find((step) => step.key === "review#2")?.status,
          "exhausted",
        );
        const intake = yield* intakeFor;
        yield* intake({ type: "team-flow.control", action: "resume" }, threadId, runId, true);
        yield* quiet.awaitIdle;

        const done = yield* readRun(threadId, runId);
        assert.equal(done.status, "completed");
        assert.equal(done.teamFlow?.status, "completed");
        assert.isUndefined(done.teamFlowRun?.graph, "the pinned graph is dropped at the end");
        const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.equal(
          projection.messages.findLast((message) => message.role === "assistant")?.text,
          "Ship it.",
        );
        const wire = projectThreadProjectionForWire(projection).runs[0]!;
        assert.isUndefined(wire.teamFlowRun, "clients never get the private state");
        assert.equal(wire.teamFlow?.status, "completed");
        assert.lengthOf(script.started, 5);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("tells a reworked step only what changed in its session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const attachment: ChatAttachment = {
          type: "image",
          id: ChatAttachmentId.make("lead-00000000-0000-4000-8000-000000000002"),
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const { threadId, runId } = yield* send("delta", "reworked", "Ship v2.", {
          attachments: [attachment],
        });
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Plan: three steps." });
        yield* quiet.awaitIdle;
        const build = script.started[1]!;
        assert.include(build.input.prompt, "Ship v2.");
        assert.include(build.input.prompt, "Plan: three steps.");
        assert.deepStrictEqual(build.input.message?.attachments, [attachment]);
        yield* answer(build, { result: "Built v2." });
        yield* quiet.awaitIdle;
        yield* answer(script.started[2]!, { result: "Rename the flag.", returnTo: "build" });
        yield* quiet.awaitIdle;

        const rebuild = script.started[3]!;
        const { prompt } = rebuild.input;
        assert.equal(rebuild.input.thread, build.turn.threadId);
        assert.include(prompt, "Rename the flag.");
        assert.include(prompt, "again, in the session where you did it before.");
        assert.include(prompt, "The request is the one you were given earlier in this session.");
        assert.notInclude(prompt, "Ship v2.");
        assert.notInclude(prompt, "Plan: three steps.");
        assert.include(
          prompt,
          'Unchanged since then, as you were given them earlier in this session: the results of "Plan".',
        );
        assert.notInclude(prompt, "Results of the steps before yours");
        assert.isUndefined(rebuild.input.message);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("gives the request again to a retry in the session of a failed attempt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("retry-request", "reworkedContinue", "Ship v2.");
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Plan: three steps." });
        yield* quiet.awaitIdle;
        const build = script.started[1]!;
        yield* Deferred.succeed(build.answer, { ending: "failed", reply: "" });
        yield* quiet.awaitIdle;
        assert.equal(stepStatus(yield* readRun(threadId, runId))["build#1"], "failed");
        const intake = yield* intakeFor;
        yield* intake(
          { type: "team-flow.control", action: "retry", stepKey: "build#1" },
          threadId,
          runId,
          true,
        );
        yield* runtime.reconcile(threadId, runId);
        yield* quiet.awaitIdle;

        const retry = script.started[2]!;
        assert.equal(retry.input.thread, build.turn.threadId, "the agent's session goes on");
        assert.include(retry.input.prompt, "Ship v2.");
        assert.include(retry.input.prompt, "Plan: three steps.");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("gives a continued step the redone result and names the untouched one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("continued", "shipContinued", "Ship v2.");
        yield* runtime.reconcile(threadId, runId);
        const [build, test] = script.started;
        yield* answer(build!, { result: "Built v2." });
        yield* answer(test!, { result: "Tests pass." });
        yield* quiet.awaitIdle;
        const review = script.started[2]!;
        yield* answer(review, { result: "Rename the flag.", returnTo: "build" });
        yield* quiet.awaitIdle;
        yield* answer(script.started[3]!, { result: "Built v2 with the new flag." });
        yield* quiet.awaitIdle;

        const rereview = script.started[4]!;
        const { prompt } = rereview.input;
        assert.equal(rereview.input.thread, review.turn.threadId);
        assert.include(
          prompt,
          "Results of the steps before yours that changed since then:\n\n## Build\n\nBuilt v2 with the new flag.",
        );
        assert.notInclude(prompt, "Tests pass.");
        assert.include(prompt, 'the results of "Test".');
        assert.notInclude(prompt, "Ship v2.");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("gives a fresh rework the full prompt again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("anew", "reworkedFresh", "Ship v2.");
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Plan: three steps." });
        yield* quiet.awaitIdle;
        yield* answer(script.started[1]!, { result: "Built v2." });
        yield* quiet.awaitIdle;
        yield* answer(script.started[2]!, { result: "Rename the flag.", returnTo: "build" });
        yield* quiet.awaitIdle;

        const rebuild = script.started[3]!;
        assert.isUndefined(rebuild.input.thread);
        assert.include(rebuild.input.prompt, "Ship v2.");
        assert.include(rebuild.input.prompt, "Plan: three steps.");
        assert.include(rebuild.input.prompt, "Rename the flag.");
        assert.notInclude(rebuild.input.prompt, "in the session where you did it before");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("hands the message's files to the steps that read the message", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const id = ChatAttachmentId.make("lead-00000000-0000-4000-8000-000000000001");
        const contextId = ComposerContextId.make("image_shot");
        const message = {
          attachments: [
            { type: "image", id, name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
          ],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "image",
                contextId,
                label: "shot.png",
                attachmentId: id,
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 4,
              },
            ],
          },
        } as const;
        const text = "Match ![shot.png](t3-context://v1/image/image_shot).";
        const { threadId, runId } = yield* send("files", "reading", text, message);
        yield* runtime.reconcile(threadId, runId);
        const look = script.started[0]!;
        assert.deepStrictEqual(look.input.message?.attachments, message.attachments);
        assert.strictEqual(look.input.message?.context?.records[0]?.contextId, contextId);
        yield* answer(look, { result: "Blue." });
        yield* quiet.awaitIdle;
        const pick = script.started[1]!;
        assert.notInclude(pick.input.prompt, "shot.png");
        assert.isUndefined(pick.input.message);
        yield* answer(pick, { result: "Picked." });
        yield* quiet.awaitIdle;
        assert.include(
          script.asked[0]!.request.prompt,
          "The request came with files you cannot see: shot.png.",
        );
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("keeps a conversation step's session across the thread's messages while it can", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("talk", "talking", "Add a flag.");
        /** Answers each of the run's three steps; returns how they were started. */
        const play = Effect.fn("test.play")(function* (run: RunId) {
          const from = script.started.length;
          yield* runtime.reconcile(threadId, run);
          for (const said of ["Planned.", "Checked.", "Closed."]) {
            yield* answer(script.started.at(-1)!, { result: said });
            yield* quiet.awaitIdle;
          }
          assert.equal((yield* readRun(threadId, run)).teamFlow?.status, "completed");
          return script.started.slice(from);
        });

        const [plan, check, close] = yield* play(runId);
        assert.isUndefined(plan!.input.thread);
        assert.include(plan!.input.prompt, "Add a flag.");
        assert.equal(close!.input.thread, plan!.turn.threadId);
        assert.notInclude(close!.input.prompt, "Add a flag.", "its session has the request");
        assert.include(close!.input.prompt, "Checked.");

        const second = yield* play(yield* sendAgain(threadId, "two", "Now rename it."));
        assert.deepEqual(
          second.map((entry) => entry.turn.threadId === plan!.turn.threadId),
          [true, false, true],
        );
        assert.notEqual(second[1]!.turn.threadId, check!.turn.threadId);
        assert.include(second[0]!.input.prompt, "Now rename it.");
        assert.notInclude(second[0]!.input.prompt, "The conversation before it:");
        assert.notInclude(second[2]!.input.prompt, "Now rename it.");

        script.gone.add(plan!.turn.threadId);
        const third = yield* play(yield* sendAgain(threadId, "three", "And document it."));
        assert.isUndefined(third[0]!.input.thread, "a session that is gone starts a new one");
        assert.include(third[0]!.input.prompt, "The conversation before it:");
        assert.include(third[0]!.input.prompt, "Now rename it.");
        assert.equal(third[2]!.input.thread, third[0]!.turn.threadId);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("starts a lean agent's step with its lean session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const lean = yield* send("lean", "lean", "Add a flag.");
        yield* runtime.reconcile(lean.threadId, lean.runId);
        assert.deepEqual(script.started[0]!.input.leanSession, {
          level: "tools",
          skills: ["review"],
        });
        const plain = yield* send("plain-lean", "talking", "Add a flag.");
        yield* runtime.reconcile(plain.threadId, plain.runId);
        assert.isUndefined(script.started[1]!.input.leanSession);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("starts a new conversation thread when the agent's lean session changed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("lean-change", "talking", "Add a flag.");
        const play = Effect.fn("test.play")(function* (run: RunId) {
          const from = script.started.length;
          yield* runtime.reconcile(threadId, run);
          for (const said of ["Planned.", "Checked.", "Closed."]) {
            yield* answer(script.started.at(-1)!, { result: said });
            yield* quiet.awaitIdle;
          }
          return script.started.slice(from);
        });
        const first = yield* play(runId);

        const store = yield* TeamFlowStore.TeamFlowStore;
        const flowId = (yield* store.list.pipe(Effect.orDie)).find(
          (flow) => flow.name === "Talking",
        )!.id;
        const next = yield* store
          .publish(
            {
              id: flowId,
              expectedVersion: 1,
              formatVersion: TEAM_FLOW_FILE_LEAN_FORMAT_VERSION,
              graph: {
                ...talking,
                agents: agents.map((agent) =>
                  agent.id === "builder" ? { ...agent, lean: "tools" } : agent,
                ),
              },
            },
            { person: true },
          )
          .pipe(Effect.orDie);
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:flow:lean-change:choose"),
          threadId,
          agentTeamId: teamFlowPick(flowId, next.version.version),
        });
        const second = yield* play(yield* sendAgain(threadId, "two", "Now rename it."));
        assert.isUndefined(second[0]!.input.thread, "the lean change starts a new session");
        assert.notEqual(second[0]!.turn.threadId, first[0]!.turn.threadId);
        assert.deepEqual(second[0]!.input.leanSession, { level: "tools", skills: [] });

        const skilled = yield* store
          .publish(
            {
              id: flowId,
              expectedVersion: next.version.version,
              formatVersion: TEAM_FLOW_FILE_LEAN_FORMAT_VERSION,
              graph: {
                ...talking,
                agents: agents.map((agent) =>
                  agent.id === "builder" ? { ...agent, lean: "tools", skills: ["review"] } : agent,
                ),
              },
            },
            { person: true },
          )
          .pipe(Effect.orDie);
        yield* (yield* Orchestrator.OrchestratorV2).dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:flow:lean-change:skill"),
          threadId,
          agentTeamId: teamFlowPick(flowId, skilled.version.version),
        });
        const third = yield* play(yield* sendAgain(threadId, "three", "Now document it."));
        assert.notEqual(third[0]!.turn.threadId, second[0]!.turn.threadId);
        assert.deepEqual(third[0]!.input.leanSession, { level: "tools", skills: ["review"] });
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("takes an approval only from a signed-in person", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, runId } = yield* send("gate", "gated", "Release.");
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Release notes." });
        yield* quiet.awaitIdle;

        const requestId = teamFlowApprovalRequestId(runId, "gate#1");
        const waiting = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          waiting.runs.find((run) => run.id === runId)?.teamFlow?.status,
          "waiting-approval",
        );
        assert.equal(
          waiting.runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
        const respond = (person: boolean | undefined) =>
          intakeFor.pipe(
            Effect.flatMap((intake) =>
              intake(
                { type: "runtime-request.respond", requestId, decision: "accept" },
                threadId,
                runId,
                person,
              ),
            ),
            Effect.flip,
          );
        // An agent, a guest or any other caller cannot answer it, whatever it sends.
        assert.equal((yield* respond(undefined))._tag, "OrchestratorCommandRejectedError");
        assert.equal((yield* respond(false))._tag, "OrchestratorCommandRejectedError");
        const direct = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("command:flow:gate:direct"),
            threadId,
            requestId,
            decision: "accept",
          })
          .pipe(Effect.flip);
        assert.equal(direct._tag, "OrchestratorDispatchError");
        const forged = yield* orchestrator
          .dispatch({
            type: "team-flow.control",
            commandId: CommandId.make("command:flow:gate:forged"),
            threadId,
            runId,
            action: "resume",
          })
          .pipe(Effect.flip);
        assert.equal(forged._tag, "OrchestratorDispatchError");
        assert.equal((yield* readRun(threadId, runId)).status, "running");

        const intake = yield* intakeFor;
        yield* intake(
          { type: "runtime-request.respond", requestId, decision: "accept", feedback: "Go." },
          threadId,
          runId,
          true,
        );
        yield* quiet.awaitIdle;
        const done = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(done.runs[0]!.status, "completed");
        assert.equal(
          done.runtimeRequests.find((request) => request.id === requestId)?.status,
          "resolved",
        );
        assert.equal(
          done.messages.findLast((message) => message.role === "assistant")?.text,
          "Release notes.\n\nApproved: Go.",
        );
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("includes the text-only expert's own instructions only in its consultation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("ask-text", "consultText", "Plan.");
        yield* runtime.reconcile(threadId, runId);
        const build = script.started[0]!;
        assert.notInclude(build.input.prompt, "Respond in Finnish.");
        yield* answer(build, { result: "", consult: { to: "ask", question: "Which port?" } });
        yield* quiet.awaitIdle;
        const ask = script.asked[0]!;
        assert.include(ask.request.prompt, "Which port?");
        assert.include(ask.request.prompt, "Respond in Finnish.");
        assert.notInclude(ask.request.prompt, SECRET);
        yield* Deferred.succeed(ask.reply, { text: "Portti 8080." });
        yield* quiet.awaitIdle;
        const resume = script.started[1]!;
        assert.include(resume.input.prompt, "Portti 8080.");
        assert.notInclude(resume.input.prompt, "Respond in Finnish.");
        yield* answer(resume, { result: "8080." });
        yield* quiet.awaitIdle;
        assert.equal((yield* readRun(threadId, runId)).status, "completed");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("lets a step consult another agent once, then answer on its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("consult", "consult", "Plan.");
        yield* runtime.reconcile(threadId, runId);
        const build = script.started[0]!;
        assert.deepEqual(
          (build.input.outputSchema!.properties as { consult: { properties: { to: unknown } } })
            .consult.properties.to,
          { type: "string", enum: ["ask"] },
        );
        assert.include(
          build.input.prompt,
          'Ask "Expert" (agent "Reviewer"): set `consult.to` to "ask" and `consult.question` to your question',
        );
        assert.include(build.input.prompt, "1 of 1 left in this run.");
        assert.include(build.input.prompt, "you get no other tools, skills or threads for them");
        yield* answer(build, { result: "", consult: { to: "ask", question: "Which port?" } });
        yield* quiet.awaitIdle;

        const ask = script.started[1]!;
        assert.equal(ask.input.title, "Consult: Expert");
        assert.include(ask.input.prompt, "Which port?");
        assert.notInclude(ask.input.prompt, "consult.to", "an asked step has no routes");
        yield* answer(ask, { result: "Use 8080." });
        yield* quiet.awaitIdle;

        const resumed = script.started[2]!;
        assert.equal(resumed.input.thread, build.turn.threadId, "the asker goes on where it was");
        assert.include(resumed.input.prompt, "Use 8080.");
        assert.include(
          resumed.input.prompt,
          'set `consult.to` to "ask"',
          "a resumed step still sees its routes",
        );
        assert.include(resumed.input.prompt, "None of its 1 left in this run");
        yield* answer(resumed, { result: "", consult: { to: "ask", question: "And the host?" } });
        yield* quiet.awaitIdle;

        const refused = script.started[3]!;
        assert.equal(refused.input.thread, build.turn.threadId, "past the limit nobody is asked");
        assert.include(refused.input.prompt, "the limit");
        // A refused call leaves nothing to choose, so no output is asked for at all.
        assert.isUndefined(refused.input.outputSchema);
        assert.notInclude(refused.input.prompt, "consult.to", "a refused call is not offered");
        yield* answer(refused, { result: "Port 8080 on localhost." });
        yield* quiet.awaitIdle;
        const done = yield* readRun(threadId, runId);
        assert.equal(done.status, "completed");
        assert.lengthOf(script.started, 4);
        assert.deepEqual(done.teamFlow?.edges, [
          { from: "build", to: "ask", kind: "consult", used: 1 },
        ]);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("names a subflow step's delegation and counts it inside the subflow", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("nested", "nested", "Release notes.");
        yield* runtime.reconcile(threadId, runId);
        const draft = script.started[0]!;
        assert.equal(draft.input.title, "Nested: Draft");
        assert.include(
          draft.input.prompt,
          'Hand part of your work to "Changelog" (agent "Builder"): set `consult.to` to "log"',
        );
        assert.include(
          draft.input.prompt,
          "Use it when: The notes need a changelog. 2 of 2 left in this run.",
        );
        assert.notInclude(draft.input.prompt, SECRET, "the target's instructions stay private");
        yield* answer(draft, { result: "", consult: { to: "log", question: "List the fixes." } });
        yield* quiet.awaitIdle;

        const log = script.started[1]!;
        assert.include(log.input.prompt, "hands you this part of its work");
        assert.notInclude(log.input.prompt, "consult.to");
        yield* answer(log, { result: "Fixed the port." });
        yield* quiet.awaitIdle;

        const resumed = script.started[2]!;
        assert.equal(resumed.input.thread, draft.turn.threadId);
        assert.include(resumed.input.prompt, "Fixed the port.");
        assert.include(resumed.input.prompt, "1 of 2 left in this run.");
        yield* answer(resumed, { result: "Notes with a changelog." });
        yield* quiet.awaitIdle;
        const done = yield* readRun(threadId, runId);
        assert.equal(done.status, "completed");
        assert.deepEqual(done.teamFlow?.edges, [
          { from: "draft", to: "log", kind: "delegate", subflowPath: ["part"], used: 1 },
        ]);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("refuses a flow whose model is not here, before any step starts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("missing", "missing", "Go.");
        yield* runtime.reconcile(threadId, runId);
        const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.equal(projection.runs[0]!.status, "failed");
        assert.lengthOf(script.started, 0);
        const notice = projection.turnItems.find((item) => item.type === "system_notice");
        assert.include(notice?.type === "system_notice" ? notice.message : "", "gone");
        assert.isUndefined(
          projection.messages.find((message) => message.role === "assistant"),
          "a refused flow never turns into an ordinary reply",
        );
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("finishes stopping every step even after a restart during Stop", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const { threadId, runId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* buildRuntime(script, quiet);
            const sent = yield* send("stop", "ship", "Ship.");
            yield* runtime.reconcile(sent.threadId, sent.runId);
            assert.lengthOf(script.started, 2);
            const intake = yield* intakeFor;
            yield* intake(
              { type: "team-flow.control", action: "stop" },
              sent.threadId,
              sent.runId,
              true,
            );
            // Crash after the parent commits the cancellation but before its children see it.
            yield* (yield* Orchestrator.OrchestratorV2).dispatch({
              type: "team-flow.apply",
              commandId: CommandId.make("command:flow:stop:settle"),
              threadId: sent.threadId,
              runId: sent.runId,
              input: { type: "settle" },
            });
            return sent;
          }),
        );
        let offline = true;
        const service = TeamFlowSteps.of({
          ...script.service,
          interrupt: (turn) =>
            offline
              ? Effect.fail(new TeamFlowStepError({ reason: "Connection lost" }))
              : script.service.interrupt(turn),
        });
        const runtime = yield* buildRuntime({ ...script, service }, quiet);
        yield* runtime.resume;
        assert.lengthOf((yield* readRun(threadId, runId)).teamFlowRun?.pendingStops ?? [], 2);
        offline = false;
        // No other events arrive to wake the runtime after connectivity returns.
        yield* TestClock.adjust("10 seconds");
        yield* quiet.awaitIdle;
        const stopped = yield* readRun(threadId, runId);
        assert.equal(stopped.status, "interrupted");
        assert.isUndefined(stopped.teamFlowRun?.pendingStops);
        yield* runtime.resume;
        assert.equal(stopped.teamFlow?.status, "cancelled");
        assert.sameMembers(
          script.interrupted.map((turn) => turn.turnId),
          script.started.map((entry) => entry.turn.turnId),
        );
        assert.lengthOf(script.started, 2, "nothing starts after Stop");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("keeps the original turn when paused during launch and while awaiting approval", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const { threadId, runId } = yield* send("pause", "gated", "Release.");
        const intake = yield* intakeFor;
        const pause = intake({ type: "team-flow.control", action: "pause" }, threadId, runId, true);
        const context = yield* Effect.context<Effect.Services<typeof pause>>();
        const service = TeamFlowSteps.of({
          ...script.service,
          start: (input) =>
            script.service
              .start(input)
              .pipe(Effect.tap(() => pause.pipe(Effect.provide(context), Effect.orDie))),
        });
        const runtime = yield* buildRuntime({ ...script, service }, quiet);
        yield* runtime.reconcile(threadId, runId);
        assert.isEmpty(script.interrupted);
        assert.equal((yield* readRun(threadId, runId)).teamFlow?.status, "paused");
        yield* answer(script.started[0]!, { result: "Release notes." });
        yield* quiet.awaitIdle;
        for (let i = 0; i <= TEAM_FLOW_MAX_RESTARTS; i++) yield* runtime.resume;
        const paused = yield* readRun(threadId, runId);
        assert.equal(paused.teamFlowRun?.restarts, 0);
        assert.deepEqual(stepStatus(paused), { "start#1": "completed", "build#1": "completed" });
        yield* intake({ type: "team-flow.control", action: "resume" }, threadId, runId, true);
        for (let i = 0; i <= TEAM_FLOW_MAX_RESTARTS; i++) yield* runtime.resume;
        const waiting = yield* readRun(threadId, runId);
        assert.equal(waiting.teamFlow?.status, "waiting-approval");
        assert.equal(waiting.teamFlowRun?.restarts, 0);
        yield* intake(
          {
            type: "runtime-request.respond",
            requestId: teamFlowApprovalRequestId(runId, "gate#1"),
            decision: "accept",
          },
          threadId,
          runId,
          true,
        );
        assert.equal((yield* readRun(threadId, runId)).status, "completed");
        assert.lengthOf(script.started, 1);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("goes on after a restart without starting a step twice", () =>
    Effect.gen(function* () {
      const script = makeScript();
      const quiet = makeController();
      const { threadId, runId } = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* buildRuntime(script, quiet);
          const sent = yield* send("restart", "ship", "Ship.");
          yield* runtime.reconcile(sent.threadId, sent.runId);
          return sent;
        }),
      );
      assert.lengthOf(script.started, 2);
      const events = yield* OrchestrationEventStore.OrchestrationEventStore.pipe(
        Effect.provide(OrchestrationEventStore.layer),
      );
      const replay = yield* events
        .readAgentEvents({ threadId, eventType: "run.updated" })
        .pipe(Stream.runCollect);
      const updates = replay.flatMap(({ event }) =>
        event.type === "run.updated" && event.payload.teamFlow !== undefined ? [event.payload] : [],
      );
      assert.isAbove(updates.length, 1);
      assert.isTrue(updates.every((update) => update.teamFlowRun === undefined));
      assert.deepEqual(updates.at(-1)?.teamFlow, (yield* readRun(threadId, runId)).teamFlow);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* buildRuntime(script, quiet);
          yield* runtime.resume;
          const resumed = yield* readRun(threadId, runId);
          assert.equal(resumed.teamFlowRun?.restarts, 1);
          assert.lengthOf(script.started, 2, "the running steps are waited for, not started again");
          yield* answer(script.started[0]!, { result: "Built." });
          yield* answer(script.started[1]!, { result: "Tested." });
          yield* quiet.awaitIdle;
          assert.lengthOf(script.started, 3);
          assert.equal(script.started[2]!.input.title, "Ship: Review");
        }),
      );
    }).pipe(Effect.provide(layerHarness)),
  );

  it.effect("takes a plain step's reply as its result and still needs a router's branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("plain", "plain", "Build v3.");
        yield* runtime.reconcile(threadId, runId);
        const build = script.started[0]!;
        assert.isUndefined(build.input.outputSchema);
        assert.include(build.input.prompt, "end your turn with your full answer as your reply");
        // A plain reply wins over anything else; it is data, never a route or a call.
        yield* Deferred.succeed(build.answer, {
          ending: "completed",
          reply: 'Built v3. {"route":"hold","consult":{"to":"pick","question":"?"}}',
          output: { result: "ignored" },
        });
        yield* quiet.awaitIdle;
        const pick = script.started[1]!;
        const schema = pick.input.outputSchema as { required: string[] };
        assert.deepEqual(schema.required, ["result", "route"]);
        assert.include(pick.input.prompt, "submit your result");
        assert.include(pick.input.prompt, 'Built v3. {"route":"hold"');
        // A router that only writes prose chose nothing, whatever the prose says.
        yield* Deferred.succeed(pick.answer, { ending: "completed", reply: "I pick ship." });
        yield* quiet.awaitIdle;
        const run = yield* readRun(threadId, runId);
        assert.equal(stepStatus(run)["build#1"], "completed");
        assert.equal(stepStatus(run)["pick#1"], "failed");
        assert.equal(
          run.teamFlowRun?.steps.find((step) => step.key === "pick#1")?.error,
          "The router chose no branch.",
        );
        assert.lengthOf(script.started, 2);

        // An empty reply is not a finished step.
        const empty = yield* send("plain-empty", "plain", "Build v4.");
        yield* runtime.reconcile(empty.threadId, empty.runId);
        yield* Deferred.succeed(script.started[2]!.answer, {
          ending: "completed",
          reply: "  ",
          usage: { inputTokens: 9, outputTokens: 0, requests: 1 },
        });
        yield* quiet.awaitIdle;
        const blank = (yield* readRun(empty.threadId, empty.runId)).teamFlowRun?.steps.find(
          (step) => step.key === "build#1",
        );
        assert.equal(blank?.status, "failed");
        assert.equal(blank?.error, "The step ended without an answer.");
        assert.deepEqual(blank?.usage, { inputTokens: 9, outputTokens: 0, requests: 1 });
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect(
    "runs a full step, an approved script, a compact text answer and a from-step session",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const script = makeScript();
          const quiet = makeController();
          const runtime = yield* buildRuntime(script, quiet);
          const { threadId, runId } = yield* send("exec", "execute", "Ship it.");
          yield* runtime.reconcile(threadId, runId);
          const draft = script.started[0]!;
          yield* Deferred.succeed(draft.answer, {
            ending: "completed",
            reply: "Drafted v1 in src/app.ts.",
            usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, requests: 2 },
          });
          yield* quiet.awaitIdle;

          const requestId = teamFlowApprovalRequestId(runId, "lint#1");
          assert.equal((yield* readRun(threadId, runId)).teamFlow?.status, "waiting-approval");
          const intake = yield* intakeFor;
          const respond = (decision: "accept" | "acceptForSession", operatesTerminal: boolean) =>
            intake(
              { type: "runtime-request.respond", requestId, decision },
              threadId,
              runId,
              true,
              operatesTerminal,
            ).pipe(
              Effect.flip,
              Effect.map((error) => String((error as { cause?: unknown }).cause)),
            );
          // A person without command rights, or an approval beyond this one run, runs nothing.
          assert.include(yield* respond("accept", false), "run commands on this machine");
          assert.include(yield* respond("acceptForSession", true), "one run at a time");
          assert.lengthOf(script.ran, 0);
          yield* intake(
            { type: "runtime-request.respond", requestId, decision: "accept" },
            threadId,
            runId,
            true,
            true,
          );
          // The server follows the run's events; here the test moves it on.
          yield* runtime.reconcile(threadId, runId);
          yield* quiet.awaitIdle;
          assert.lengthOf(script.ran, 1);
          const lint = script.ran[0]!;
          assert.deepEqual(lint.request.script, {
            path: "scripts/lint.sh",
            args: ["--fix", "a b"],
          });
          assert.deepEqual(JSON.parse(lint.request.stdin), {
            request: "Ship it.",
            inputs: [{ name: "Draft", result: "Drafted v1 in src/app.ts." }],
          });
          // Pinned once, when the run began and before the draft worked.
          assert.deepEqual(script.pinned, [["scripts/lint.sh"]]);
          assert.equal(lint.request.sha256, "1".repeat(64));
          const launched = (yield* readRun(threadId, runId)).teamFlowRun?.steps.find(
            (step) => step.key === "lint#1",
          );
          assert.equal(launched?.status, "running");
          assert.isUndefined(launched?.threadId);
          assert.isDefined(launched?.turnId, "the launch is recorded before the script runs");
          yield* Deferred.succeed(lint.done, "lint: 0 problems");
          yield* quiet.awaitIdle;

          // The compact step first has the source's work summarized, tool-free.
          const summary = script.asked[0]!;
          assert.include(summary.request.prompt, "Summarize the work");
          assert.include(summary.request.prompt, "Drafted v1 in src/app.ts.");
          assert.notInclude(
            summary.request.prompt,
            SECRET,
            "no agent's instructions are passed on",
          );
          assert.isUndefined(summary.request.outputSchema);
          assert.deepEqual(summary.request.modelSelection, reviewer);
          yield* Deferred.succeed(summary.reply, {
            text: "Draft v1 is in src/app.ts.",
            usage: { inputTokens: 30, outputTokens: 5, requests: 1 },
          });
          yield* quiet.awaitIdle;
          const reply = script.asked[1]!;
          assert.include(reply.request.prompt, "Draft v1 is in src/app.ts.");
          assert.include(reply.request.prompt, "lint: 0 problems");
          assert.include(reply.request.prompt, "You have no tools, files, project or conversation");
          assert.include(reply.request.prompt, "Reply with your full answer as plain text");
          assert.notInclude(reply.request.prompt, "submit");
          assert.isUndefined(reply.request.outputSchema);
          assert.lengthOf(script.started, 1, "a text-only agent starts no thread");
          // This answer reports nothing, so the attempt's total is a lower bound.
          yield* Deferred.succeed(reply.reply, { text: "Ready to go on." });
          yield* quiet.awaitIdle;

          const more = script.started[1]!;
          assert.equal(
            more.input.thread,
            draft.turn.threadId,
            "goes on in the draft's own session",
          );
          assert.include(more.input.prompt, "submit your result");
          yield* answer(more, { result: "Shipped." });
          yield* quiet.awaitIdle;

          const done = yield* readRun(threadId, runId);
          assert.equal(done.status, "completed");
          const usage = (key: string) =>
            done.teamFlowRun?.steps.find((step) => step.key === key)?.usage;
          assert.deepEqual(usage("draft#1"), {
            inputTokens: 100,
            cachedInputTokens: 40,
            outputTokens: 10,
            requests: 2,
          });
          assert.deepEqual(usage("lint#1"), { inputTokens: 0, outputTokens: 0, requests: 0 });
          assert.deepEqual(usage("sum#1"), {
            inputTokens: 30,
            outputTokens: 5,
            requests: 1,
            partial: true,
          });
          assert.deepEqual(
            done.teamFlow?.steps.find((step) => step.key === "sum#1")?.usage,
            usage("sum#1"),
          );
          assert.lengthOf(script.ran, 1);
          assert.lengthOf(script.asked, 2);
        }),
      ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("summarizes for a full agent's compact step, then starts it in a fresh session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("compact", "compact", "Research it.");
        yield* runtime.reconcile(threadId, runId);
        yield* Deferred.succeed(script.started[0]!.answer, {
          ending: "completed",
          reply: "Found the bug in a/b.ts.",
        });
        yield* quiet.awaitIdle;
        assert.lengthOf(script.started, 1, "the turn waits for its summary");
        const summary = script.asked[0]!;
        assert.notInclude(summary.request.prompt, SECRET);
        assert.deepEqual(summary.request.modelSelection, coder);
        yield* Deferred.succeed(summary.reply, {
          text: "The bug is in a/b.ts.",
          usage: { inputTokens: 40, outputTokens: 6, requests: 1 },
        });
        yield* quiet.awaitIdle;
        const write = script.started[1]!;
        assert.isUndefined(write.input.thread, "a fresh session, not the source's");
        assert.include(write.input.prompt, "The bug is in a/b.ts.");
        assert.notInclude(write.input.prompt, "Found the bug in a/b.ts.");
        assert.notInclude(write.input.prompt, "The conversation before it");
        yield* Deferred.succeed(write.answer, {
          ending: "completed",
          reply: "Fixed.",
          usage: { inputTokens: 60, outputTokens: 9, requests: 2 },
        });
        yield* quiet.awaitIdle;
        const done = yield* readRun(threadId, runId);
        assert.equal(done.status, "completed");
        assert.deepEqual(done.teamFlowRun?.steps.find((step) => step.key === "write#1")?.usage, {
          inputTokens: 100,
          outputTokens: 15,
          requests: 3,
        });
        assert.lengthOf(script.asked, 1);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("stops a pending summary before the receiving thread starts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("stop-summary", "compact", "Research it.");
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Found a bug." });
        yield* quiet.awaitIdle;
        const summary = script.asked[0]!;
        const intake = yield* intakeFor;
        yield* intake({ type: "team-flow.control", action: "stop" }, threadId, runId, true);
        yield* runtime.reconcile(threadId, runId);
        yield* quiet.awaitIdle;
        assert.deepEqual(script.abandoned, [summary.request]);
        assert.lengthOf(script.started, 1);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("retries a failed handoff and keeps the summary across a paused restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const intake = yield* intakeFor;
        const { threadId, runId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* buildRuntime(script, quiet);
            const sent = yield* send("retry-summary", "compact", "Research it.");
            const { threadId, runId } = sent;
            yield* runtime.reconcile(threadId, runId);
            yield* answer(script.started[0]!, { result: "Found a bug." });
            yield* quiet.awaitIdle;
            yield* Deferred.fail(
              script.asked[0]!.reply,
              new TeamFlowExecutionError({ reason: "Temporarily unavailable." }),
            );
            yield* quiet.awaitIdle;
            const failed = yield* readRun(threadId, runId);
            assert.equal(failed.teamFlow?.status, "paused");
            assert.equal(stepStatus(failed)["write#1"], "failed");
            yield* intake(
              { type: "team-flow.control", action: "retry", stepKey: "write#1" },
              threadId,
              runId,
              true,
            );
            yield* runtime.reconcile(threadId, runId);
            yield* quiet.awaitIdle;
            yield* intake({ type: "team-flow.control", action: "pause" }, threadId, runId, true);
            yield* Deferred.succeed(script.asked[1]!.reply, {
              text: "Summary for the next turn.",
              usage: { requests: 1 },
            });
            yield* quiet.awaitIdle;
            const paused = yield* readRun(threadId, runId);
            assert.lengthOf(script.started, 1);
            assert.notInclude(JSON.stringify(paused.teamFlow), "Summary for the next turn.");
            const sql = yield* SqlClient.SqlClient;
            const [row] = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
            `.pipe(Effect.orDie);
            const stored = JSON.parse(row!.payload_json).teamFlowRun;
            // An older server finds a paused team with nothing to start; recovery still reads it.
            assert.strictEqual(stored.status, "paused");
            assert.notProperty(stored, "graph");
            assert.deepStrictEqual(stored.steps, []);
            assert.strictEqual(
              row!.payload_json.split("Summary for the next turn.").length,
              2,
              "the summary is stored once",
            );
            return sent;
          }),
        );
        const runtime = yield* buildRuntime(script, quiet);
        yield* runtime.resume;
        yield* intake({ type: "team-flow.control", action: "resume" }, threadId, runId, true);
        yield* runtime.reconcile(threadId, runId);
        yield* quiet.awaitIdle;
        assert.lengthOf(script.asked, 2, "a completed summary is never generated again");
        const write = script.started[1]!;
        assert.include(write.input.prompt, "Summary for the next turn.");
        yield* Deferred.succeed(write.answer, {
          ending: "completed",
          reply: "Fixed.",
          usage: { requests: 1 },
        });
        yield* quiet.awaitIdle;
        const done = yield* readRun(threadId, runId);
        assert.equal(done.status, "completed");
        assert.equal(done.teamFlow?.steps.find((s) => s.key === "write#2")?.usage?.requests, 2);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("refuses a from-step session that went on with other work", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("stale", "stale", "Plan.");
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Plan A." });
        yield* quiet.awaitIdle;
        const more = script.started[1]!;
        assert.equal(more.input.thread, script.started[0]!.turn.threadId);
        yield* answer(more, { result: "Plan B." });
        yield* quiet.awaitIdle;
        const run = yield* readRun(threadId, runId);
        assert.lengthOf(script.started, 2, "the stale session is not reused");
        assert.equal(run.teamFlow?.status, "failed");
        assert.include(run.teamFlowRun?.failure ?? "", "has done other work since");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("says in the thread why a run over its budget paused, and goes on with Resume", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("budget", "budgeted", "Plan.");
        yield* runtime.reconcile(threadId, runId);
        const first = script.started.slice();
        for (const entry of first) yield* answer(entry, { result: "Done." });
        yield* quiet.awaitIdle;
        assert.lengthOf(script.started, first.length, "nothing more started");
        assert.equal((yield* readRun(threadId, runId)).teamFlow?.status, "paused");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
        const notices = turnItems.filter((item) => item.type === "system_notice");
        assert.lengthOf(notices, 1);
        assert.include(notices[0]!.message, "budget of 10");
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect(
    "works in another step's worktree with its own skills, and fails the run once it is gone",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const script = makeScript();
          const quiet = makeController();
          const runtime = yield* buildRuntime(script, quiet);
          const { threadId, runId } = yield* send("shared", "shared", "Plan.");
          yield* runtime.reconcile(threadId, runId);
          const plan = script.started[0]!;
          assert.equal(plan.input.workspace.type, "worktree");
          assert.isTrue(plan.input.prompt.startsWith("$planning\n"));
          script.worktrees.set(plan.turn.threadId, "/worktrees/plan");
          yield* answer(plan, { result: "Planned." });
          yield* quiet.awaitIdle;
          const test = script.started[1]!;
          assert.deepEqual(test.input.workspace, {
            type: "existing_worktree",
            worktreePath: "/worktrees/plan",
          });
          assert.include(test.input.prompt, 'the same worktree as "Plan"');
          assert.isTrue(test.input.prompt.startsWith("$tdd\n"), "in place of the agent's own");

          yield* answer(test, { result: "Tested." });
          yield* quiet.awaitIdle;
          const again = yield* sendAgain(threadId, "again", "Plan again.");
          yield* runtime.reconcile(threadId, again);
          const second = script.started[2];
          assert.isDefined(second, "the next message started over");
          script.gone.add(second!.turn.threadId);
          yield* answer(second!, { result: "Planned." });
          yield* quiet.awaitIdle;
          assert.lengthOf(script.started, 3);
          const failed = yield* readRun(threadId, again);
          assert.include(failed.teamFlowRun?.failure ?? "", "which no longer exists");
        }),
      ).pipe(Effect.provide(layerHarness)),
  );

  it.effect("answers a text-only router in strict form and never takes a call from it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const runtime = yield* buildRuntime(script, quiet);
        const { threadId, runId } = yield* send("judge", "judged", "Judge it.");
        yield* runtime.reconcile(threadId, runId);
        yield* answer(script.started[0]!, { result: "Draft A." });
        yield* quiet.awaitIdle;
        const judge = script.asked[0]!;
        const schema = judge.request.outputSchema as {
          required: string[];
          additionalProperties: boolean;
          properties: Record<string, { type: unknown; enum?: unknown[] }>;
        };
        assert.deepEqual(schema.required, ["result", "route", "returnTo"]);
        assert.isFalse(schema.additionalProperties);
        assert.deepEqual(schema.properties.returnTo?.type, ["string", "null"]);
        assert.deepEqual(schema.properties.returnTo?.enum, ["draft", null]);
        assert.isUndefined(schema.properties.consult);
        assert.include(judge.request.prompt, "Judge strictly.");
        assert.notInclude(judge.request.prompt, SECRET);
        assert.include(judge.request.prompt, "Reply with the JSON object");
        yield* Deferred.succeed(judge.reply, {
          text: JSON.stringify({
            result: "Ship it.",
            route: "ship",
            returnTo: null,
            consult: { to: "draft", question: "Again?" },
          }),
          usage: { inputTokens: 12, outputTokens: 3, requests: 1 },
        });
        yield* quiet.awaitIdle;
        const run = yield* readRun(threadId, runId);
        assert.equal(run.status, "completed");
        assert.lengthOf(script.started, 1);
        assert.lengthOf(script.asked, 1, "a fabricated call schedules no other turn");
        const step = run.teamFlowRun?.steps.find((candidate) => candidate.key === "judge#1");
        assert.equal(step?.branch, "ship");
        assert.isUndefined(step?.threadId);

        // No tool-free answer here: the flow does not start, and never as a full agent instead.
        script.textProblem.value = "Codex is turned off.";
        const off = yield* send("judge-off", "judged", "Judge it.");
        yield* runtime.reconcile(off.threadId, off.runId);
        const refused = yield* readRun(off.threadId, off.runId);
        assert.equal(refused.teamFlow?.status, "failed");
        assert.include(refused.teamFlowRun?.failure ?? "", "is text-only");
        assert.include(refused.teamFlowRun?.failure ?? "", "Codex is turned off.");
        assert.lengthOf(script.started, 1);
      }),
    ).pipe(Effect.provide(layerHarness)),
  );

  it.effect(
    "never runs a refused script, and Stop or a restart ends one without rerunning it",
    () =>
      Effect.gen(function* () {
        const script = makeScript();
        const quiet = makeController();
        const toApproval = Effect.fn("test.toApproval")(function* (
          runtime: TeamFlowRuntime.TeamFlowRuntime["Service"],
          name: string,
        ) {
          const sent = yield* send(name, "execute", "Ship it.");
          yield* runtime.reconcile(sent.threadId, sent.runId);
          yield* Deferred.succeed(script.started.at(-1)!.answer, {
            ending: "completed",
            reply: "Drafted.",
          });
          yield* quiet.awaitIdle;
          return { ...sent, requestId: teamFlowApprovalRequestId(sent.runId, "lint#1") };
        });
        const restarted = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* buildRuntime(script, quiet);
            const intake = yield* intakeFor;
            const refused = yield* toApproval(runtime, "script-no");
            yield* intake(
              {
                type: "runtime-request.respond",
                requestId: refused.requestId,
                decision: "decline",
              },
              refused.threadId,
              refused.runId,
              true,
              false,
            );
            yield* quiet.awaitIdle;
            assert.equal(
              (yield* readRun(refused.threadId, refused.runId)).teamFlow?.status,
              "cancelled",
            );
            assert.lengthOf(script.ran, 0, "a refusal runs nothing");

            const stopped = yield* toApproval(runtime, "script-stop");
            const accept = (sent: typeof stopped) =>
              intake(
                { type: "runtime-request.respond", requestId: sent.requestId, decision: "accept" },
                sent.threadId,
                sent.runId,
                true,
                true,
              ).pipe(Effect.andThen(runtime.reconcile(sent.threadId, sent.runId)));
            yield* accept(stopped);
            yield* quiet.awaitIdle;
            assert.lengthOf(script.ran, 1);
            yield* intake(
              { type: "team-flow.control", action: "stop" },
              stopped.threadId,
              stopped.runId,
              true,
            );
            yield* runtime.reconcile(stopped.threadId, stopped.runId);
            yield* quiet.awaitIdle;
            assert.deepEqual(script.abandoned, [script.ran[0]!.request], "Stop ends the script");
            const ended = yield* readRun(stopped.threadId, stopped.runId);
            assert.equal(ended.status, "interrupted");
            assert.isUndefined(ended.teamFlowRun?.pendingStops);

            // A pre-upgrade approval has no original digest. Recovery must retire that request.
            const legacy = yield* toApproval(runtime, "script-legacy");
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_remove(payload_json, '$.teamFlowRun.executionRun.state.scriptDigests')
              WHERE run_id = ${legacy.runId}
            `.pipe(Effect.orDie);
            yield* runtime.resume;
            yield* quiet.awaitIdle;
            const expired = yield* readRun(legacy.threadId, legacy.runId);
            assert.equal(expired.teamFlow?.status, "failed");
            assert.include(expired.teamFlowRun?.failure ?? "", "Send the message again");
            assert.lengthOf(script.ran, 1, "an old request cannot start a script");

            const crashed = yield* toApproval(runtime, "script-crash");
            yield* accept(crashed);
            yield* quiet.awaitIdle;
            assert.lengthOf(script.ran, 2);
            return crashed;
          }),
        );
        // The process ended while the script ran.
        assert.lengthOf(script.abandoned, 2);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* buildRuntime(script, quiet);
            yield* runtime.resume;
            yield* quiet.awaitIdle;
            const held = (yield* readRun(
              restarted.threadId,
              restarted.runId,
            )).teamFlowRun?.steps.find((step) => step.key === "lint#1");
            assert.equal(held?.status, "failed");
            assert.include(held?.error ?? "", "It was not run again");
            assert.lengthOf(script.ran, 2, "a restart never runs a script again on its own");
            // The pin is read back from storage and never taken again within the run.
            const pinsBefore = script.pinned.length;
            script.files.set("scripts/lint.sh", "2".repeat(64));
            assert.deepEqual(
              (yield* readRun(restarted.threadId, restarted.runId)).teamFlowRun?.scriptDigests,
              [{ path: "scripts/lint.sh", sha256: "1".repeat(64) }],
            );
            const intake = yield* intakeFor;
            yield* intake(
              { type: "team-flow.control", action: "retry", stepKey: "lint#1" },
              restarted.threadId,
              restarted.runId,
              true,
            );
            yield* runtime.reconcile(restarted.threadId, restarted.runId);
            yield* quiet.awaitIdle;
            const again = yield* readRun(restarted.threadId, restarted.runId);
            assert.equal(again.teamFlow?.status, "waiting-approval", "a retry asks a person again");
            assert.lengthOf(script.ran, 2);
            assert.equal(script.pinned.length, pinsBefore);
            yield* intake(
              {
                type: "runtime-request.respond",
                requestId: teamFlowApprovalRequestId(restarted.runId, "lint#2"),
                decision: "accept",
              },
              restarted.threadId,
              restarted.runId,
              true,
              true,
            );
            yield* runtime.reconcile(restarted.threadId, restarted.runId);
            yield* quiet.awaitIdle;
            assert.lengthOf(script.ran, 3);
            assert.equal(
              script.ran[2]!.request.sha256,
              "1".repeat(64),
              "the retry checks the file against the run's own pin",
            );
          }),
        );
      }).pipe(Effect.provide(layerHarness)),
  );
});

describe("applyTeamFlowInput", () => {
  it("fails a run past its restart bound instead of looping", () => {
    let state = applyTeamFlowInput(
      teamFlowAccepted({ flowId: "ship", version: 1, now: "2026-12-15T00:00:00.000Z" }),
      { type: "begin", graph: forkJoin, request: "Ship.", agentThreads: [] },
      "2026-12-15T00:00:01.000Z",
    );
    for (let restart = 0; restart <= TEAM_FLOW_MAX_RESTARTS; restart += 1) {
      assert.isTrue(state.ok);
      if (!state.ok) return;
      state = applyTeamFlowInput(state.state, { type: "recovered" }, "2026-12-15T00:00:02.000Z");
    }
    assert.isTrue(state.ok && state.ended?.status === "failed");
  });

  it("refuses a repeated or stale input", () => {
    const begun = applyTeamFlowInput(
      teamFlowAccepted({ flowId: "ship", version: 1, now: "2026-12-15T00:00:00.000Z" }),
      { type: "begin", graph: forkJoin, request: "Ship.", agentThreads: [] },
      "2026-12-15T00:00:01.000Z",
    );
    assert.isTrue(begun.ok);
    if (!begun.ok) return;
    const launched = {
      type: "launched",
      key: "build#1",
      threadId: ThreadId.make("thread:a"),
      turnId: RunId.make("run:a"),
    } as const;
    const first = applyTeamFlowInput(begun.state, launched, "2026-12-15T00:00:02.000Z");
    assert.isTrue(first.ok);
    if (!first.ok) return;
    assert.isFalse(applyTeamFlowInput(first.state, launched, "2026-12-15T00:00:03.000Z").ok);
    assert.isFalse(
      applyTeamFlowInput(
        first.state,
        {
          type: "finished",
          key: "build#1",
          turnId: RunId.make("run:other"),
          outcome: { ok: true, result: "x" },
        },
        "2026-12-15T00:00:03.000Z",
      ).ok,
    );
  });
});

/** A full agent drafts, a script checks it, a text-only agent summarises, the drafter goes on. */
const executing: TeamFlow = {
  name: "Execute",
  agents: [
    ...agents,
    { id: "writer", name: "Writer", modelSelection: reviewer, execution: "text" },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "draft", name: "Draft", kind: "agent", agentId: "builder" },
    {
      id: "lint",
      name: "Lint",
      kind: "script",
      script: { path: "scripts/lint.sh", args: ["--fix", "a b"] },
      inputs: ["draft"],
    },
    {
      id: "sum",
      name: "Summary",
      kind: "agent",
      agentId: "writer",
      context: "compact",
      sourceStepId: "draft",
    },
    {
      id: "more",
      name: "Go on",
      kind: "agent",
      agentId: "builder",
      context: "from-step",
      sourceStepId: "draft",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "draft", kind: "next" },
    { from: "draft", to: "lint", kind: "next" },
    { from: "lint", to: "sum", kind: "next" },
    { from: "sum", to: "more", kind: "next" },
    { from: "more", to: "out", kind: "next" },
    { from: "more", to: "draft", kind: "return", limit: 1 },
  ],
};
flows.execute = executing;

describe("applyTeamFlowInput with scripts, text-only agents and usage", () => {
  const at = (second: number) => `2026-12-15T00:00:${String(second).padStart(2, "0")}.000Z`;
  let clock = 0;
  type Applied = Extract<ReturnType<typeof applyTeamFlowInput>, { ok: true }>;
  const step = (result: Applied, key: string) =>
    result.state.steps.find((candidate) => candidate.key === key);
  const must = (
    state: Applied["state"],
    input: Parameters<typeof applyTeamFlowInput>[1],
  ): Applied => {
    const next = applyTeamFlowInput(state, input, at((clock += 1)));
    if (!next.ok) throw new Error(`Refused ${input.type}: ${next.reason}`);
    return next;
  };
  const begin = (graph: TeamFlow) =>
    must(teamFlowAccepted({ flowId: "exec", version: 1, now: at(0) }), {
      type: "begin",
      graph,
      request: "Ship it.",
      agentThreads: [],
    });
  const thread = (id: string) => ThreadId.make(`thread:${id}`);
  const turn = (id: string) => RunId.make(`turn:${id}`);
  /** Runs the draft in a full thread, to the script's approval. */
  const toScript = () => {
    let run = begin(executing);
    run = must(run.state, {
      type: "launched",
      key: "draft#1",
      threadId: thread("d1"),
      turnId: turn("d1"),
    });
    return must(run.state, {
      type: "finished",
      key: "draft#1",
      turnId: turn("d1"),
      outcome: { ok: true, result: "Drafted.", usage: { inputTokens: 10, outputTokens: 2 } },
    });
  };

  it("asks a person before each script attempt with the exact path and arguments", () => {
    const run = toScript();
    assert.strictEqual(step(run, "lint#1")?.status, "waiting-approval");
    assert.deepStrictEqual(run.opened, [
      {
        key: "lint#1",
        nodeName: "Lint",
        question: teamFlowScriptApprovalQuestion({
          path: "scripts/lint.sh",
          args: ["--fix", "a b"],
        }),
        script: { path: "scripts/lint.sh", args: ["--fix", "a b"] },
      },
    ]);
    assert.include(run.opened[0]!.question, `Executable: "scripts/lint.sh"`);
    assert.include(run.opened[0]!.question, `["--fix","a b"]`);
    assert.include(run.opened[0]!.question, "executes code from this project");
    // Nothing starts it before the decision, and it cannot be marked started.
    assert.deepStrictEqual(teamFlowStepsToLaunch(run.state), []);
    assert.isFalse(
      applyTeamFlowInput(run.state, { type: "launched", key: "lint#1", turnId: turn("l") }, at(50))
        .ok,
    );
    const progress = teamFlowProgress(run.state, "run:1").steps.find((s) => s.key === "lint#1");
    assert.strictEqual(progress?.runtimeRequestId, teamFlowApprovalRequestId("run:1", "lint#1"));
    assert.strictEqual(teamFlowProgress(run.state, "run:1").status, "waiting-approval");
  });

  it("asks about the file digest the run pinned, and runs nothing it did not pin", () => {
    const toPinnedScript = (scriptDigests: ReadonlyArray<{ path: string; sha256: string }>) => {
      let run = must(teamFlowAccepted({ flowId: "exec", version: 1, now: at(0) }), {
        type: "begin",
        graph: executing,
        request: "Ship it.",
        agentThreads: [],
        scriptDigests,
      });
      run = must(run.state, {
        type: "launched",
        key: "draft#1",
        threadId: thread("d1"),
        turnId: turn("d1"),
      });
      return applyTeamFlowInput(
        run.state,
        {
          type: "finished",
          key: "draft#1",
          turnId: turn("d1"),
          outcome: { ok: true, result: "Drafted." },
        },
        at(20),
      );
    };
    const sha256 = "ab".repeat(32);
    const pinned = toPinnedScript([{ path: "scripts/lint.sh", sha256 }]);
    assert.isTrue(pinned.ok);
    if (!pinned.ok) return;
    const script = { path: "scripts/lint.sh", args: ["--fix", "a b"] };
    assert.deepStrictEqual(pinned.opened, [
      {
        key: "lint#1",
        nodeName: "Lint",
        question: teamFlowScriptApprovalQuestion(script, sha256),
        script,
        sha256,
      },
    ]);
    assert.include(pinned.opened[0]!.question, `\nSHA-256: ${sha256}\n`);
    // A file that was not there when the run began never reaches a person to approve.
    const unpinned = toPinnedScript([]);
    assert.isTrue(unpinned.ok);
    if (!unpinned.ok) return;
    assert.deepStrictEqual(unpinned.opened, []);
    assert.strictEqual(unpinned.state.status, "failed");
    assert.include(
      unpinned.state.failure ?? "",
      'could not verify "scripts/lint.sh" when this run began',
    );
  });

  it("hands a script only the earlier results it checks, and none when it checks none", () => {
    const run = toScript();
    const lint = step(run, "lint#1")!;
    assert.deepStrictEqual(teamFlowStepInputs(run.state, lint), {
      ok: true,
      inputs: [{ name: "Draft", result: "Drafted." }],
    });
    const unchecked = {
      ...run.state,
      graph: {
        ...executing,
        nodes: executing.nodes.map(({ inputs, ...node }) =>
          node.id === "lint" || inputs === undefined ? node : { ...node, inputs },
        ),
      },
    };
    assert.deepStrictEqual(teamFlowStepInputs(unchecked, lint), { ok: true, inputs: [] });
  });

  it("writes a result in full when its connection depends on another step", () => {
    const run = toScript();
    const state = {
      ...run.state,
      graph: {
        ...reworked,
        edges: [
          { from: "plan", to: "review", kind: "next" as const },
          {
            from: "build",
            to: "review",
            kind: "next" as const,
            match: { step: "start", field: "verdict", equals: "go" },
          },
        ],
      },
      steps: ["start", "plan", "build"].map((nodeId) => ({
        ...step(run, "draft#1")!,
        key: `${nodeId}#1`,
        nodeId,
        current: true,
        result: nodeId,
        fields: { verdict: "go" },
      })),
    };
    const review = { scope: [], nodeId: "review" };
    const inputs = teamFlowStepInputs(state, review);
    assert.deepStrictEqual(inputs.ok && inputs.inputs.map((input) => input.name), [
      "Plan",
      "Build",
    ]);
    assert.deepStrictEqual(teamFlowStepInputKeys(state, review), ["plan#1", undefined]);
    for (const graph of Object.values(flows)) {
      const completed = {
        ...run.state,
        graph,
        steps: graph.nodes.map((node) => ({
          ...step(run, "draft#1")!,
          key: `${node.id}#1`,
          nodeId: node.id,
          current: true,
        })),
      };
      for (const candidate of completed.steps) {
        const found = teamFlowStepInputs(completed, candidate);
        assert.lengthOf(
          teamFlowStepInputKeys(completed, candidate),
          found.ok ? found.inputs.length : 0,
        );
      }
    }
  });

  it("cancels the run when the person refuses the script", () => {
    const refused = must(toScript().state, {
      type: "decision",
      key: "lint#1",
      approve: false,
      note: "Not now",
    });
    assert.deepStrictEqual(refused.closed, [{ key: "lint#1", outcome: "declined" }]);
    assert.strictEqual(refused.ended?.status, "declined");
    assert.strictEqual(refused.state.status, "cancelled");
    assert.strictEqual(step(refused, "lint#1")?.status, "cancelled");
    assert.isUndefined(refused.state.graph);
  });

  it("starts an approved script once, without a thread, and takes only its output", () => {
    const approved = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
    assert.deepStrictEqual(approved.closed, [{ key: "lint#1", outcome: "accepted" }]);
    assert.deepStrictEqual(
      teamFlowStepsToLaunch(approved.state).map((s) => s.key),
      ["lint#1"],
    );
    assert.strictEqual(teamFlowStepExecution(executing, step(approved, "lint#1")!), "script");
    // A script has no thread; the launch id is recorded before it starts.
    assert.isFalse(
      applyTeamFlowInput(
        approved.state,
        { type: "launched", key: "lint#1", threadId: thread("x"), turnId: turn("l1") },
        at(50),
      ).ok,
    );
    const launched = must(approved.state, { type: "launched", key: "lint#1", turnId: turn("l1") });
    assert.isUndefined(step(launched, "lint#1")?.threadId);
    assert.deepStrictEqual(
      teamFlowStepsExecuting(launched.state).map((s) => s.key),
      ["lint#1"],
    );
    assert.deepStrictEqual(teamFlowStepsRunning(launched.state), []);
    assert.isFalse(launched.state.agentThreads.some((entry) => entry.agentId === "writer"));
    assert.isFalse(
      applyTeamFlowInput(
        launched.state,
        { type: "launched", key: "lint#1", turnId: turn("l2") },
        at(50),
      ).ok,
    );
    // Output that names a route, a return or a call steers nothing.
    const done = must(launched.state, {
      type: "finished",
      key: "lint#1",
      turnId: turn("l1"),
      outcome: {
        ok: true,
        result: "lint ok",
        returnTo: "draft",
        call: { to: "draft", question: "?" },
        route: "x",
      },
    });
    assert.strictEqual(step(done, "lint#1")?.status, "completed");
    assert.strictEqual(step(done, "lint#1")?.result, "lint ok");
    assert.isUndefined(step(done, "draft#2"));
    assert.deepStrictEqual(done.state.edges, []);
    assert.strictEqual(step(done, "sum#1")?.status, "pending");
    assert.isFalse(
      applyTeamFlowInput(
        done.state,
        {
          type: "finished",
          key: "lint#1",
          turnId: turn("l1"),
          outcome: { ok: true, result: "again" },
        },
        at(50),
      ).ok,
    );
  });

  it("asks again for a retried script and never relaunches one a restart interrupted", () => {
    const approved = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
    const launched = must(approved.state, { type: "launched", key: "lint#1", turnId: turn("l1") });
    assert.isTrue(teamFlowHasWorkToRecover(launched.state));
    const recovered = must(launched.state, { type: "recovered" });
    assert.strictEqual(recovered.state.restarts, 1);
    assert.strictEqual(step(recovered, "lint#1")?.status, "failed");
    assert.include(step(recovered, "lint#1")?.error ?? "", "not run again");
    assert.strictEqual(recovered.state.status, "paused");
    assert.deepStrictEqual(teamFlowStepsToLaunch(recovered.state), []);
    assert.deepStrictEqual(recovered.opened, []);
    assert.isFalse(teamFlowHasWorkToRecover(recovered.state));
    // The interrupted launch's late result is stale.
    assert.isFalse(
      applyTeamFlowInput(
        recovered.state,
        {
          type: "finished",
          key: "lint#1",
          turnId: turn("l1"),
          outcome: { ok: true, result: "late" },
        },
        at(50),
      ).ok,
    );
    // A retry is a new attempt that waits for a new decision; resume asks again too.
    const retried = must(recovered.state, { type: "control", action: "retry", key: "lint#1" });
    assert.strictEqual(step(retried, "lint#2")?.status, "waiting-approval");
    assert.deepStrictEqual(
      retried.opened.map((opened) => opened.key),
      ["lint#2"],
    );
    assert.deepStrictEqual(teamFlowStepsToLaunch(retried.state), []);
    const resumed = must(recovered.state, { type: "control", action: "resume" });
    assert.strictEqual(step(resumed, "lint#2")?.status, "waiting-approval");
    assert.deepStrictEqual(teamFlowStepsToLaunch(resumed.state), []);
  });

  it("asks once per run and subflow call for a script approved for the run", () => {
    const script = { path: "scripts/lint.sh", approval: "run" as const };
    const checks: TeamFlow = {
      name: "Checks",
      agents,
      entry: "start",
      nodes: [
        { id: "start", name: "Start", kind: "start" },
        { id: "build", name: "Build", kind: "agent", agentId: "builder" },
        { id: "lint", name: "Lint", kind: "script", script, inputs: ["build"] },
        { id: "review", name: "Review", kind: "agent", agentId: "reviewer" },
        { id: "out", name: "Answer", kind: "output" },
      ],
      edges: [
        { from: "start", to: "build", kind: "next" },
        { from: "build", to: "lint", kind: "next" },
        { from: "lint", to: "review", kind: "next" },
        { from: "review", to: "out", kind: "next" },
        { from: "review", to: "build", kind: "return", limit: 2 },
      ],
    };
    const run = play(checks);
    run.finish("build#1");
    assert.include(run.last.opened[0]?.question ?? "", "covers every later run of this step");
    assert.include(run.last.opened[0]?.question ?? "", 'can differ in each run: ["Build"]');
    run.apply({ type: "decision", key: "lint#1", approve: true });
    run.finish("lint#1");
    run.finish("review#1", { returnTo: "build" });
    run.finish("build#2");
    assert.deepStrictEqual(run.last.opened, []);
    assert.strictEqual(run.step("lint#2")?.status, "pending");
    const shown = teamFlowProgress(run.state, "run:1").steps;
    assert.isDefined(shown.find((entry) => entry.key === "lint#1")?.runtimeRequestId);
    assert.isUndefined(shown.find((entry) => entry.key === "lint#2")?.runtimeRequestId);
    // A failed attempt retries on the same approval.
    run.start("lint#2");
    run.apply({
      type: "finished",
      key: "lint#2",
      turnId: run.step("lint#2")!.turnId!,
      outcome: { ok: false, error: "Exit 1." },
    });
    run.apply({ type: "control", action: "retry", key: "lint#2" });
    assert.strictEqual(run.step("lint#3")?.status, "pending");

    const inside = play({
      ...checks,
      entry: "s",
      nodes: [
        { id: "s", name: "Start", kind: "start" },
        { id: "part", name: "Part", kind: "subflow", subflowId: "checks" },
        { id: "gate", name: "Gate", kind: "agent", agentId: "reviewer" },
        { id: "o", name: "Answer", kind: "output" },
      ],
      edges: [
        { from: "s", to: "part", kind: "next" },
        { from: "part", to: "gate", kind: "next" },
        { from: "gate", to: "o", kind: "next" },
        { from: "gate", to: "part", kind: "return", limit: 1 },
      ],
      subflows: [{ ...checks, id: "checks" }],
    });
    inside.finish("part#1/build#1");
    inside.apply({ type: "decision", key: "part#1/lint#1", approve: true });
    inside.finish("part#1/lint#1");
    inside.finish("part#1/review#1");
    inside.finish("gate#1", { returnTo: "part" });
    inside.finish("part#2/build#1");
    assert.strictEqual(inside.step("part#2/lint#1")?.status, "waiting-approval");
  });

  it("holds a script a restart interrupted while the run was paused", () => {
    const approved = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
    const launched = must(approved.state, { type: "launched", key: "lint#1", turnId: turn("l1") });
    const paused = must(launched.state, { type: "control", action: "pause" });
    assert.isTrue(teamFlowHasWorkToRecover(paused.state));
    const recovered = must(paused.state, { type: "recovered" });
    assert.strictEqual(step(recovered, "lint#1")?.status, "failed");
    assert.strictEqual(recovered.state.status, "paused");
  });

  it("stops threadless work by its launch id once, and the acknowledgement ends the stop", () => {
    const approved = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
    const launched = must(approved.state, { type: "launched", key: "lint#1", turnId: turn("l1") });
    const settled = must(launched.state, { type: "settle" });
    assert.deepStrictEqual(settled.state.pendingStops, ["lint#1"]);
    assert.strictEqual(settled.state.steps.find((s) => s.key === "lint#1")?.turnId, turn("l1"));
    const stopped = must(settled.state, { type: "stopped", keys: ["lint#1"] });
    assert.isUndefined(stopped.state.pendingStops);
    assert.isFalse(
      applyTeamFlowInput(stopped.state, { type: "stopped", keys: ["lint#1"] }, at(50)).ok,
    );
  });

  describe("as a run's payload stores it", () => {
    const write = (state: Applied["state"]) =>
      JSON.parse(JSON.stringify(encodeStored({ teamFlowRun: state }))).teamFlowRun;
    const read = (raw: unknown) => decodeStored({ teamFlowRun: raw });
    const textFirst: TeamFlow = {
      ...executing,
      nodes: [
        { id: "start", name: "Start", kind: "start" },
        { id: "sum", name: "Summary", kind: "agent", agentId: "writer" },
        { id: "out", name: "Answer", kind: "output" },
      ],
      edges: [
        { from: "start", to: "sum", kind: "next" },
        { from: "sum", to: "out", kind: "next" },
      ],
    };

    it("gives an older server a paused run it cannot launch, resume or loop on", () => {
      const pending = begin(textFirst);
      assert.deepStrictEqual(
        teamFlowStepsToLaunch(pending.state).map((s) => s.key),
        ["sum#1"],
      );
      const approved = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
      const scripted = must(approved.state, {
        type: "launched",
        key: "lint#1",
        turnId: turn("l1"),
      });
      for (const state of [pending.state, approved.state, scripted.state]) {
        const raw = write(state);
        assert.deepStrictEqual(read(raw).teamFlowRun, state, "a current server reads it all");
        const old = readOld(raw);
        assert.strictEqual(old.status, "paused");
        assert.isUndefined(old.graph);
        assert.isUndefined(old.request);
        assert.isUndefined(old.pendingStops);
        assert.deepStrictEqual([old.steps, old.edges, old.agentThreads], [[], [], []]);
        assert.isEmpty(teamFlowStepsToLaunch(old));
        assert.isFalse(teamFlowHasWorkToRecover(old));
        for (const input of [
          { type: "control", action: "resume" },
          { type: "recovered" },
          { type: "stopped", keys: ["lint#1"] },
        ] as const)
          assert.isFalse(applyTeamFlowInput(old, input, at(90)).ok, input.type);
        // The real state is kept once, next to an inert copy of the small fields.
        const { executionRun, ...inert } = raw;
        assert.notInclude(JSON.stringify(inert), state.request!);
        assert.deepStrictEqual(executionRun, {
          format: TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
          state: encodePlain(state),
        });
      }
    });

    it("keeps an ended script run ended, and paused only while its stops are pending", () => {
      const refused = must(toScript().state, {
        type: "decision",
        key: "lint#1",
        approve: false,
      });
      const approved = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
      const launched = must(approved.state, { type: "launched", key: "lint#1", turnId: turn("l") });
      const stopping = must(launched.state, { type: "settle" });
      const stopped = must(stopping.state, { type: "stopped", keys: ["lint#1"] });
      for (const [state, status] of [
        [refused.state, "cancelled"],
        [stopping.state, "paused"],
        [stopped.state, "cancelled"],
      ] as const) {
        assert.isUndefined(state.graph);
        const raw = write(state);
        assert.deepStrictEqual(read(raw).teamFlowRun, state);
        assert.strictEqual(raw.status, status);
        assert.deepStrictEqual(raw.steps, []);
        assert.notProperty(raw, "pendingStops");
      }
      assert.deepStrictEqual(read(write(stopping.state)).teamFlowRun?.pendingStops, ["lint#1"]);
    });

    it("stores a run of the first format exactly as before, and reads a newer one as paused", () => {
      for (const state of [
        begin(flows.ship!).state,
        must(begin(executing).state, { type: "settle" }).state,
      ]) {
        assert.deepStrictEqual(write(state), encodePlain(state));
      }
      const raw = write(begin(textFirst).state);
      const newer = { ...raw, executionRun: { ...raw.executionRun, format: 99 } };
      assert.strictEqual(read(newer).teamFlowRun?.status, "paused");
      assert.isUndefined(read(newer).teamFlowRun?.graph);
    });
  });

  it("runs a text-only agent without a thread and full agents only with one", () => {
    let run = must(toScript().state, { type: "decision", key: "lint#1", approve: true });
    run = must(run.state, { type: "launched", key: "lint#1", turnId: turn("l1") });
    run = must(run.state, {
      type: "finished",
      key: "lint#1",
      turnId: turn("l1"),
      outcome: { ok: true, result: "lint ok" },
    });
    const sum = step(run, "sum#1")!;
    assert.strictEqual(teamFlowStepExecution(executing, sum), "text");
    // The compact source is the current draft attempt, whatever agent the step runs.
    const source = teamFlowSourceStep(run.state, sum);
    assert.isTrue(source.ok && source.source?.key === "draft#1");
    assert.isFalse(
      applyTeamFlowInput(
        run.state,
        { type: "launched", key: "sum#1", threadId: thread("s"), turnId: turn("s1") },
        at(50),
      ).ok,
    );
    run = must(run.state, { type: "launched", key: "sum#1", turnId: turn("s1") });
    assert.deepStrictEqual(run.state.agentThreads, [
      { agentId: "builder", threadId: thread("d1") },
    ]);
    run = must(run.state, {
      type: "finished",
      key: "sum#1",
      turnId: turn("s1"),
      outcome: { ok: true, result: "Summary.", usage: { inputTokens: 5, requests: 1 } },
    });
    // A full agent's step needs its thread.
    assert.isFalse(
      applyTeamFlowInput(run.state, { type: "launched", key: "more#1", turnId: turn("m1") }, at(50))
        .ok,
    );
    const more = step(run, "more#1")!;
    const continued = teamFlowSourceStep(run.state, more);
    assert.isTrue(continued.ok && continued.source?.threadId === thread("d1"));
    assert.deepStrictEqual(
      teamFlowProgress(run.state, "run:1").steps.find((s) => s.key === "sum#1")?.usage,
      {
        inputTokens: 5,
        requests: 1,
      },
    );

    // After a send-back, from-step follows the current draft attempt, never the replaced one.
    run = must(run.state, {
      type: "launched",
      key: "more#1",
      threadId: thread("d1"),
      turnId: turn("m1"),
    });
    run = must(run.state, {
      type: "finished",
      key: "more#1",
      turnId: turn("m1"),
      outcome: { ok: true, result: "Redo the draft.", returnTo: "draft" },
    });
    run = must(run.state, {
      type: "launched",
      key: "draft#2",
      threadId: thread("d2"),
      turnId: turn("d2"),
    });
    run = must(run.state, {
      type: "finished",
      key: "draft#2",
      turnId: turn("d2"),
      outcome: { ok: true, result: "Drafted again." },
    });
    assert.strictEqual(step(run, "lint#2")?.status, "waiting-approval");
    assert.strictEqual(step(run, "draft#1")?.current, false);
    const stale = { ...more, key: "more#2", attempt: 2 };
    const again = teamFlowSourceStep(run.state, stale);
    assert.isTrue(
      again.ok && again.source?.key === "draft#2" && again.source.threadId === thread("d2"),
    );
  });

  it("refuses a pinned graph whose source a route can skip before any step starts", () => {
    const routed: TeamFlow = {
      name: "Routed",
      agents,
      entry: "start",
      nodes: [
        { id: "start", name: "Start", kind: "start" },
        { id: "r", name: "Route", kind: "router", agentId: "builder" },
        { id: "a", name: "A", kind: "agent", agentId: "builder" },
        { id: "b", name: "B", kind: "agent", agentId: "builder" },
        {
          id: "j",
          name: "Join",
          kind: "agent",
          agentId: "builder",
          context: "compact",
          sourceStepId: "a",
        },
        { id: "out", name: "Answer", kind: "output" },
      ],
      edges: [
        { from: "start", to: "r", kind: "next" },
        { from: "r", to: "a", kind: "next", when: "A" },
        { from: "r", to: "b", kind: "next", when: "B" },
        { from: "a", to: "j", kind: "next" },
        { from: "b", to: "j", kind: "next" },
        { from: "j", to: "out", kind: "next" },
      ],
    };
    const invalid = begin(routed);
    assert.strictEqual(invalid.ended?.status, "failed");
    assert.include(invalid.state.failure ?? "", "router can skip");
  });

  it("adds every turn's usage to its attempt, failures and consultations included, immutably", () => {
    let run = begin(consulting);
    run = must(run.state, {
      type: "launched",
      key: "build#1",
      threadId: thread("b"),
      turnId: turn("b1"),
    });
    run = must(run.state, {
      type: "finished",
      key: "build#1",
      turnId: turn("b1"),
      outcome: {
        ok: true,
        result: "",
        call: { to: "ask", question: "Is it right?" },
        usage: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10, requests: 2 },
      },
    });
    const asked = run;
    run = must(run.state, {
      type: "launched",
      key: "ask#1",
      threadId: thread("a"),
      turnId: turn("a1"),
    });
    run = must(run.state, {
      type: "finished",
      key: "ask#1",
      turnId: turn("a1"),
      outcome: {
        ok: true,
        result: "Yes.",
        usage: { inputTokens: 7, outputTokens: 0, requests: 1 },
      },
    });
    run = must(run.state, {
      type: "launched",
      key: "build#1",
      threadId: thread("b"),
      turnId: turn("b2"),
    });
    run = must(run.state, {
      type: "finished",
      key: "build#1",
      turnId: turn("b2"),
      outcome: {
        ok: false,
        error: "The step's turn failed.",
        usage: { inputTokens: 50, cachedInputTokens: 50, outputTokens: 1, requests: 1 },
      },
    });
    assert.deepStrictEqual(step(run, "build#1")?.usage, {
      inputTokens: 150,
      cachedInputTokens: 110,
      outputTokens: 11,
      requests: 3,
    });
    assert.deepStrictEqual(step(run, "ask#1")?.usage, {
      inputTokens: 7,
      outputTokens: 0,
      requests: 1,
    });
    assert.strictEqual(step(run, "build#1")?.status, "failed");
    // Earlier states keep what they had.
    assert.deepStrictEqual(step(asked, "build#1")?.usage, {
      inputTokens: 100,
      cachedInputTokens: 60,
      outputTokens: 10,
      requests: 2,
    });
    // A retry is a new attempt with its own usage; the failed one keeps its own.
    const retried = must(run.state, { type: "control", action: "retry", key: "build#1" });
    assert.isUndefined(step(retried, "build#2")?.usage);
    assert.strictEqual(step(retried, "build#1")?.usage?.inputTokens, 150);
    // A turn that reports nothing leaves the total a lower bound, never a made-up zero.
    const unknown = must(asked.state, {
      type: "launched",
      key: "ask#1",
      threadId: thread("a"),
      turnId: turn("a1"),
    });
    const noUsage = must(unknown.state, {
      type: "finished",
      key: "ask#1",
      turnId: turn("a1"),
      outcome: { ok: true, result: "Yes." },
    });
    assert.isUndefined(step(noUsage, "ask#1")?.usage);
  });

  it("marks a total partial when an earlier turn of the attempt reported nothing", () => {
    // The consulting step's first turn reports nothing; its resumed turn reports counts.
    let run = begin(consulting);
    run = must(run.state, {
      type: "launched",
      key: "build#1",
      threadId: thread("b"),
      turnId: turn("b1"),
    });
    run = must(run.state, {
      type: "finished",
      key: "build#1",
      turnId: turn("b1"),
      outcome: { ok: true, result: "", call: { to: "ask", question: "Right?" } },
    });
    assert.isUndefined(step(run, "build#1")?.usage);
    run = must(run.state, {
      type: "launched",
      key: "ask#1",
      threadId: thread("a"),
      turnId: turn("a1"),
    });
    run = must(run.state, {
      type: "finished",
      key: "ask#1",
      turnId: turn("a1"),
      outcome: { ok: true, result: "Yes." },
    });
    run = must(run.state, {
      type: "launched",
      key: "build#1",
      threadId: thread("b"),
      turnId: turn("b2"),
    });
    run = must(run.state, {
      type: "finished",
      key: "build#1",
      turnId: turn("b2"),
      outcome: {
        ok: true,
        result: "Done.",
        usage: { inputTokens: 40, outputTokens: 4, requests: 1 },
      },
    });
    assert.deepStrictEqual(step(run, "build#1")?.usage, {
      inputTokens: 40,
      outputTokens: 4,
      requests: 1,
      partial: true,
    });
    assert.deepStrictEqual(
      teamFlowProgress(run.state, "run:1").steps.find((s) => s.key === "build#1")?.usage,
      { inputTokens: 40, outputTokens: 4, requests: 1, partial: true },
    );
  });

  it("adds a launch's own usage, and fails a text-only step's call instead of asking", () => {
    let run = begin(executing);
    run = must(run.state, {
      type: "launched",
      key: "draft#1",
      threadId: thread("d1"),
      turnId: turn("d1"),
      usage: { inputTokens: 30, outputTokens: 5, requests: 1 },
    });
    run = must(run.state, {
      type: "finished",
      key: "draft#1",
      turnId: turn("d1"),
      outcome: { ok: true, result: "Drafted.", usage: { inputTokens: 10, outputTokens: 2 } },
    });
    assert.deepStrictEqual(step(run, "draft#1")?.usage, {
      inputTokens: 40,
      outputTokens: 7,
      requests: 1,
      partial: true,
    });
    run = must(run.state, { type: "decision", key: "lint#1", approve: true });
    run = must(run.state, { type: "launched", key: "lint#1", turnId: turn("l1") });
    run = must(run.state, {
      type: "finished",
      key: "lint#1",
      turnId: turn("l1"),
      outcome: { ok: true, result: "lint ok" },
    });
    run = must(run.state, { type: "launched", key: "sum#1", turnId: turn("s1") });
    const called = must(run.state, {
      type: "finished",
      key: "sum#1",
      turnId: turn("s1"),
      outcome: { ok: true, result: "", call: { to: "more", question: "Go?" } },
    });
    assert.strictEqual(step(called, "sum#1")?.status, "failed");
    assert.include(step(called, "sum#1")?.error ?? "", "cannot ask another agent");
    assert.deepStrictEqual(teamFlowStepsToLaunch(called.state), []);
    assert.isFalse(called.state.steps.some((s) => s.callerKey === "sum#1"));
  });
});

/** Plays one graph through the reducer: `finish` starts a step that waits and ends its turn. */
const play = (graph: TeamFlow, request = "Ship it.") => {
  type Applied = Extract<ReturnType<typeof applyTeamFlowInput>, { ok: true }>;
  type Outcome = Extract<
    Parameters<typeof applyTeamFlowInput>[1],
    { readonly type: "finished" }
  >["outcome"];
  const now = "2026-12-15T00:00:00.000Z";
  let last: Applied | undefined;
  let turns = 0;
  const apply = (input: Parameters<typeof applyTeamFlowInput>[1]) => {
    const next = applyTeamFlowInput(
      last?.state ?? teamFlowAccepted({ flowId: "play", version: 1, now }),
      input,
      now,
    );
    if (!next.ok) throw new Error(`Refused ${input.type}: ${next.reason}`);
    last = next;
    return next;
  };
  apply({ type: "begin", graph, request, agentThreads: [] });
  const step = (key: string) => last!.state.steps.find((candidate) => candidate.key === key);
  const start = (key: string) => {
    turns += 1;
    const threaded = teamFlowStepExecution(graph, step(key)!) === "thread";
    return apply({
      type: "launched",
      key,
      ...(threaded ? { threadId: step(key)?.threadId ?? ThreadId.make(`thread:${key}`) } : {}),
      turnId: RunId.make(`turn:${turns}`),
    });
  };
  return {
    apply,
    step,
    start,
    get last() {
      return last!;
    },
    get state() {
      return last!.state;
    },
    /** The steps that wait to start or still run. */
    get busy() {
      return last!.state.steps
        .filter(
          (candidate) =>
            candidate.current && (candidate.status === "pending" || candidate.status === "running"),
        )
        .map((candidate) => candidate.key);
    },
    used: (from: string, to: string) =>
      last!.state.edges.find((edge) => edge.from === from && edge.to === to)?.used ?? 0,
    finish: (key: string, outcome: Partial<Extract<Outcome, { ok: true }>> = {}) => {
      if (step(key)?.status === "pending") start(key);
      return apply({
        type: "finished",
        key,
        turnId: step(key)!.turnId!,
        outcome: { ok: true, result: `${key} done`, ...outcome },
      });
    },
  };
};

describe("applyTeamFlowInput texts between steps", () => {
  it("shows where a long text was cut and shares the room of a join evenly", () => {
    const long = (name: string) => `${name}-HEAD ${"x".repeat(60_000)} ${name}-TAIL`;
    const run = play({
      ...forkJoin,
      nodes: forkJoin.nodes.map((node) =>
        node.id === "review" ? { id: "review", name: "Gate", kind: "approval" as const } : node,
      ),
    });
    run.finish("build#1", { result: long("BUILD") });
    const kept = run.step("build#1")!.result!;
    assert.isAtMost(kept.length, 32_000);
    assert.match(
      kept,
      /^BUILD-HEAD .*\[… \d+ characters were cut here: .*32000 …\].* BUILD-TAIL$/s,
    );
    run.finish("test#1", { result: long("TEST") });
    const { ended } = run.apply({
      type: "decision",
      key: "review#1",
      approve: true,
      note: "Go.",
    });
    const work = ended?.status === "completed" ? ended.output : "";
    assert.isAtMost(work.length, 32_000);
    for (const part of ["BUILD-HEAD", "BUILD-TAIL", "TEST-HEAD", "TEST-TAIL", "Approved: Go."])
      assert.include(work, part);
  });
});

/** Two reviewers check one build at the same time; each may send it back. */
const reviewed: TeamFlow = {
  name: "Reviewed",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder" },
    { id: "left", name: "Left", kind: "agent", agentId: "reviewer" },
    { id: "right", name: "Right", kind: "agent", agentId: "tester" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "left", kind: "next" },
    { from: "build", to: "right", kind: "next" },
    { from: "left", to: "out", kind: "next" },
    { from: "right", to: "out", kind: "next" },
    { from: "left", to: "build", kind: "return", limit: 2 },
    { from: "right", to: "build", kind: "return", limit: 2 },
  ],
};

describe("applyTeamFlowInput sending work back beside other work", () => {
  it.each([
    { name: "two returners", back: ["left", "right"] },
    { name: "one returner and a clean sibling", back: ["left"] },
  ])("waits for every parallel step, whatever order they finish in: $name", ({ back }) => {
    const orders = [
      ["left", "right"],
      ["right", "left"],
    ].map((order) => {
      const run = play(reviewed);
      run.finish("build#1");
      for (const id of order) run.start(`${id}#1`);
      for (const [index, id] of order.entries()) {
        run.finish(`${id}#1`, {
          result: `${id} findings`,
          ...(back.includes(id) ? { returnTo: "build" } : {}),
        });
        if (index === 0) {
          assert.deepStrictEqual(run.busy, [`${order[1]}#1`], "the other goes on undisturbed");
          assert.isUndefined(run.state.pendingStops);
        }
      }
      assert.deepStrictEqual(run.busy, ["build#2"]);
      return {
        feedback: run.step("build#2")!.feedback,
        edges: [run.used("left", "build"), run.used("right", "build")],
        launches: run.state.launches,
      };
    });
    assert.deepStrictEqual(orders[0], orders[1]);
    assert.deepStrictEqual(orders[0], {
      feedback:
        back.length === 1
          ? "Left sent the work back:\n\nleft findings"
          : "2 steps sent the work back:\n\n## Left\n\nleft findings\n\n## Right\n\nright findings",
      edges: back.length === 1 ? [1, 0] : [1, 1],
      launches: 4,
    });
  });

  it("waits for a failed sibling until a person moves it on", () => {
    const run = play(reviewed);
    run.finish("build#1");
    run.start("right#1");
    run.finish("left#1", { result: "fix A", returnTo: "build" });
    run.apply({
      type: "finished",
      key: "right#1",
      turnId: run.step("right#1")!.turnId!,
      outcome: { ok: false, error: "Died." },
    });
    assert.strictEqual(run.state.status, "paused");
    assert.deepStrictEqual(run.busy, []);
    run.apply({ type: "control", action: "retry", key: "right#1" });
    assert.deepStrictEqual(run.busy, ["right#2"]);
    run.finish("right#2", { result: "fix B", returnTo: "build" });
    assert.include(run.step("build#2")!.feedback!, "fix A");
    assert.include(run.step("build#2")!.feedback!, "fix B");
  });

  it("drops a late result of a replaced attempt", () => {
    const run = play(reviewed);
    run.finish("build#1");
    run.start("right#1");
    const turnId = run.step("right#1")!.turnId!;
    run.finish("right#1", { returnTo: "build" });
    run.finish("left#1");
    const late = applyTeamFlowInput(
      run.state,
      { type: "finished", key: "right#1", turnId, outcome: { ok: true, result: "late" } },
      "2026-12-15T00:00:09.000Z",
    );
    assert.isFalse(late.ok);
  });

  it("reworks the earliest target once and names where each result was sent", () => {
    const run = play({
      ...reviewed,
      nodes: [
        ...reviewed.nodes.slice(0, 2),
        { id: "polish", name: "Polish", kind: "agent", agentId: "builder" },
        ...reviewed.nodes.slice(2),
      ],
      edges: [
        { from: "start", to: "build", kind: "next" },
        { from: "build", to: "polish", kind: "next" },
        { from: "polish", to: "left", kind: "next" },
        { from: "polish", to: "right", kind: "next" },
        { from: "left", to: "out", kind: "next" },
        { from: "right", to: "out", kind: "next" },
        { from: "left", to: "polish", kind: "return", limit: 1 },
        { from: "right", to: "build", kind: "return", limit: 1 },
      ],
    });
    run.finish("build#1");
    run.finish("polish#1");
    run.finish("left#1", { result: "typo", returnTo: "polish" });
    run.finish("right#1", { result: "wrong API", returnTo: "build" });
    assert.deepStrictEqual(run.busy, ["build#2"]);
    const feedback = run.step("build#2")!.feedback!;
    assert.include(feedback, '## Left (sent back to "Polish")\n\ntypo');
    assert.include(feedback, '## Right (sent back to "Build")\n\nwrong API');
  });

  it("reworks unrelated branches apart, without waiting for each other", () => {
    const run = play({
      ...reviewed,
      nodes: [
        ...reviewed.nodes.slice(0, 1),
        ...["a", "b"].flatMap((id) => [
          { id, name: id, kind: "agent" as const, agentId: "builder" },
          { id: `${id}check`, name: `${id}check`, kind: "agent" as const, agentId: "reviewer" },
        ]),
        { id: "out", name: "Answer", kind: "output" },
      ],
      edges: ["a", "b"].flatMap((id) => [
        { from: "start", to: id, kind: "next" as const },
        { from: id, to: `${id}check`, kind: "next" as const },
        { from: `${id}check`, to: "out", kind: "next" as const },
        { from: `${id}check`, to: id, kind: "return" as const, limit: 1 },
      ]),
    });
    run.finish("a#1");
    run.finish("acheck#1", { returnTo: "a" });
    assert.deepStrictEqual(run.busy, ["b#1", "a#2"]);
  });

  it("gives a loop its full limit again on each lap of the loop around it, not the reverse", () => {
    const run = play({
      ...reviewed,
      nodes: [
        { id: "start", name: "Start", kind: "start" },
        { id: "plan", name: "Plan", kind: "agent", agentId: "builder" },
        { id: "build", name: "Build", kind: "agent", agentId: "builder" },
        { id: "check", name: "Check", kind: "agent", agentId: "tester" },
        { id: "judge", name: "Judge", kind: "agent", agentId: "reviewer" },
        { id: "out", name: "Answer", kind: "output" },
      ],
      edges: [
        { from: "start", to: "plan", kind: "next" },
        { from: "plan", to: "build", kind: "next" },
        { from: "build", to: "check", kind: "next" },
        { from: "check", to: "judge", kind: "next" },
        { from: "judge", to: "out", kind: "next" },
        { from: "check", to: "build", kind: "return", limit: 1 },
        { from: "judge", to: "plan", kind: "return", limit: 1 },
        { from: "check", to: "plan", kind: "return", limit: 2 },
      ],
    });
    run.finish("plan#1");
    run.finish("build#1");
    run.finish("check#1", { returnTo: "build" });
    run.finish("build#2");
    assert.strictEqual(run.used("check", "build"), 1);
    run.finish("check#2");
    run.finish("judge#1", { returnTo: "plan" });
    assert.deepStrictEqual(
      [run.used("check", "build"), run.used("judge", "plan")],
      [0, 1],
      "the inner loop starts over, the one that went round is counted",
    );
    run.finish("plan#2");
    run.finish("build#3");
    run.finish("check#3", { returnTo: "plan" });
    assert.deepStrictEqual(
      [run.used("check", "plan"), run.used("judge", "plan")],
      [1, 1],
      "a shorter loop does not reset the longer one around it",
    );
  });

  it("tells the next steps when a person went on past an exhausted limit", () => {
    const run = play({
      ...forkJoin,
      nodes: [...forkJoin.nodes, { id: "write", name: "Write", kind: "agent", agentId: "builder" }],
      edges: [
        ...forkJoin.edges.filter((edge) => edge.to !== "out"),
        { from: "review", to: "write", kind: "next" },
        { from: "write", to: "out", kind: "next" },
      ],
    });
    run.finish("build#1");
    run.finish("test#1");
    run.finish("review#1", { returnTo: "build" });
    run.finish("build#2");
    run.finish("review#2", { result: "Still wrong.", returnTo: "build" });
    assert.strictEqual(run.state.status, "paused");
    run.apply({ type: "control", action: "resume" });
    const inputs = teamFlowStepInputs(run.state, run.step("write#1")!);
    assert.isTrue(inputs.ok);
    if (!inputs.ok) return;
    assert.strictEqual(inputs.inputs[0]!.result, "Still wrong.");
    assert.include(inputs.inputs[0]!.note ?? "", "asked for another round");
  });
});

/** What the WebSocket route does with a person's command, with `person` from their session. */
const intakeFor = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return (
    command:
      | {
          readonly type: "team-flow.control";
          readonly action: "pause" | "resume" | "retry" | "stop";
          readonly stepKey?: string;
        }
      | {
          readonly type: "runtime-request.respond";
          readonly requestId: ReturnType<typeof teamFlowApprovalRequestId>;
          readonly decision: "accept" | "acceptForSession" | "decline";
          readonly feedback?: string;
        },
    threadId: ThreadId,
    runId: RunId,
    person: boolean | undefined,
    /** Whether the session holds `terminal:operate`. */
    operatesTerminal = false,
  ) =>
    ThreadMessageIntake.dispatchCommand(
      command.type === "team-flow.control"
        ? {
            ...command,
            commandId: CommandId.make(`command:flow:${runId}:${command.action}`),
            threadId,
            runId,
          }
        : {
            ...command,
            commandId: CommandId.make(
              `command:flow:${command.requestId}:${String(person)}:${command.decision}:${String(operatesTerminal)}`,
            ),
            threadId,
          },
      { managesProviders: true, operatesTerminal, ...(person === undefined ? {} : { person }) },
    ).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads));
});

/** Build says whether tests are needed; the review's verdict sends work back; a router reads both. */
const verdicts: TeamFlow = {
  name: "Verdicts",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    {
      id: "build",
      name: "Build",
      kind: "agent",
      agentId: "builder",
      fields: [{ name: "needsTests", values: ["yes", "no"] }],
    },
    {
      id: "review",
      name: "Review",
      kind: "agent",
      agentId: "reviewer",
      fields: [
        { name: "verdict", values: ["pass", "fail"], description: "Fail what is broken." },
        { name: "why" },
      ],
    },
    { id: "test", name: "Test", kind: "agent", agentId: "tester" },
    { id: "pick", name: "Pick", kind: "router" },
    { id: "long", name: "Long", kind: "output" },
    { id: "short", name: "Short", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "review", kind: "next" },
    { from: "build", to: "test", kind: "next", match: { field: "needsTests", equals: "YES" } },
    {
      from: "review",
      to: "build",
      kind: "return",
      limit: 1,
      match: { field: "verdict", equals: "fail" },
    },
    { from: "review", to: "pick", kind: "next" },
    { from: "test", to: "pick", kind: "next" },
    {
      from: "pick",
      to: "long",
      kind: "next",
      when: "Tested",
      match: { step: "build", field: "needsTests", equals: "yes" },
    },
    { from: "pick", to: "short", kind: "next", when: "Otherwise" },
  ],
};

/** Build may hand a question to a subflow of two steps, or ask the expert inside it. */
const calling: TeamFlow = {
  name: "Calls",
  agents,
  entry: "start",
  nodes: [
    { id: "start", name: "Start", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder" },
    { id: "study", name: "Study", kind: "subflow", subflowId: "research" },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "out", kind: "next" },
    { from: "build", to: "study", kind: "consult", limit: 2 },
  ],
  subflows: [
    {
      id: "research",
      name: "Research",
      entry: "s",
      nodes: [
        { id: "s", name: "Start", kind: "start" },
        { id: "find", name: "Find", kind: "agent", agentId: "tester" },
        { id: "ask", name: "Expert", kind: "agent", agentId: "reviewer" },
        { id: "o", name: "Done", kind: "output" },
      ],
      edges: [
        { from: "s", to: "find", kind: "next" },
        { from: "find", to: "o", kind: "next" },
        { from: "find", to: "ask", kind: "consult", limit: 1 },
      ],
    },
  ],
};

describe("applyTeamFlowInput with a called subflow", () => {
  const find = "study#1/find#1";
  const ask = "study#1/ask#1";
  const called = () => {
    const run = play(calling);
    run.finish("build#1", { call: { to: "study", question: "Which parser?" } });
    return run;
  };

  it("runs the subflow on the question and hands its output back to the caller", () => {
    const run = called();
    assert.equal(run.step("build#1")?.waitingOn, "study#1");
    assert.deepEqual(run.busy, ["build#1", "study#1", find]);
    assert.deepEqual(teamFlowStepInputs(run.state, run.step(find)!), {
      ok: true,
      inputs: [{ name: "Build asks this", result: "Which parser?" }],
    });
    run.finish(find, { result: "The small one." });
    assert.equal(run.step("study#1")?.status, "completed");
    assert.include(run.step("build#1")?.resume ?? "", "Study answered:\n\nThe small one.");
    assert.deepEqual(run.busy, ["build#1"]);
    run.finish("build#1");
    assert.equal(run.last.ended?.status, "completed");
    assert.equal(run.used("build", "study"), 1);
  });

  it("pauses on a failure inside, and a retry there still answers the caller", () => {
    const run = called();
    run.start(find);
    run.apply({
      type: "finished",
      key: find,
      turnId: run.step(find)!.turnId!,
      outcome: { ok: false, error: "Died." },
    });
    assert.equal(run.state.status, "paused");
    run.apply({ type: "control", action: "retry", key: find });
    run.finish("study#1/find#2", { result: "Second try." });
    assert.include(run.step("build#1")?.resume ?? "", "Second try.");
  });

  it("stops everything inside, calls included, when the caller is stopped", () => {
    const run = called();
    run.finish(find, { call: { to: "ask", question: "Sure?" } });
    run.start(ask);
    run.apply({ type: "settle" });
    for (const key of ["build#1", "study#1", find, ask])
      assert.equal(run.step(key)?.status, "cancelled", key);
    assert.include(run.state.pendingStops ?? [], ask);
  });
});

describe("applyTeamFlowInput with a token budget", () => {
  it("pauses before more work once the tokens are used, and each Resume allows one more budget", () => {
    const run = play({ ...forkJoin, budget: { tokens: 100 } });
    run.start("test#1");
    run.finish("build#1", { tokens: 110, usage: { inputTokens: 90, outputTokens: 20 } });
    assert.equal(run.state.status, "running", "work under way goes on");
    run.finish("test#1", { tokens: 10 });
    assert.equal(run.state.status, "paused");
    assert.equal(run.step("review#1")?.status, "pending");
    assert.deepStrictEqual(teamFlowStepsToLaunch(run.state), []);
    assert.include(run.last.budget?.notice ?? "", "used 120 tokens");
    run.apply({ type: "control", action: "resume" });
    assert.equal(run.state.status, "running");
    assert.isUndefined(run.last.budget);
    run.finish("review#1", { tokens: 99, returnTo: "build" });
    assert.equal(run.state.status, "running", "219 of the 220 the Resume allowed");
    run.finish("build#2", { tokens: 1 });
    assert.equal(run.state.status, "paused");
    run.apply({ type: "control", action: "resume" });
    run.finish("review#2", { tokens: 500 });
    assert.equal(run.last.ended?.status, "completed", "nothing is left to pause for");
  });
});

describe("applyTeamFlowInput with fields and conditions", () => {
  const pass = { fields: { verdict: "pass", why: "clean" } };

  it("runs a conditional branch only when its field says so, and the join waits for what ran", () => {
    const tested = play(verdicts);
    tested.finish("build#1", { fields: { needsTests: " Yes " } });
    assert.deepEqual(tested.step("build#1")?.fields, { needsTests: "yes" });
    assert.deepEqual(tested.busy, ["review#1", "test#1"]);
    const inputs = teamFlowStepInputs(tested.state, tested.step("review#1")!);
    assert.deepEqual(inputs, {
      ok: true,
      inputs: [{ name: "Build", result: "build#1 done", fields: { needsTests: "yes" } }],
    });
    tested.finish("review#1", pass);
    assert.isUndefined(tested.step("pick#1"));
    const launches = tested.state.launches;
    tested.finish("test#1");
    assert.equal(tested.step("pick#1")?.branch, "Tested");
    assert.equal(tested.state.launches, launches, "the router started no turn");
    assert.equal(tested.step("short#1")?.status, "skipped");
    const { ended } = tested.last;
    assert.equal(ended?.status, "completed");
    for (const part of ["review#1 done", "verdict: pass", "test#1 done"])
      assert.include(ended?.status === "completed" ? ended.output : "", part);

    const plain = play(verdicts);
    plain.finish("build#1", { fields: { needsTests: "no" } });
    assert.equal(plain.step("test#1")?.status, "skipped");
    plain.finish("review#1", pass);
    assert.equal(plain.step("pick#1")?.branch, "Otherwise");
    assert.equal(plain.last.ended?.status, "completed");
  });

  it("sends work back by the field, waits for the branch beside it, and pauses at the limit", () => {
    const run = play(verdicts);
    run.finish("build#1", { fields: { needsTests: "yes" } });
    run.finish("review#1", { fields: { verdict: "FAIL", why: "broken" } });
    assert.equal(run.step("review#1")?.returningTo, "build");
    assert.deepEqual(run.busy, ["test#1"]);
    run.finish("test#1");
    assert.deepEqual(run.busy, ["build#2"]);
    assert.include(run.step("build#2")?.feedback ?? "", "review#1 done");
    run.finish("build#2", { fields: { needsTests: "no" } });
    run.finish("review#2", { fields: { verdict: "fail", why: "still" } });
    assert.equal(run.step("review#2")?.status, "exhausted");
    assert.equal(run.state.status, "paused");
    run.apply({ type: "control", action: "resume" });
    assert.isTrue(run.step("review#2")?.returnOverridden);
    assert.equal(run.step("pick#1")?.branch, "Otherwise");
    assert.equal(run.last.ended?.status, "completed");
  });

  it("holds a step whose fields are missing or not allowed, and shows where a value was cut", () => {
    for (const fields of [undefined, {}, { needsTests: "" }, { needsTests: "maybe" }]) {
      const run = play(verdicts);
      run.finish("build#1", fields === undefined ? {} : { fields });
      assert.equal(run.step("build#1")?.status, "failed");
      assert.include(run.step("build#1")?.error ?? "", "needsTests");
      assert.deepEqual(run.busy, []);
      run.apply({ type: "control", action: "retry", key: "build#1" });
      assert.deepEqual(run.busy, ["build#2"]);
    }
    const run = play(verdicts);
    run.finish("build#1", { fields: { needsTests: "no" } });
    run.start("review#1");
    run.finish("review#1", { fields: { verdict: "pass", why: "w".repeat(500) } });
    const why = run.last.state.steps.find((step) => step.key === "review#1")?.fields?.why ?? "";
    assert.lengthOf(why, 200);
    assert.isTrue(why.endsWith("…"));
  });

  it("asks for the fields as data, and for a send-back only when the agent decides it", () => {
    const review = { scope: [], nodeId: "review" };
    const schema = teamFlowStepOutputSchema(verdicts, review);
    assert.deepEqual(schema.required, ["result", "fields"]);
    assert.notProperty(schema.properties, "returnTo");
    assert.deepInclude((schema.properties as Record<string, object>).fields, {
      required: ["verdict", "why"],
      additionalProperties: false,
    });
    assert.deepEqual(teamFlowTextStepOutputSchema(verdicts, review)?.required, [
      "result",
      "fields",
    ]);
    assert.deepEqual(
      teamFlowStepOutcome({ result: "Ok", fields: { verdict: "pass", why: 3, deep: {} } }, ""),
      { ok: true, result: "Ok", fields: { verdict: "pass", why: "3" } },
    );
  });

  it("reads the user's message: a command is its whole first word", () => {
    const routed = (request: "command" | "starts-with" | "contains", text: string): TeamFlow => ({
      name: "Commands",
      agents,
      entry: "start",
      nodes: [
        { id: "start", name: "Start", kind: "start" },
        { id: "pick", name: "Pick", kind: "router" },
        { id: "yes", name: "Yes", kind: "agent", agentId: "builder" },
        { id: "no", name: "No", kind: "agent", agentId: "builder" },
        { id: "out", name: "Answer", kind: "output" },
      ],
      edges: [
        { from: "start", to: "pick", kind: "next" },
        { from: "pick", to: "yes", kind: "next", when: "Yes", match: { request, text } },
        { from: "pick", to: "no", kind: "next", when: "No" },
        { from: "yes", to: "out", kind: "next" },
        { from: "no", to: "out", kind: "next" },
      ],
    });
    for (const [graph, request, taken] of [
      [routed("command", "test"), "  TEST the parser", "yes#1"],
      [routed("command", "test"), "testing the parser", "no#1"],
      [routed("starts-with", "test"), "testing the parser", "yes#1"],
      [routed("contains", "Parser"), "testing the parser", "yes#1"],
      [routed("contains", "lexer"), "testing the parser", "no#1"],
    ] as const) {
      const run = play(graph, request);
      assert.deepEqual(run.busy, [taken], request);
      const read = teamFlowStepInputs(run.state, run.step(taken)!);
      assert.deepEqual(
        read,
        { ok: true, inputs: [] },
        "a router with nothing to hand on is silent",
      );
    }
  });
});

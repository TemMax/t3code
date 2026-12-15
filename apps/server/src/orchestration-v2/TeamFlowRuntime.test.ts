import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type TeamFlow,
  ThreadAgentTeamId,
  ThreadId,
  teamFlowApprovalRequestId,
  teamFlowPick,
  teamFlowScriptApprovalQuestion,
} from "@t3tools/contracts";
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
  teamFlowStepsExecuting,
  teamFlowStepsRunning,
  teamFlowStepsToLaunch,
} from "@t3tools/shared/teamFlowRuntime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as TeamFlowStore from "../agentTeams/TeamFlowStore.ts";
import * as ServerConfig from "../config.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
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
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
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

const flows: Record<string, TeamFlow> = {
  ship: forkJoin,
  gated,
  consult: consulting,
  nested,
  missing: missingModel,
};

interface Started {
  readonly input: TeamFlowStepStart;
  readonly turn: TeamFlowStepTurn;
  readonly answer: Deferred.Deferred<TeamFlowStepResult>;
}

/** Stands in for step threads: each start is a turn the test answers. */
function makeScript() {
  const started: Started[] = [];
  const interrupted: TeamFlowStepTurn[] = [];
  let next = 0;
  const service = TeamFlowSteps.of({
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
  return { service, started, interrupted };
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
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("a team flow run starts no provider session"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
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
      Layer.provide(Layer.succeed(Quiescence, quiet.tracker)),
    ),
  ).pipe(Effect.map((context) => Context.get(context, TeamFlowRuntime.TeamFlowRuntime)));

const send = Effect.fn("test.send")(function* (name: string, flow: string, text: string) {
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
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain().pipe(Effect.orDie);
  return { threadId, runId: run.id };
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
        assert.isUndefined(
          (build!.input.outputSchema.properties as Record<string, unknown>).consult,
        );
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
          (review.input.outputSchema.properties as { returnTo: { enum: string[] } }).returnTo.enum,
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
          (build.input.outputSchema.properties as { consult: { properties: { to: unknown } } })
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
        assert.isUndefined(
          (refused.input.outputSchema.properties as Record<string, unknown>).consult,
        );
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
});

/** What the WebSocket route does with a person's command, with `person` from their session. */
const intakeFor = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return (
    command:
      | {
          readonly type: "team-flow.control";
          readonly action: "pause" | "resume" | "retry" | "stop";
        }
      | {
          readonly type: "runtime-request.respond";
          readonly requestId: ReturnType<typeof teamFlowApprovalRequestId>;
          readonly decision: "accept" | "decline";
          readonly feedback?: string;
        },
    threadId: ThreadId,
    runId: RunId,
    person: boolean | undefined,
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
            commandId: CommandId.make(`command:flow:${command.requestId}:${String(person)}`),
            threadId,
          },
      { managesProviders: true, ...(person === undefined ? {} : { person }) },
    ).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads));
});

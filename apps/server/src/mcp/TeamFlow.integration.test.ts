/**
 * Team flows end to end on one in-process server: the real orchestrator, queue, team store and
 * flow runtime over the recording test provider. Step threads are scripted at the TeamFlowSteps
 * seam, as in TeamFlowRuntime.test.ts; ordinary turns, Auto and named teams run on the provider.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type AgentTeam,
  CommandId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  type ModelSelection,
  ProviderDriverKind,
  RunId,
  type RunId as RunIdType,
  type ServerProvider,
  type TeamFlow,
  ThreadId,
  teamFlowApprovalRequestId,
  teamFlowPick,
} from "@t3tools/contracts";
import { makeController, Quiescence } from "@t3tools/shared/Quiescence";
import { applyTeamFlowInput } from "@t3tools/shared/teamFlowRuntime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { McpServer } from "effect/ai";

import * as TeamFlowStore from "../agentTeams/TeamFlowStore.ts";
import * as ServerConfig from "../config.ts";
import { TeamFlowExecution } from "../agentTeams/TeamFlowExecution.ts";
import * as TeamFlowRuntime from "../orchestration-v2/TeamFlowRuntime.ts";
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

interface Started {
  readonly input: TeamFlowStepStart;
  readonly turn: TeamFlowStepTurn;
  readonly answer: Deferred.Deferred<TeamFlowStepResult>;
}

/** Stands in for step threads: each start is a turn the test answers. */
function makeSteps() {
  const started: Started[] = [];
  const interrupted: string[] = [];
  let next = 0;
  const service = TeamFlowSteps.of({
    lastTurn: (threadId) =>
      Effect.sync(() => started.findLast((entry) => entry.turn.threadId === threadId)?.turn.turnId),
    start: (input) =>
      Effect.sync(() => {
        const existing = started.find((entry) => entry.input.key === input.key);
        if (existing !== undefined) return existing.turn;
        next += 1;
        const turn = {
          threadId: input.thread ?? ThreadId.make(`thread:team-flow-step:${next}`),
          turnId: RunId.make(`run:team-flow-step:${next}`),
        };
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
  return { service, started, interrupted };
}

const flowHarness = (name: string) =>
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
      const steps = makeSteps();
      const quiet = makeController();
      const runtime = yield* Layer.build(
        TeamFlowRuntime.layer.pipe(
          Layer.provide(Layer.succeed(TeamFlowSteps, steps.service)),
          // These flows run full agents only; text answers and scripts are not reached here.
          Layer.provide(
            Layer.succeed(
              TeamFlowExecution,
              TeamFlowExecution.of({
                textProblem: () => Effect.succeed("Not offered in this test."),
                answer: () => Effect.die("no text-only step runs here"),
                runScript: () => Effect.die("no script runs here"),
              }),
            ),
          ),
          Layer.provide(Layer.succeed(Quiescence, quiet.tracker)),
        ),
      ).pipe(Effect.map((context) => Context.get(context, TeamFlowRuntime.TeamFlowRuntime)));
      const lead = h.thread("lead");
      yield* h.create("lead");

      const publish = (graph: TeamFlow, id?: string, expectedVersion?: number) =>
        store
          .publish(
            {
              graph,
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
        sender: { readonly person?: boolean } = { person: true },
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
});

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2GroupQuestion,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for group questions"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "group-questions" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const projectId = ProjectId.make("project:group-questions");
const threadId = (name: string) => ThreadId.make(`thread:group-questions-${name}`);
const plain = (questions: ReadonlyArray<OrchestrationV2GroupQuestion> | undefined) =>
  questions?.map(({ threadId, text }) => ({ threadId, text }));
const section = (title: string, name: string, text: string) =>
  `Question from "${title}" (threadId ${threadId(name)}):\n${text}`;

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  let commandCount = 0;
  const next = (label: string) => `group-questions-${label}-${++commandCount}`;
  const create = (name: string, title: string, lead?: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(next(`create-${name}`)),
      threadId: threadId(name),
      projectId,
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(lead === undefined ? {} : { groupParentThreadId: threadId(lead) }),
      createdBy: "user",
      creationSource: "web",
    });
  yield* create("lead", "Lead");
  yield* create("a", "Parser \n  work", "lead");
  yield* create("b", "Schema review", "lead");

  const send = (input: {
    readonly text: string;
    readonly from?: string;
    readonly question?: true;
    readonly start?: true;
    readonly messageId?: MessageId;
  }) =>
    Effect.gen(function* () {
      const messageId = input.messageId ?? MessageId.make(`message:${next("send")}`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(next("dispatch")),
        threadId: threadId("lead"),
        messageId,
        text: input.text,
        attachments: [],
        ...(input.from === undefined ? {} : { senderThreadId: threadId(input.from) }),
        ...(input.question === undefined ? {} : { groupQuestion: true as const }),
        dispatchMode: { type: input.start ? "start_immediately" : "queue_after_active" },
        ...(input.start ? {} : { explicitQueue: true as const }),
        createdBy: input.from === undefined ? "user" : "agent",
        creationSource: input.from === undefined ? "web" : "mcp",
      });
      yield* TestClock.adjust("1 second");
      return messageId;
    });
  const ask = (from: string, text: string) => send({ from, text, question: true });
  const turns = Effect.gen(function* () {
    const projection = yield* orchestrator.getThreadProjection(threadId("lead"));
    return projection.runs.map((run) => ({
      run,
      message: projection.messages.find((candidate) => candidate.id === run.userMessageId)!,
    }));
  });
  const markRunning = (run: OrchestrationV2Run) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:group-questions:${run.id}:running`),
            type: "run.updated",
            threadId: run.threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
        ],
      });
    });
  const cancel = (run: OrchestrationV2Run) =>
    orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(next("cancel")),
      threadId: threadId("lead"),
      runId: run.id,
    });
  const edit = (run: OrchestrationV2Run, text: string) =>
    orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make(next("edit")),
      threadId: threadId("lead"),
      runId: run.id,
      text,
    });
  return { send, ask, turns, markRunning, cancel, edit, sink };
});

it.effect("a question to an idle lead starts a turn and carries one group question", () =>
  Effect.gen(function* () {
    const { ask, turns } = yield* harness;
    const messageId = yield* ask("a", "Which parser should I use?");

    const [turn, ...rest] = yield* turns;
    assert.deepEqual(rest, []);
    assert.equal(turn?.run.status, "starting");
    assert.equal(turn?.message.id, messageId);
    assert.equal(turn?.message.text, "Which parser should I use?");
    assert.equal(turn?.message.senderThreadId, threadId("a"));
    assert.deepEqual(plain(turn?.message.groupQuestions), [
      { threadId: threadId("a"), text: "Which parser should I use?" },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a second question joins the queued question turn", () =>
  Effect.gen(function* () {
    const { send, ask, turns } = yield* harness;
    yield* send({ text: "Plan the work.", start: true });
    const first = yield* ask("a", "Which parser should I use?");
    yield* ask("b", "May I drop the old index?");

    const all = yield* turns;
    assert.deepEqual(
      all.map(({ run }) => run.status),
      ["starting", "queued"],
    );
    const queued = all[1]!;
    assert.equal(queued.message.id, first);
    const text = [
      "Questions from 2 workers.",
      section("Parser work", "a", "Which parser should I use?"),
      section("Schema review", "b", "May I drop the old index?"),
    ].join("\n\n");
    assert.equal(queued.message.text, text);
    assert.deepEqual(plain(queued.message.groupQuestions), [
      { threadId: threadId("a"), text: "Which parser should I use?" },
      { threadId: threadId("b"), text: "May I drop the old index?" },
    ]);
    assert.isTrue(DateTime.isGreaterThan(queued.message.updatedAt, queued.message.createdAt));
    const [askedFirst, askedSecond] = queued.message.groupQuestions ?? [];
    assert.equal(askedFirst?.askedAt, DateTime.formatIso(queued.message.createdAt));
    assert.equal(askedSecond?.askedAt, DateTime.formatIso(queued.message.updatedAt));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a worker's newer question replaces its queued one", () =>
  Effect.gen(function* () {
    const { send, ask, turns } = yield* harness;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("a", "Which parser should I use?");
    yield* ask("b", "May I drop the old index?");
    yield* ask("a", "Never mind the parser: may I vendor it?");

    const all = yield* turns;
    assert.deepEqual(
      all.map(({ run }) => run.status),
      ["starting", "queued"],
    );
    const queued = all[1]!;
    assert.deepEqual(plain(queued.message.groupQuestions), [
      { threadId: threadId("a"), text: "Never mind the parser: may I vendor it?" },
      { threadId: threadId("b"), text: "May I drop the old index?" },
    ]);
    assert.equal(
      queued.message.text,
      [
        "Questions from 2 workers.",
        section("Parser work", "a", "Never mind the parser: may I vendor it?"),
        section("Schema review", "b", "May I drop the old index?"),
      ].join("\n\n"),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a question message that is dispatched again stays a question", () =>
  Effect.gen(function* () {
    const { send, ask, turns } = yield* harness;
    const asked = yield* ask("a", "Which parser should I use?");
    yield* send({ from: "a", text: "Which parser should I use?", messageId: asked });

    const again = (yield* turns).find(({ message }) => message.id === asked);
    assert.deepEqual(plain(again?.message.groupQuestions), [
      { threadId: threadId("a"), text: "Which parser should I use?" },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a lone worker's newer question stays plain text", () =>
  Effect.gen(function* () {
    const { send, ask, turns } = yield* harness;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("a", "Which parser should I use?");
    yield* ask("a", "Never mind the parser: may I vendor it?");

    const queued = (yield* turns)[1]!;
    assert.equal(queued.message.text, "Never mind the parser: may I vendor it?");
    assert.deepEqual(plain(queued.message.groupQuestions), [
      { threadId: threadId("a"), text: "Never mind the parser: may I vendor it?" },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

// This harness has no provider turn to steer; SteeringCompletion.integration.test.ts runs the steer.
it.effect("a question during a running question turn is steered into it", () =>
  Effect.gen(function* () {
    const { ask, turns, markRunning } = yield* harness;
    yield* ask("a", "Which parser should I use?");
    const [started] = yield* turns;
    yield* markRunning(started!.run);
    const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
      threadId("lead"),
    );
    const running = projection.runs[0]!;
    assert.equal(Orchestrator.lateGroupQuestionRun(projection)?.id, running.id);

    const plainTurn = projection.messages.map((message) => ({
      ...message,
      groupQuestions: undefined,
    }));
    assert.isUndefined(
      Orchestrator.lateGroupQuestionRun({ runs: projection.runs, messages: plainTurn }),
    );
    const steeredQuestion = { ...started!.message, id: MessageId.make("message:steered") };
    assert.equal(
      Orchestrator.lateGroupQuestionRun({
        runs: projection.runs,
        messages: [...plainTurn, steeredQuestion],
      })?.id,
      running.id,
    );
    const heldQueue = [
      ...projection.runs,
      { ...running, id: RunId.make("run:held"), status: "queued" as const, queueHeld: true },
    ];
    assert.isUndefined(
      Orchestrator.lateGroupQuestionRun({ runs: heldQueue, messages: projection.messages }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a question during a running plain turn queues a new turn", () =>
  Effect.gen(function* () {
    const { send, ask, turns, markRunning } = yield* harness;
    yield* send({ text: "Plan the work.", start: true });
    const [started] = yield* turns;
    yield* markRunning(started!.run);
    const second = yield* ask("b", "May I drop the old index?");

    const all = yield* turns;
    assert.deepEqual(
      all.map(({ run }) => run.status),
      ["running", "queued"],
    );
    assert.deepEqual(all[0]!.message, started!.message);
    assert.equal(all[1]!.message.id, second);
    assert.equal(all[1]!.message.runId, all[1]!.run.id);
    assert.deepEqual(plain(all[1]!.message.groupQuestions), [
      { threadId: threadId("b"), text: "May I drop the old index?" },
    ]);
    const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
      threadId("lead"),
    );
    assert.deepEqual(
      projection.messages
        .filter((message) => message.runId === all[0]!.run.id)
        .map((message) => message.id),
      [started!.message.id],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a plain queued message does not join a question turn, and a question does not join a plain queued message",
  () =>
    Effect.gen(function* () {
      const { send, ask, turns } = yield* harness;
      yield* send({ text: "Plan the work.", start: true });
      yield* send({ from: "a", text: "The parser is done." });
      yield* ask("b", "May I drop the old index?");
      yield* send({ from: "a", text: "Tests pass too." });

      const all = yield* turns;
      assert.deepEqual(
        all.map(({ run, message }) => [run.status, message.text, plain(message.groupQuestions)]),
        [
          ["starting", "Plan the work.", undefined],
          ["queued", "The parser is done.", undefined],
          [
            "queued",
            "May I drop the old index?",
            [{ threadId: threadId("b"), text: "May I drop the old index?" }],
          ],
          ["queued", "Tests pass too.", undefined],
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling a queued question turn marks every asker's thread", () =>
  Effect.gen(function* () {
    const { send, ask, turns, cancel } = yield* harness;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("a", "Which parser should I use?");
    yield* ask("b", "May I drop the old index?");
    const queued = (yield* turns)[1]!;
    const askedAt = new Map(
      (queued.message.groupQuestions ?? []).map((entry) => [entry.threadId, entry.askedAt]),
    );
    assert.isTrue((yield* store.getThreadShell(threadId("a")))?.leadQuestionOpen);
    assert.equal((yield* store.listGroupQuestions(threadId("lead"), [threadId("a")])).size, 1);

    const result = yield* cancel(queued.run);
    const workers = new Set([threadId("a"), threadId("b")]);
    // Each asker is told in a command of its own, outside the lead's locks.
    assert.deepEqual(
      [...new Set(result.storedEvents.map(({ event }) => event.threadId))],
      [threadId("lead")],
    );
    assert.deepEqual(
      (yield* turns).map(({ run }) => run.status),
      ["starting", "cancelled"],
    );
    for (const worker of workers) {
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(worker);
      assert.deepEqual(projection.messages, []);
      assert.deepEqual(projection.runs, []);
      assert.equal(
        projection.thread.title,
        worker === threadId("a") ? "Parser \n  work" : "Schema review",
      );
      assert.equal(projection.thread.leadQuestionDiscardedAt, askedAt.get(worker));
      assert.isUndefined((yield* store.getThreadShell(worker))?.leadQuestionOpen);
    }
    assert.equal((yield* store.listGroupQuestions(threadId("lead"), [...workers])).size, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "startup recovery closes the askers a crash left open after the lead's cancellation",
  () =>
    Effect.gen(function* () {
      const { send, ask, turns, sink } = yield* harness;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* send({ text: "Plan the work.", start: true });
      yield* ask("a", "Which parser should I use?");
      yield* ask("b", "May I drop the old index?");
      const queued = (yield* turns)[1]!;
      const askedAt = new Map(
        (queued.message.groupQuestions ?? []).map((entry) => [entry.threadId, entry.askedAt!]),
      );

      // The crash: the lead's cancellation is committed and the askers' follow-up never runs.
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:group-questions:crash-cancel"),
            type: "run.updated",
            threadId: threadId("lead"),
            runId: queued.run.id,
            occurredAt: now,
            payload: { ...queued.run, status: "cancelled", queuePosition: null, completedAt: now },
          },
        ],
      });
      // A question asked after the discarded one must stay open.
      yield* ask("a", "May I vendor the parser instead?");
      assert.isTrue((yield* store.getThreadShell(threadId("a")))?.leadQuestionOpen);
      assert.isTrue((yield* store.getThreadShell(threadId("b")))?.leadQuestionOpen);

      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      yield* recovery.recover;
      yield* recovery.recover;

      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const worker of [threadId("a"), threadId("b")]) {
        const projection = yield* orchestrator.getThreadProjection(worker);
        assert.equal(projection.thread.leadQuestionDiscardedAt, askedAt.get(worker));
        const receipt = yield* receipts.getByCommandId(
          Orchestrator.leadQuestionDiscardCommandId(worker, askedAt.get(worker)!),
        );
        assert.equal(Option.getOrThrow(receipt).threadId, worker);
      }
      assert.isUndefined((yield* store.getThreadShell(threadId("b")))?.leadQuestionOpen);
      assert.isTrue((yield* store.getThreadShell(threadId("a")))?.leadQuestionOpen);
    }).pipe(
      Effect.provide(
        ProviderRuntimeRecovery.layer.pipe(
          Layer.provide(IdAllocator.layer),
          Layer.provideMerge(layerTest),
        ),
      ),
    ),
);

it.effect("an asker with nothing to close does not keep the others open", () =>
  Effect.gen(function* () {
    const { send, ask, turns, cancel } = yield* harness;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("a", "Which parser should I use?");
    yield* ask("b", "May I drop the old index?");
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.delete",
      commandId: CommandId.make("group-questions-delete-a"),
      threadId: threadId("a"),
    });
    assert.isTrue((yield* store.getThreadShell(threadId("b")))?.leadQuestionOpen);

    yield* cancel((yield* turns)[1]!.run);
    assert.isUndefined((yield* store.getThreadShell(threadId("b")))?.leadQuestionOpen);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("archiving a lead with a queued question turn closes the asker's question", () =>
  Effect.gen(function* () {
    const { send, ask } = yield* harness;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("a", "Which parser should I use?");
    assert.isTrue((yield* store.getThreadShell(threadId("a")))?.leadQuestionOpen);

    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.archive",
      commandId: CommandId.make("group-questions-archive-lead"),
      threadId: threadId("lead"),
    });
    assert.isUndefined((yield* store.getThreadShell(threadId("a")))?.leadQuestionOpen);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling a queued plain turn touches no other thread", () =>
  Effect.gen(function* () {
    const { send, turns, cancel } = yield* harness;
    yield* send({ text: "Plan the work.", start: true });
    yield* send({ from: "a", text: "The parser is done." });
    const queued = (yield* turns)[1]!;

    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const before = (yield* orchestrator.getThreadProjection(threadId("a"))).thread;
    const result = yield* cancel(queued.run);
    assert.isNotEmpty(result.storedEvents);
    assert.deepEqual((yield* orchestrator.getThreadProjection(threadId("a"))).thread, before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a queued question message the user edited takes no more questions", () =>
  Effect.gen(function* () {
    const { send, ask, turns, edit } = yield* harness;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("a", "Which parser should I use?");
    yield* edit((yield* turns)[1]!.run, "Which parser should I use? Prefer one without deps.");
    const second = yield* ask("b", "May I drop the old index?");

    const all = yield* turns;
    assert.deepEqual(
      all.map(({ run, message }) => [run.status, message.text, plain(message.groupQuestions)]),
      [
        ["starting", "Plan the work.", undefined],
        [
          "queued",
          "Which parser should I use? Prefer one without deps.",
          [{ threadId: threadId("a"), text: "Which parser should I use?" }],
        ],
        [
          "queued",
          "May I drop the old index?",
          [{ threadId: threadId("b"), text: "May I drop the old index?" }],
        ],
      ],
    );
    assert.equal(all[2]!.message.id, second);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a long question keeps its whole text in the message and a bounded entry", () =>
  Effect.gen(function* () {
    const { send, ask, turns } = yield* harness;
    const long = `May I rewrite the parser? ${"It drops trailing commas. ".repeat(120)}`;
    const entry = `${long.slice(0, Orchestrator.GROUP_QUESTION_ENTRY_MAX - 1)}…`;
    yield* send({ text: "Plan the work.", start: true });
    yield* ask("b", "May I drop the old index?");
    yield* ask("a", long);

    const queued = (yield* turns)[1]!;
    assert.equal(
      queued.message.text,
      [
        "Questions from 2 workers.",
        section("Schema review", "b", "May I drop the old index?"),
        section("Parser work", "a", long),
      ].join("\n\n"),
    );
    assert.deepEqual(plain(queued.message.groupQuestions), [
      { threadId: threadId("b"), text: "May I drop the old index?" },
      { threadId: threadId("a"), text: entry },
    ]);

    // The cut entry cannot rebuild the long question, so a later question queues on its own.
    yield* ask("b", "Never mind the index: may I rename it?");
    const all = yield* turns;
    assert.deepEqual(
      all.map(({ run }) => run.status),
      ["starting", "queued", "queued"],
    );
    assert.equal(all[1]!.message.text, queued.message.text);
    assert.deepEqual(plain(all[2]!.message.groupQuestions), [
      { threadId: threadId("b"), text: "Never mind the index: may I rename it?" },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a lone long question is stored whole once and cut in its entry", () =>
  Effect.gen(function* () {
    const { ask, turns } = yield* harness;
    const long = "x".repeat(120_000);
    yield* ask("a", long);

    const [turn] = yield* turns;
    assert.equal(turn?.message.text, long);
    assert.deepEqual(plain(turn?.message.groupQuestions), [
      {
        threadId: threadId("a"),
        text: `${"x".repeat(Orchestrator.GROUP_QUESTION_ENTRY_MAX - 1)}…`,
      },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a malformed ask time is refused and the lead's questions stay readable", () =>
  Effect.gen(function* () {
    const { ask, turns, sink } = yield* harness;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* ask("a", "Which parser should I use?");
    const [turn] = yield* turns;
    const message = turn!.message;

    const written = yield* Effect.exit(
      sink.write({
        events: [
          {
            id: EventId.make("event:group-questions:malformed-asked-at"),
            type: "message.updated",
            threadId: threadId("lead"),
            runId: turn!.run.id,
            occurredAt: message.createdAt,
            payload: {
              ...message,
              groupQuestions: [
                { threadId: threadId("a"), text: "Which parser?", askedAt: "yesterday" },
              ],
            },
          },
        ],
      }),
    );
    assert.isTrue(Exit.isFailure(written));
    const questions = yield* store.listGroupQuestions(threadId("lead"), [threadId("a")]);
    assert.equal(questions.get(threadId("a"))?.text, "Which parser should I use?");
  }).pipe(Effect.provide(layerTest)),
);

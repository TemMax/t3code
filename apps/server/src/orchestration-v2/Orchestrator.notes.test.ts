import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { THREAD_PENDING_NOTE_LIMIT } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for notes"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "notes" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const projectId = ProjectId.make("project:notes");

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let commandCount = 0;
  const nextCommandId = (label: string) => CommandId.make(`notes-${label}-${++commandCount}`);
  const threadId = (name: string) => ThreadId.make(`thread:notes-${name}`);
  const create = (name: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: nextCommandId(`create-${name}`),
      threadId: threadId(name),
      projectId,
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  const note = (from: string, to: string, text: string) =>
    orchestrator.dispatch({
      type: "thread.note.submit",
      commandId: nextCommandId(`note-${from}-${to}`),
      threadId: threadId(to),
      senderThreadId: threadId(from),
      text,
    });
  const deliver = (name: string, runId: RunId, noteIds: ReadonlyArray<string>) =>
    orchestrator.dispatch({
      type: "thread.notes.deliver",
      commandId: nextCommandId(`deliver-${name}`),
      threadId: threadId(name),
      runId,
      noteIds,
    });
  const startRun = (name: string) =>
    Effect.gen(function* () {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: nextCommandId(`send-${name}`),
        threadId: threadId(name),
        messageId: MessageId.make(`message:notes-${name}-${commandCount}`),
        text: "Start working.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const run = (yield* orchestrator.getThreadProjection(threadId(name))).runs.at(-1);
      assert.isDefined(run);
      return run!;
    });
  const pending = (name: string) =>
    orchestrator
      .getThreadNotes({ threadId: threadId(name) })
      .pipe(Effect.map(({ notes }) => notes));
  const shell = (name: string) =>
    projections
      .getThreadShell(threadId(name))
      .pipe(Effect.flatMap((found) => Effect.fromNullishOr(found)));
  const refusal = <A, E extends { readonly cause?: unknown }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flip(effect).pipe(Effect.map((error) => error.cause));
  return {
    orchestrator,
    threads,
    threadId,
    create,
    note,
    deliver,
    startRun,
    pending,
    shell,
    refusal,
  };
});

it.effect("records a note without a run", () =>
  Effect.gen(function* () {
    const { orchestrator, threadId, create, note, pending, shell } = yield* harness;
    yield* create("lead");
    yield* create("worker");
    const recorded = yield* note("lead", "worker", "The API uses cursors now.");
    assert.deepEqual(
      recorded.storedEvents.map((stored) => stored.event.type),
      ["thread.note-recorded"],
    );
    const projection = yield* orchestrator.getThreadProjection(threadId("worker"));
    assert.deepEqual(projection.runs, []);
    assert.deepEqual(projection.messages, []);
    assert.equal((yield* shell("worker")).pendingNoteCount, 1);
    assert.isUndefined((yield* shell("lead")).pendingNoteCount);
    const [stored, ...rest] = yield* pending("worker");
    assert.deepEqual(rest, []);
    assert.equal(stored?.senderThreadId, threadId("lead"));
    assert.equal(stored?.text, "The API uses cursors now.");
    assert.isNull(stored?.deliveredRunId ?? null);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses the 21st pending note", () =>
  Effect.gen(function* () {
    const { create, note, refusal, shell } = yield* harness;
    yield* create("lead");
    yield* create("worker");
    for (let index = 0; index < THREAD_PENDING_NOTE_LIMIT; index += 1) {
      yield* note("lead", "worker", `Note ${index}`);
    }
    assert.equal(
      yield* refusal(note("lead", "worker", "One more")),
      'This thread has 20 unread notes. Send with mode "queue" to start a turn.',
    );
    assert.equal((yield* shell("worker")).pendingNoteCount, THREAD_PENDING_NOTE_LIMIT);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a note to itself", () =>
  Effect.gen(function* () {
    const { create, note, refusal, pending } = yield* harness;
    yield* create("worker");
    assert.equal(
      yield* refusal(note("worker", "worker", "Remember this.")),
      "A thread cannot send itself a note.",
    );
    assert.deepEqual(yield* pending("worker"), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("delivers notes once", () =>
  Effect.gen(function* () {
    const { orchestrator, threadId, create, note, deliver, startRun, pending, shell } =
      yield* harness;
    yield* create("lead");
    yield* create("reviewer");
    yield* create("worker");
    yield* note("lead", "worker", "Use cursors.");
    yield* TestClock.adjust("1 second");
    yield* note("reviewer", "worker", "Keep the old endpoint.");
    yield* TestClock.adjust("1 second");
    yield* note("lead", "worker", "Ship behind a flag.");
    const run = yield* startRun("worker");
    const noteIds = (yield* pending("worker")).map((entry) => entry.id);
    assert.equal(noteIds.length, 3);

    const delivered = yield* deliver("worker", run.id, noteIds);
    assert.deepEqual(
      delivered.storedEvents.map((stored) => stored.event.type),
      ["thread.notes-delivered", "turn-item.updated"],
    );
    assert.deepEqual(yield* pending("worker"), []);
    assert.equal((yield* shell("worker")).pendingNoteCount, 0);

    const items = (yield* orchestrator.getThreadProjection(threadId("worker"))).turnItems.filter(
      (item) => item.type === "notification" && item.source.kind === "agent_notes",
    );
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item?.runId, run.id);
    if (item?.type !== "notification" || item.source.kind !== "agent_notes") return;
    assert.deepEqual(item.source.noteIds, noteIds);
    assert.deepEqual(item.source.senderThreadIds, [threadId("lead"), threadId("reviewer")]);
    assert.equal(item.outcome, "updated");
    assert.equal(item.summary, "3 agent messages");
    assert.equal(
      item.detail,
      [
        'From "lead":\nUse cursors.',
        'From "reviewer":\nKeep the old endpoint.',
        'From "lead":\nShip behind a flag.',
      ].join("\n\n"),
    );

    const again = yield* deliver("worker", run.id, noteIds);
    assert.deepEqual(again.storedEvents, []);
    assert.equal(
      (yield* orchestrator.getThreadProjection(threadId("worker"))).turnItems.filter(
        (entry) => entry.type === "notification" && entry.source.kind === "agent_notes",
      ).length,
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a note does not unsnooze or unsettle the receiver or change its updatedAt", () =>
  Effect.gen(function* () {
    const { orchestrator, threadId, create, note, shell } = yield* harness;
    yield* create("lead");
    yield* create("settled");
    yield* create("snoozed");
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("notes-settle"),
      threadId: threadId("settled"),
    });
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("notes-snooze"),
      threadId: threadId("snoozed"),
      snoozedUntil: "2030-01-01T00:00:00.000Z",
    });
    const settledBefore = yield* shell("settled");
    const snoozedBefore = yield* shell("snoozed");
    assert.equal(settledBefore.settledOverride, "settled");
    assert.isDefined(snoozedBefore.snoozedUntil ?? undefined);

    yield* TestClock.adjust("1 minute");
    yield* note("lead", "settled", "Still settled?");
    yield* note("lead", "snoozed", "Still snoozed?");

    const settled = yield* shell("settled");
    assert.equal(settled.pendingNoteCount, 1);
    assert.equal(settled.settledOverride, "settled");
    assert.deepEqual(settled.settledAt, settledBefore.settledAt);
    assert.deepEqual(settled.updatedAt, settledBefore.updatedAt);
    assert.deepEqual(settled.lastVisitedAt, settledBefore.lastVisitedAt);
    const snoozed = yield* shell("snoozed");
    assert.equal(snoozed.pendingNoteCount, 1);
    assert.deepEqual(snoozed.snoozedUntil, snoozedBefore.snoozedUntil);
    assert.deepEqual(snoozed.updatedAt, snoozedBefore.updatedAt);
    assert.deepEqual(snoozed.lastVisitedAt, snoozedBefore.lastVisitedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("noteToThread records a note", () =>
  Effect.gen(function* () {
    const { threads, threadId, create, pending, shell } = yield* harness;
    yield* create("lead");
    yield* create("worker");
    const { noteId } = yield* threads.noteToThread({
      targetThreadId: threadId("worker"),
      senderThreadId: threadId("lead"),
      text: "Check the migration.",
    });
    const notes = yield* pending("worker");
    assert.deepEqual(
      notes.map((entry) => [entry.id, entry.senderThreadId, entry.text]),
      [[noteId, threadId("lead"), "Check the migration."]],
    );
    assert.equal((yield* shell("worker")).pendingNoteCount, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retried note with the same command id is recorded once", () =>
  Effect.gen(function* () {
    const { threads, threadId, create, pending } = yield* harness;
    yield* create("lead");
    yield* create("worker");
    const send = threads.noteToThread({
      targetThreadId: threadId("lead"),
      senderThreadId: threadId("worker"),
      commandId: CommandId.make("notes-retried-send"),
      text: "Half done.",
    });
    const first = yield* send;
    const second = yield* send;
    assert.equal(second.noteId, first.noteId);
    assert.deepEqual(
      (yield* pending("lead")).map((entry) => entry.id),
      [first.noteId],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("deleting the receiver removes its notes", () =>
  Effect.gen(function* () {
    const { orchestrator, threadId, create, note, pending } = yield* harness;
    yield* create("lead");
    yield* create("worker");
    yield* note("lead", "worker", "First.");
    yield* note("lead", "worker", "Second.");
    assert.equal((yield* pending("worker")).length, 2);
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("notes-delete-worker"),
      threadId: threadId("worker"),
    });
    assert.deepEqual(yield* pending("worker"), []);
  }).pipe(Effect.provide(layerTest)),
);

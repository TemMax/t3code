import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const start = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const at = (minutes: number) => DateTime.add(start, { seconds: Math.round(minutes * 60) });

const lead = ThreadId.make("thread:lead-question-lead");
const worker = ThreadId.make("thread:lead-question-worker");
const other = ThreadId.make("thread:lead-question-other");

const harness = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  let eventCount = 0;
  const eventId = () => EventId.make(`event:lead-question:${++eventCount}`);
  const threadPayload = (
    threadId: ThreadId,
    parentThreadId: ThreadId | null,
  ): OrchestrationV2AppThread => ({
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:lead-question"),
    title: threadId,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    ...(parentThreadId === null ? {} : { groupParentThreadId: parentThreadId }),
    forkedFrom: null,
    createdAt: start,
    updatedAt: start,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });
  const createThread = (threadId: ThreadId, parentThreadId: ThreadId | null) =>
    store.apply({
      id: eventId(),
      type: "thread.created",
      threadId,
      occurredAt: start,
      payload: threadPayload(threadId, parentThreadId),
    });
  const message = (
    threadId: ThreadId,
    minutes: number,
    text: string,
    extra: Partial<OrchestrationV2ConversationMessage> = {},
  ) =>
    store.apply({
      id: eventId(),
      type: "message.updated",
      threadId,
      occurredAt: at(minutes),
      payload: {
        id: MessageId.make(`message:lead-question:${eventCount}`),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "mcp",
        createdAt: at(minutes),
        updatedAt: at(minutes),
        ...extra,
      },
    });
  const ask = (sender: ThreadId, minutes: number, text: string) =>
    message(lead, minutes, text, {
      senderThreadId: sender,
      groupQuestions: [{ threadId: sender, text, askedAt: DateTime.formatIso(at(minutes)) }],
    });
  // Both shell build paths, plus the snapshot that the thread list loads first.
  const leadQuestionOpen = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const row = yield* store.getThreadShell(threadId);
      const snapshot = (yield* store.getShellSnapshot()).threads.find(
        (shell) => shell.id === threadId,
      );
      const memory = ProjectionStore.threadShellFromProjection(
        yield* store.getThreadProjection(threadId),
      );
      const values = [row, snapshot, memory].map((shell) => shell?.leadQuestionOpen);
      assert.deepEqual(values, [values[0], values[0], values[0]]);
      for (const shell of [row, snapshot, memory]) {
        assert.equal(
          shell !== undefined && shell !== null && "leadQuestionOpen" in shell,
          values[0] === true,
        );
      }
      return values[0] === true;
    });
  // What cancelling the lead's queued question turn writes on the asker's thread.
  const discard = (threadId: ThreadId, minutes: number, askedMinutes: number) =>
    Effect.gen(function* () {
      yield* store.apply({
        id: eventId(),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: at(minutes),
        payload: {
          ...(yield* store.getThread(threadId)),
          leadQuestionDiscardedAt: DateTime.formatIso(at(askedMinutes)),
        },
      });
    });
  yield* createThread(lead, null);
  yield* createThread(worker, lead);
  yield* createThread(other, lead);
  return { store, eventId, threadPayload, message, ask, discard, leadQuestionOpen };
});

it.effect("a worker that asked its lead has an open lead question on its shell", () =>
  Effect.gen(function* () {
    const { ask, leadQuestionOpen } = yield* harness;
    assert.isFalse(yield* leadQuestionOpen(worker));

    yield* ask(worker, 1, "Which branch should I target?");
    assert.isTrue(yield* leadQuestionOpen(worker));
    assert.isFalse(yield* leadQuestionOpen(other));
    assert.isFalse(yield* leadQuestionOpen(lead));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an answer in the worker's thread closes it", () =>
  Effect.gen(function* () {
    const { ask, message, leadQuestionOpen } = yield* harness;
    yield* message(worker, 0, "Your task: fix the build.", { createdBy: "user" });
    yield* ask(worker, 1, "Which branch should I target?");
    assert.isTrue(yield* leadQuestionOpen(worker));

    yield* message(worker, 2, "Target main.");
    assert.isFalse(yield* leadQuestionOpen(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a notification in the worker's thread does not close it", () =>
  Effect.gen(function* () {
    const { ask, message, leadQuestionOpen } = yield* harness;
    yield* ask(worker, 1, "Which branch should I target?");
    yield* message(worker, 2, "A worker finished.", {
      notification: {
        source: { kind: "group_worker", workerThreadIds: [other] },
        outcome: "completed",
        summary: "A worker finished.",
      },
    });
    assert.isTrue(yield* leadQuestionOpen(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "assistant output more than a minute after the ask closes it, and within a minute does not",
  () =>
    Effect.gen(function* () {
      const { ask, message, leadQuestionOpen } = yield* harness;
      yield* ask(worker, 1, "Opened the pull request, may I merge it?");
      yield* message(worker, 1.5, "Asked the lead; waiting.", { role: "assistant" });
      yield* message(worker, 2, "Still waiting on the lead.", { role: "assistant" });
      assert.isTrue(yield* leadQuestionOpen(worker));

      yield* message(worker, 2.05, "Checks are green, migrated 14 files.", { role: "assistant" });
      assert.isFalse(yield* leadQuestionOpen(worker));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a later asker joining the lead's message does not reopen an answered question", () =>
  Effect.gen(function* () {
    const { message, leadQuestionOpen } = yield* harness;
    const messageId = MessageId.make("message:lead-question:merged");
    const merged = (
      groupQuestions: OrchestrationV2ConversationMessage["groupQuestions"],
      minutes: number,
    ) =>
      message(lead, 1, "Questions from the group.", {
        id: messageId,
        senderThreadId: worker,
        groupQuestions,
        updatedAt: at(minutes),
      });
    const workerQuestion = {
      threadId: worker,
      text: "Which branch should I target?",
      askedAt: DateTime.formatIso(at(1)),
    };
    yield* merged([workerQuestion], 1);
    yield* message(worker, 2, "Use main.", { createdBy: "user", creationSource: "web" });
    assert.isFalse(yield* leadQuestionOpen(worker));

    yield* merged(
      [
        workerQuestion,
        { threadId: other, text: "May I drop the old index?", askedAt: DateTime.formatIso(at(5)) },
      ],
      5,
    );
    assert.isFalse(yield* leadQuestionOpen(worker));
    assert.isTrue(yield* leadQuestionOpen(other));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a thread that never asked has no lead question field", () =>
  Effect.gen(function* () {
    const { store, message, leadQuestionOpen } = yield* harness;
    yield* message(lead, 1, "The parser is done; tests pass.", { senderThreadId: worker });
    yield* message(worker, 2, "Working on it.", { role: "assistant" });
    assert.isFalse(yield* leadQuestionOpen(worker));
    assert.isUndefined((yield* store.getThread(worker)).leadQuestionAskedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a thread upsert keeps the stored ask time", () =>
  Effect.gen(function* () {
    const { store, eventId, threadPayload, ask, leadQuestionOpen } = yield* harness;
    yield* ask(worker, 3, "Which branch should I target?");
    // An older ask in a rewritten message never moves the stored time back.
    yield* ask(worker, 1, "Which branch should I target?");
    assert.equal((yield* store.getThread(worker)).leadQuestionAskedAt, DateTime.formatIso(at(3)));

    yield* store.apply({
      id: eventId(),
      type: "thread.metadata-updated",
      threadId: worker,
      occurredAt: at(4),
      payload: { ...threadPayload(worker, lead), title: "Renamed worker", updatedAt: at(4) },
    });
    const thread = yield* store.getThread(worker);
    assert.equal(thread.title, "Renamed worker");
    assert.equal(thread.leadQuestionAskedAt, DateTime.formatIso(at(3)));
    assert.isTrue(yield* leadQuestionOpen(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a discarded question is not open on the shell", () =>
  Effect.gen(function* () {
    const { ask, discard, leadQuestionOpen } = yield* harness;
    yield* ask(worker, 1, "Which branch should I target?");
    yield* ask(other, 1, "May I drop the old index?");
    assert.isTrue(yield* leadQuestionOpen(worker));

    yield* discard(worker, 2, 1);
    assert.isFalse(yield* leadQuestionOpen(worker));
    assert.isTrue(yield* leadQuestionOpen(other));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("asking again after a discard is open again", () =>
  Effect.gen(function* () {
    const { ask, discard, leadQuestionOpen } = yield* harness;
    yield* ask(worker, 1, "Which branch should I target?");
    yield* discard(worker, 2, 1);
    assert.isFalse(yield* leadQuestionOpen(worker));

    yield* ask(worker, 3, "Which branch should I target now?");
    assert.isTrue(yield* leadQuestionOpen(worker));
    // A late discard of the older ask does not close the newer one.
    yield* discard(worker, 3.5, 1);
    assert.isTrue(yield* leadQuestionOpen(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a worker detached from its group has no open lead question", () =>
  Effect.gen(function* () {
    const { store, eventId, ask, leadQuestionOpen } = yield* harness;
    yield* ask(worker, 1, "Which branch should I target?");
    assert.isTrue(yield* leadQuestionOpen(worker));

    yield* store.apply({
      id: eventId(),
      type: "thread.group-detached",
      threadId: worker,
      occurredAt: at(2),
      payload: {
        ...(yield* store.getThread(worker)),
        groupParentThreadId: null,
        groupOrderKey: null,
        groupLaunchedByThreadId: null,
        updatedAt: at(2),
      },
    });
    assert.equal((yield* store.getThread(worker)).leadQuestionAskedAt, DateTime.formatIso(at(1)));
    assert.isFalse(yield* leadQuestionOpen(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a thread upsert keeps the discard time", () =>
  Effect.gen(function* () {
    const { store, eventId, threadPayload, ask, discard, leadQuestionOpen } = yield* harness;
    yield* ask(worker, 1, "Which branch should I target?");
    yield* discard(worker, 2, 1);
    const discardedAt = DateTime.formatIso(at(1));
    assert.equal((yield* store.getThread(worker)).leadQuestionDiscardedAt, discardedAt);

    // An upsert built from the stored thread carries it along.
    yield* store.apply({
      id: eventId(),
      type: "thread.metadata-updated",
      threadId: worker,
      occurredAt: at(3),
      payload: { ...(yield* store.getThread(worker)), title: "Renamed worker", updatedAt: at(3) },
    });
    // One built from a read taken before the discard keeps it too.
    yield* store.apply({
      id: eventId(),
      type: "thread.metadata-updated",
      threadId: worker,
      occurredAt: at(4),
      payload: { ...threadPayload(worker, lead), title: "Renamed again", updatedAt: at(4) },
    });
    const thread = yield* store.getThread(worker);
    assert.equal(thread.title, "Renamed again");
    assert.equal(thread.leadQuestionAskedAt, discardedAt);
    assert.equal(thread.leadQuestionDiscardedAt, discardedAt);
    assert.isFalse(yield* leadQuestionOpen(worker));
  }).pipe(Effect.provide(layerTest)),
);

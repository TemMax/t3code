import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
const driver = ProviderDriverKind.make("codex");
const start = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const at = (minutes: number) => DateTime.add(start, { minutes });

const lead = ThreadId.make("thread:questions-lead");
const worker = ThreadId.make("thread:questions-worker");
const other = ThreadId.make("thread:questions-other");

const harness = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  let eventCount = 0;
  const eventId = () => EventId.make(`event:questions:${++eventCount}`);
  const createThread = (threadId: ThreadId, parentThreadId: ThreadId | null) =>
    store.apply({
      id: eventId(),
      type: "thread.created",
      threadId,
      occurredAt: start,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:questions"),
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
      },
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
        id: MessageId.make(`message:questions:${eventCount}`),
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
  const fromWorker = (sender: ThreadId, minutes: number, text: string) =>
    message(lead, minutes, text, {
      senderThreadId: sender,
      groupQuestions: [{ threadId: sender, text }],
    });
  const userQuestion = (threadId: ThreadId, name: string, minutes: number, question: string) =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make(`request:questions:${name}`);
      const nodeId = NodeId.make(`node:questions:${name}`);
      yield* store.apply({
        id: eventId(),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: at(minutes),
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: at(minutes),
          resolvedAt: null,
        },
      });
      yield* store.apply({
        id: eventId(),
        type: "turn-item.updated",
        threadId,
        nodeId,
        occurredAt: at(minutes),
        payload: {
          id: TurnItemId.make(`item:questions:${name}`),
          type: "user_input_request",
          threadId,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: minutes,
          status: "waiting",
          title: null,
          startedAt: at(minutes),
          completedAt: null,
          updatedAt: at(minutes),
          requestId,
          responseMode: "message",
          questions: [{ id: "q", header: "Question", question, options: [] }],
        },
      });
    });
  const questions = (memberIds: ReadonlyArray<ThreadId> = [worker, other]) =>
    store.listGroupQuestions(lead, memberIds);
  let runCount = 0;
  // The lead's turn that carries a worker's question, left in the given state.
  const askInTurn = (
    sender: ThreadId,
    minutes: number,
    text: string,
    status: "cancelled" | "interrupted",
    started: boolean,
  ) =>
    Effect.gen(function* () {
      const ordinal = ++runCount;
      const runId = RunId.make(`run:questions-turn-${ordinal}`);
      const userMessageId = MessageId.make(`message:questions-turn-${ordinal}`);
      yield* message(lead, minutes, text, {
        id: userMessageId,
        runId,
        senderThreadId: sender,
        groupQuestions: [{ threadId: sender, text, askedAt: DateTime.formatIso(at(minutes)) }],
      });
      yield* store.apply({
        id: eventId(),
        type: "run.created",
        threadId: lead,
        occurredAt: at(minutes),
        payload: {
          id: runId,
          threadId: lead,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: at(minutes),
          startedAt: started ? at(minutes) : null,
          completedAt: at(minutes),
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    });
  yield* createThread(lead, null);
  yield* createThread(worker, lead);
  yield* createThread(other, lead);
  return { store, eventId, message, fromWorker, userQuestion, questions, askInTurn };
});

it.effect("returns a worker's blocking message to its lead as an open question", () =>
  Effect.gen(function* () {
    const { fromWorker, questions } = yield* harness;
    yield* fromWorker(worker, 1, "Should I keep the old API?");
    yield* fromWorker(worker, 2, "  Which branch should I target?  ");

    const found = yield* questions();
    assert.deepEqual([...found.keys()], [worker]);
    assert.deepEqual(found.get(worker), {
      askedOf: "lead",
      text: "Which branch should I target?",
      askedAt: at(2),
    });
    assert.equal((yield* questions([])).size, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("closes the question when a later message reaches the worker", () =>
  Effect.gen(function* () {
    const { fromWorker, message, questions } = yield* harness;
    yield* fromWorker(worker, 1, "Which branch should I target?");
    yield* message(worker, 0, "Your task: fix the build.", { createdBy: "user" });
    yield* message(worker, 2, "A worker finished.", {
      notification: {
        source: { kind: "group_worker", workerThreadIds: [other] },
        outcome: "completed",
        summary: "A worker finished.",
      },
    });
    assert.equal((yield* questions()).get(worker)?.text, "Which branch should I target?");

    yield* message(worker, 3, "Target main.");
    assert.isFalse((yield* questions()).has(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a worker that kept working after its message has no open question", () =>
  Effect.gen(function* () {
    const { fromWorker, message, questions } = yield* harness;
    yield* fromWorker(worker, 1, "Opened the pull request, checks are running.");
    yield* message(worker, 1.5, "Asked the lead; waiting.", { role: "assistant" });
    assert.isTrue((yield* questions()).has(worker));

    yield* message(worker, 4, "Checks are green, migrated 14 files.", { role: "assistant" });
    assert.isFalse((yield* questions()).has(worker));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores notifications and completions", () =>
  Effect.gen(function* () {
    const { message, questions } = yield* harness;
    yield* message(lead, 1, "Worker report", {
      senderThreadId: worker,
      groupQuestions: [{ threadId: worker, text: "Worker report" }],
      notification: {
        source: { kind: "group_worker", workerThreadIds: [worker] },
        outcome: "completed",
        summary: "The worker finished.",
      },
    });
    yield* message(lead, 2, "Delegated result", {
      senderThreadId: other,
      groupQuestions: [{ threadId: other, text: "Delegated result" }],
      delegatedCompletion: {
        parentRunId: RunId.make("run:questions-lead"),
        generation: 1,
        taskIds: [],
      },
    });
    assert.equal((yield* questions()).size, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("returns the pending user_input question text", () =>
  Effect.gen(function* () {
    const { fromWorker, userQuestion, questions } = yield* harness;
    yield* fromWorker(worker, 1, "Which branch should I target?");
    yield* userQuestion(worker, "older", 2, "Run the migration?");
    yield* userQuestion(worker, "newer", 3, "Deploy to staging?");
    yield* fromWorker(other, 4, "Can I delete the fixture?");

    const found = yield* questions();
    assert.deepEqual(found.get(worker), {
      askedOf: "user",
      text: "Deploy to staging?",
      askedAt: at(3),
    });
    assert.equal(found.get(other)?.askedOf, "lead");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a blank question is no question", () =>
  Effect.gen(function* () {
    const { fromWorker, questions } = yield* harness;
    yield* fromWorker(worker, 1, "Which branch should I target?");
    yield* fromWorker(worker, 2, " \n\t ");
    assert.equal((yield* questions()).size, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a queued message without the question mark is no question", () =>
  Effect.gen(function* () {
    const { message, questions } = yield* harness;
    yield* message(lead, 1, "The parser is done; tests pass.", { senderThreadId: worker });
    assert.equal((yield* questions()).size, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a later asker joining does not reopen an answered question", () =>
  Effect.gen(function* () {
    const { message, questions } = yield* harness;
    yield* message(lead, 1, "Questions from 2 workers.", {
      senderThreadId: worker,
      groupQuestions: [
        {
          threadId: worker,
          text: "Which branch should I target?",
          askedAt: DateTime.formatIso(at(1)),
        },
        { threadId: other, text: "May I drop the old index?", askedAt: DateTime.formatIso(at(5)) },
      ],
      updatedAt: at(5),
    });
    yield* message(worker, 2, "Use main.", { createdBy: "user", creationSource: "web" });

    const found = yield* questions();
    assert.isUndefined(found.get(worker));
    assert.deepEqual(found.get(other), {
      askedOf: "lead",
      text: "May I drop the old index?",
      askedAt: at(5),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads each asker's own text from a merged question message", () =>
  Effect.gen(function* () {
    const { message, questions } = yield* harness;
    yield* message(
      lead,
      1,
      [
        `Question from "worker" (threadId ${worker}):\nWhich branch should I target?`,
        `Question from "other" (threadId ${other}):\n  May I drop the old index?  `,
      ].join("\n\n"),
      {
        senderThreadId: worker,
        groupQuestions: [
          {
            threadId: worker,
            text: "Which branch should I target?",
            askedAt: DateTime.formatIso(at(1)),
          },
          {
            threadId: other,
            text: "  May I drop the old index?  ",
            askedAt: DateTime.formatIso(at(2)),
          },
        ],
        updatedAt: at(2),
      },
    );

    const found = yield* questions();
    assert.deepEqual(found.get(worker), {
      askedOf: "lead",
      text: "Which branch should I target?",
      askedAt: at(1),
    });
    assert.deepEqual(found.get(other), {
      askedOf: "lead",
      text: "May I drop the old index?",
      askedAt: at(2),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a question whose queued turn was cancelled is not listed", () =>
  Effect.gen(function* () {
    const { askInTurn, questions } = yield* harness;
    yield* askInTurn(worker, 1, "Which branch should I target?", "cancelled", false);
    yield* askInTurn(other, 2, "May I drop the old index?", "interrupted", true);

    const found = yield* questions();
    assert.isFalse(found.has(worker));
    assert.equal(found.get(other)?.text, "May I drop the old index?");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a question whose turn started and was stopped stays listed", () =>
  Effect.gen(function* () {
    const { askInTurn, questions } = yield* harness;
    yield* askInTurn(worker, 1, "Which branch should I target?", "cancelled", true);

    assert.deepEqual((yield* questions()).get(worker), {
      askedOf: "lead",
      text: "Which branch should I target?",
      askedAt: at(1),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a discarded latest question does not bring back an older one", () =>
  Effect.gen(function* () {
    const { askInTurn, fromWorker, questions } = yield* harness;
    yield* fromWorker(worker, 1, "Should I keep the old API?");
    yield* askInTurn(worker, 2, "Which branch should I target?", "cancelled", false);
    assert.isFalse((yield* questions()).has(worker));

    // A newer ask by the same worker is open again.
    yield* fromWorker(worker, 3, "May I vendor the parser?");
    assert.equal((yield* questions()).get(worker)?.text, "May I vendor the parser?");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "lists a running wait call and one that returned after the given time, not an older one",
  () =>
    Effect.gen(function* () {
      const { store, eventId } = yield* harness;
      const runId = RunId.make("run:questions-lead");
      const nodeId = NodeId.make("node:questions-lead");
      const toolCall = (
        name: string,
        minutes: number,
        status: "running" | "completed",
        toolName: string,
        input: unknown,
        output?: unknown,
      ) =>
        store.apply({
          id: eventId(),
          type: "turn-item.updated",
          threadId: lead,
          runId,
          nodeId,
          driver,
          occurredAt: at(minutes),
          payload: {
            id: TurnItemId.make(`item:questions:${name}`),
            type: "dynamic_tool",
            threadId: lead,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: minutes,
            status,
            title: null,
            startedAt: at(minutes),
            completedAt: status === "completed" ? at(minutes) : null,
            updatedAt: at(minutes),
            toolName,
            input,
            ...(output === undefined ? {} : { output }),
          },
        });
      yield* toolCall("old-wait", 1, "completed", "t3_thread_wait", { threadId: other });
      const returned = { runId: "run:questions-worker", status: "completed", timedOut: false };
      yield* toolCall(
        "recent-wait",
        5,
        "completed",
        "mcp__t3-code__t3_thread_wait",
        { threadId: worker, runId: "run:questions-worker" },
        { content: JSON.stringify(returned), structuredContent: returned },
      );
      yield* toolCall(
        "running-wait",
        2,
        "running",
        "t3_thread_wait",
        JSON.stringify({ threadId: other }),
      );
      yield* toolCall("other-tool", 6, "completed", "t3_thread_read", { threadId: worker });
      yield* toolCall("no-target", 7, "running", "t3_thread_wait", {});

      const calls = yield* store.listThreadWaitCalls(lead, at(4));
      assert.deepEqual(calls, [
        {
          targetThreadId: other,
          targetRunId: null,
          active: true,
          completed: false,
          returned: null,
          updatedAt: at(2),
        },
        {
          targetThreadId: worker,
          targetRunId: RunId.make("run:questions-worker"),
          active: false,
          completed: true,
          returned: { runId: "run:questions-worker", timedOut: false },
          updatedAt: at(5),
        },
      ]);

      // Other providers store the result as text, as MCP content, or not at all.
      const timedOut = { runId: "run:a", timedOut: true, resultRun: { runId: "run:b" } };
      yield* toolCall(
        "text",
        9,
        "completed",
        "t3_thread_wait",
        { threadId: worker },
        [JSON.stringify(timedOut)][0],
      );
      yield* toolCall(
        "content",
        10,
        "completed",
        "t3_thread_wait",
        { threadId: worker },
        { content: [{ type: "text", text: JSON.stringify(timedOut) }] },
      );
      yield* toolCall("plain", 11, "completed", "t3_thread_wait", { threadId: worker }, timedOut);
      yield* toolCall("none", 12, "completed", "t3_thread_wait", { threadId: worker });
      assert.deepEqual(
        (yield* store.listThreadWaitCalls(lead, at(9))).map(
          (call) => call.completed && call.returned,
        ),
        [
          false,
          { runId: "run:b", timedOut: true },
          { runId: "run:b", timedOut: true },
          { runId: "run:b", timedOut: true },
          false,
        ],
      );

      // The lead's run ended and left the wait running: it no longer counts as a wait in flight.
      yield* store.apply({
        id: eventId(),
        type: "run.created",
        threadId: lead,
        occurredAt: at(8),
        payload: {
          id: runId,
          threadId: lead,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:questions:lead-run"),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "interrupted",
          requestedAt: start,
          startedAt: start,
          completedAt: at(8),
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      assert.deepEqual(
        (yield* store.listThreadWaitCalls(lead, at(4))).map((call) => call.active),
        [false, false, false, false, false, false],
      );
    }).pipe(Effect.provide(layerTest)),
);

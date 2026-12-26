import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as McpServer from "effect/ai/McpServer";

import { agentThreadsHarness, refusal } from "./AgentThreads.testkit.ts";

const NOTES_HEADER = "Notes from other agents since your last turn";

describe("agent notes", () => {
  it.live("a worker's note reaches the lead's next prompt once", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "agent-notes-once");
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const workerThread = h.thread("worker");
        yield* h.create("lead");
        yield* h.create("worker", lead);
        yield* h.startTurn(workerThread, "Find the slow query.");

        const noteText = "The slow query is the unindexed join on orders.";
        const sent = yield* h.invokeAs(workerThread, "t3_thread_send", {
          threadId: lead,
          message: noteText,
        });
        assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
        assert.deepInclude(sent.structuredContent, { threadId: lead, delivery: "noted" });
        yield* h.worker.drain();

        assert.deepEqual(yield* h.runs(lead), []);
        assert.equal(yield* h.pendingNoteCount(lead), 1);
        const { notes } = yield* h.orchestrator.getThreadNotes({ threadId: lead });
        assert.deepEqual(
          notes.map((note) => [note.senderThreadId, note.text, note.deliveredRunId ?? null]),
          [[workerThread, noteText, null]],
        );

        const first = yield* h.startTurn(lead, "What did the worker find?");
        const [firstPrompt] = h.prompts(lead);
        assert.include(firstPrompt, NOTES_HEADER);
        assert.include(firstPrompt, noteText);
        yield* h.worker.drain();

        assert.equal(yield* h.pendingNoteCount(lead), 0);
        const noteItems = (yield* h.orchestrator.getThreadProjection(lead)).turnItems.filter(
          (item) => item.type === "notification" && item.source.kind === "agent_notes",
        );
        assert.deepEqual(
          noteItems.map((item) => item.runId),
          [first.turn.runId],
        );

        yield* h.endTurn(lead);
        yield* h.startTurn(lead, "Anything else?");
        const leadPrompts = h.prompts(lead);
        assert.lengthOf(leadPrompts, 2);
        assert.notInclude(leadPrompts[1], NOTES_HEADER);
        assert.notInclude(leadPrompts[1], noteText);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a blocked worker still starts a lead turn", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "agent-notes-queue");
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const workerThread = h.thread("worker");
        yield* h.create("lead");
        yield* h.create("worker", lead);
        yield* h.startTurn(workerThread, "Migrate the schema.");

        const sent = yield* h.invokeAs(workerThread, "t3_thread_send", {
          threadId: lead,
          message: "Blocked: the migration needs a decision on the old column.",
          mode: "queue",
          clientRequestId: "agent-notes-queue-1",
        });
        assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
        assert.notDeepInclude(sent.structuredContent, { delivery: "noted" });
        yield* h.worker.drain();

        assert.lengthOf(yield* h.runs(lead), 1);
        assert.notEqual(yield* h.pendingNoteCount(lead), 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("the group report still wakes the lead once", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "agent-notes-report");
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const first = h.thread("first");
        const second = h.thread("second");
        yield* h.create("lead");
        yield* h.create("first", lead);
        yield* h.create("second", lead);
        yield* h.startTurn(first, "Write the parser.");
        yield* h.startTurn(second, "Write the printer.");

        const firstNote = "Parser grammar settled on PEG.";
        const secondNote = "Printer keeps comments.";
        for (const [from, text] of [
          [first, firstNote],
          [second, secondNote],
        ] as const) {
          const sent = yield* h.invokeAs(from, "t3_thread_send", { threadId: lead, message: text });
          assert.deepInclude(sent.structuredContent, { delivery: "noted" });
        }
        yield* h.worker.drain();
        assert.deepEqual(yield* h.runs(lead), []);
        assert.equal(yield* h.pendingNoteCount(lead), 2);

        yield* h.reactor.handle(yield* h.endTurn(first));
        assert.deepEqual(yield* h.runs(lead), []);
        const running = yield* h.orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.threadId === lead &&
              event.type === "provider-turn.updated" &&
              event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* h.reactor.handle(yield* h.endTurn(second));
        yield* h.worker.drain();
        assert.isTrue(Option.isSome(yield* Fiber.join(running)));
        yield* h.worker.drain();

        const leadRuns = yield* h.runs(lead);
        assert.lengthOf(leadRuns, 1);
        const report = (yield* h.orchestrator.getThreadProjection(lead)).messages.find(
          (message) => message.id === leadRuns[0]?.userMessageId,
        );
        assert.equal(report?.notification?.source.kind, "group_worker");
        const leadPrompts = h.prompts(lead);
        assert.lengthOf(leadPrompts, 1);
        assert.include(leadPrompts[0], NOTES_HEADER);
        assert.include(leadPrompts[0], firstNote);
        assert.include(leadPrompts[0], secondNote);
        assert.equal(yield* h.pendingNoteCount(lead), 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a worker's ask starts a lead turn and is its open question", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "agent-notes-ask");
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const workerThread = h.thread("worker");
        yield* h.create("lead");
        yield* h.create("worker", lead);
        yield* h.startTurn(workerThread, "Migrate the schema.");

        const question = "Should the migration keep the old column?";
        const sent = yield* h.invokeAs(workerThread, "t3_thread_send", {
          threadId: lead,
          message: question,
          mode: "ask",
        });
        assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
        assert.deepInclude(sent.structuredContent, { threadId: lead, delivery: "started" });
        yield* h.worker.drain();

        const leadRuns = yield* h.runs(lead);
        assert.lengthOf(leadRuns, 1);
        const message = (yield* h.orchestrator.getThreadProjection(lead)).messages.find(
          (candidate) => candidate.id === leadRuns[0]?.userMessageId,
        );
        assert.deepInclude(sent.structuredContent, {
          messageId: message?.id,
          runId: leadRuns[0]?.id,
        });
        assert.deepEqual(
          message?.groupQuestions?.map(({ threadId, text }) => ({ threadId, text })),
          [{ threadId: workerThread, text: question }],
        );
        const open = (yield* h.groupQuestions(lead, [workerThread])).get(workerThread);
        assert.equal(open?.askedOf, "lead");
        assert.equal(open?.text, question);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("ask from outside a group is refused", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(
        McpServer.McpServer,
        "agent-notes-ask-outside",
      );
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const workerThread = h.thread("worker");
        const sibling = h.thread("sibling");
        yield* h.create("lead");
        yield* h.create("worker", lead);
        yield* h.create("sibling", lead);
        yield* h.startTurn(lead, "Plan the work.");
        yield* h.startTurn(workerThread, "Migrate the schema.");

        for (const [from, to] of [
          [lead, workerThread],
          [workerThread, sibling],
        ] as const) {
          const sent = yield* h.invokeAs(from, "t3_thread_send", {
            threadId: to,
            message: "Which column should go?",
            mode: "ask",
          });
          assert.deepInclude(refusal(sent), {
            code: "invalid_request",
            message: 'mode "ask" is a group worker\'s question to its own lead. Use mode "queue".',
          });
        }
        const refusedWithFreshContext = yield* h.invokeAs(workerThread, "t3_thread_send", {
          threadId: lead,
          message: "Which column should go?",
          mode: "ask",
          freshContext: true,
        });
        assert.equal(refusal(refusedWithFreshContext)?.code, "invalid_request");
        yield* h.worker.drain();

        assert.lengthOf(yield* h.runs(lead), 1);
        assert.lengthOf(yield* h.runs(workerThread), 1);
        assert.deepEqual(yield* h.runs(sibling), []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a second worker's ask returns the first question's run", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(
        McpServer.McpServer,
        "agent-notes-ask-merge",
      );
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const first = h.thread("first");
        const second = h.thread("second");
        yield* h.create("lead");
        yield* h.create("first", lead);
        yield* h.create("second", lead);
        yield* h.startTurn(lead, "Plan the work.");
        yield* h.startTurn(first, "Write the parser.");
        yield* h.startTurn(second, "Write the printer.");

        const asked = yield* h.invokeAs(first, "t3_thread_send", {
          threadId: lead,
          message: "PEG or hand-written parser?",
          mode: "ask",
        });
        assert.notEqual(asked.isError, true, JSON.stringify(asked.content));
        assert.deepInclude(asked.structuredContent, { delivery: "queued" });
        const joined = yield* h.invokeAs(second, "t3_thread_send", {
          threadId: lead,
          message: "Keep comments in the output?",
          mode: "ask",
        });
        assert.notEqual(joined.isError, true, JSON.stringify(joined.content));
        const { messageId, runId } = asked.structuredContent as {
          readonly messageId: string;
          readonly runId: string;
        };
        assert.deepInclude(joined.structuredContent, {
          threadId: lead,
          messageId,
          runId,
          status: "queued",
          delivery: "queued",
        });
        yield* h.worker.drain();

        const leadRuns = yield* h.runs(lead);
        assert.deepEqual(
          leadRuns.map((run) => [run.id === runId, run.status]),
          [
            [false, "running"],
            [true, "queued"],
          ],
        );
        const questions = yield* h.groupQuestions(lead, [first, second]);
        assert.equal(questions.get(first)?.text, "PEG or hand-written parser?");
        assert.equal(questions.get(second)?.text, "Keep comments in the output?");
      }).pipe(Effect.provide(layer));
    }),
  );
});

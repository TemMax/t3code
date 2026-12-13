import { assert, describe, it } from "@effect/vitest";
import { EventId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
    );
  });

  it.effect(
    "closes an asker's question once when recovery cancels the lead's question turn",
    () => {
      const lead = Thread.ref("recovery-question-lead");
      const asker = Thread.ref("recovery-question-asker");
      const closed = Thread.ref("recovery-question-closed");
      let askedAt: string | undefined;
      const closesOnce = (threadId: typeof lead) =>
        Story.events(threadId, (events) => {
          const closes = events.filter(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.payload.leadQuestionDiscardedAt !== undefined,
          );
          assert.lengthOf(closes, 1);
        });
      return story(
        Story.when(Thread.create(lead)),
        Story.when(Thread.create(asker, { lead }), Thread.create(closed, { lead })),
        Story.when(Thread.send(lead, "Plan the work.")),
        Story.turnStarts(lead),
        Story.advance("1 minute"),
        Story.when(
          Thread.ask(lead, asker, "Which branch?"),
          Thread.ask(lead, closed, "May I merge?"),
        ),
        Story.emit(Provider.turnCompleted(lead)),
        Story.call(Provider.startTurn, {
          threadId: lead,
          text: /Which branch\?[\s\S]*May I merge\?/,
        }),

        // One asker's question is already closed, so recovery has nothing to write for it.
        Story.perform("close one question early", ({ eventSink, projections }) =>
          Effect.gen(function* () {
            const thread = yield* projections.getThread(closed);
            askedAt = thread.leadQuestionAskedAt;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("event:recovery-question-closed"),
                  type: "thread.metadata-updated",
                  threadId: closed,
                  occurredAt: thread.updatedAt,
                  payload: { ...thread, leadQuestionDiscardedAt: thread.leadQuestionAskedAt },
                },
              ],
            });
          }),
        ),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.reconcile("startup"),
        Story.runs(lead, ["completed", "cancelled"]),
        Story.projection(lead, ({ runs }) => assert.isNull(runs[1]?.startedAt)),
        Story.projection(asker, ({ thread }) => {
          assert.isDefined(askedAt);
          assert.equal(thread.leadQuestionDiscardedAt, thread.leadQuestionAskedAt);
        }),
        Story.shell(asker, (shell) => assert.isUndefined(shell.leadQuestionOpen)),
        Story.projection(closed, ({ thread }) => {
          assert.equal(thread.leadQuestionDiscardedAt, askedAt);
        }),
        closesOnce(asker),
        closesOnce(closed),
      );
    },
  );
});

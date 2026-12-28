import { assert, it } from "@effect/vitest";
import { EventId, MessageId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { GroupReview, GroupReviewVersion } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpGroupReviewResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as McpServer from "effect/ai/McpServer";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { ReviewVersionUnavailable } from "../orchestration-v2/GroupReviewSource.ts";
import { agentThreadsHarness, modelSelection, refusal } from "./AgentThreads.testkit.ts";

const decodeReview = Schema.decodeUnknownEffect(OrchestratorMcpGroupReviewResult);
const decodeThreads = Schema.decodeUnknownEffect(OrchestratorMcpCreateThreadsResult);
const pr = { host: "github.com", repository: "team/app", number: 42 };
const url = "https://github.com/team/app/pull/42";
const brief = "Keep the selected filter after a restart.";
const reviewers = [{ providerInstanceId: modelSelection.instanceId, model: modelSelection.model }];
const initial: GroupReviewVersion = {
  ...pr,
  url,
  headSha: "a".repeat(40),
  baseBranch: "main",
  mergeBase: "b".repeat(40),
  checks: "passing",
};

it.live(
  "routes one correction to a fresh reviewer and delivers one version-bound result to the lead",
  () =>
    Effect.gen(function* () {
      let current = initial;
      const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "group-review", {
        reviewSource: {
          read: () => Effect.succeed(current),
          diff: (_worker, version, reviewed) =>
            Effect.succeed({
              text: `patch of ${version.headSha}`,
              ...(reviewed ? { since: reviewed.headSha } : {}),
            }),
        },
      });
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const author = h.thread("author");
        yield* h.create("lead");
        yield* h.create("author", lead);
        yield* h.orchestrator.dispatch({
          type: "thread.pull-request.link",
          threadId: author,
          commandId: h.commandId("link"),
          ...pr,
          url,
          source: "agent",
        });
        const review = (thread: ThreadId, action: string, fields: Record<string, unknown> = {}) =>
          Effect.gen(function* () {
            const answer = yield* h.invokeAs(thread, "t3_group_review", { action, ...fields });
            assert.notEqual(answer.isError, true, JSON.stringify(answer.content));
            return yield* decodeReview(answer.structuredContent);
          });
        const reports = h.projections
          .getThreadRecords(lead, ["messages"], { groupWorkerNotificationsOnly: true })
          .pipe(
            Effect.map(({ messages }) =>
              messages.filter((m) => m.notification?.source.kind === "group_worker"),
            ),
          );
        yield* h.startTurn(lead, "Assign independent review.");
        const assign = yield* review(lead, "assign", {
          workerThreadId: author,
          brief,
          reviewers,
          skills: ["csv-rules"],
        });
        assert.equal(assign.status, "assigned");
        yield* h.startTurn(author, "Implement.");
        assert.include(h.prompts(author)[0], "t3_group_review");
        const runReview = (clean: boolean) =>
          Effect.gen(function* () {
            const submission = yield* review(author, "submit", { url });
            assert.equal(submission.status, "reviewing");
            assert.deepEqual(yield* review(author, "submit", { url }), submission);
            const job = (yield* h.projections.getThread(author)).groupReview!.jobs[0]!;
            const child = job.threadId;
            const running = yield* h.providerTurnRunning(child);
            yield* h.untilRunning(child, running);
            assert.include(h.prompts(child)[0], brief);
            assert.include(h.prompts(child)[0], current.headSha);
            if (clean) assert.include(h.prompts(child)[0], "lost on restart");
            // The reviewer starts from the patch, which stays out of the worker's own thread.
            const tag = `diff-${current.headSha}`;
            assert.include(h.prompts(child)[0], `<${tag}>\npatch of ${current.headSha}\n</${tag}>`);
            assert.equal(h.prompts(child)[0]!.includes(`git diff ${initial.headSha}`), clean);
            assert.notInclude(
              JSON.stringify(yield* h.orchestrator.getThreadProjection(author)),
              "patch of",
            );
            assert.deepEqual((yield* h.projections.getThread(child)).leanSession, {
              level: "tools",
              skills: ["csv-rules"],
              reviewer: true,
            });
            yield* h.reactor.handle(yield* h.endTurn(author));
            assert.lengthOf(yield* reports, 0);
            const submitted = yield* h.invokeAs(child, "t3_submit_output", {
              json: JSON.stringify({
                headSha: current.headSha,
                verdict: clean ? "clean" : "changes_requested",
                evidence: "Checked the restore path",
                risks: "",
                findings: clean ? "" : "filter.ts:17 lost on restart",
              }),
            });
            assert.deepEqual(submitted.structuredContent, { runId: job.runId });
            const woken = yield* h.watch(
              (event) => event.type === "run.created" && event.threadId === author,
            );
            const wake = yield* h.providerTurnRunning(author);
            const reviewed = yield* h.watch(
              (event) => event.type === "thread.metadata-updated" && event.threadId === author,
            );
            yield* h.endTurn(child);
            // The verdict goes to the worker first, not straight to the lead.
            yield* h.reactor.handle(yield* Fiber.join(reviewed));
            assert.lengthOf(yield* reports, 0);
            yield* Fiber.join(woken);
            yield* h.untilRunning(author, wake);
            return child;
          });
        const first = yield* runReview(false);
        assert.equal((yield* review(author, "read")).status, "changes_requested");
        current = { ...initial, headSha: "c".repeat(40) };
        const second = yield* runReview(true);
        assert.notEqual(first, second);
        assert.equal((yield* review(author, "read")).status, "ready");
        assert.isDefined(
          refusal(
            yield* h.invokeAs(author, "t3_group_review", {
              action: "accept",
              expectedHeadSha: current.headSha,
            }),
          ),
        );
        const stopped = yield* h.endTurn(author);
        yield* h.reactor.handle(stopped);
        yield* h.reactor.handle(stopped);
        const messages = yield* reports;
        assert.lengthOf(messages, 1);
        assert.include(messages[0]!.text, current.headSha);
        assert.include(messages[0]!.text, "Checked the restore path");
        const board = yield* h.invokeAs(lead, "t3_thread_board", { action: "read", summary: true });
        assert.include(JSON.stringify(board.structuredContent), "review ready");
        assert.include(JSON.stringify(board.structuredContent), '"stage":"in_progress"');
        assert.include(JSON.stringify(board.structuredContent), brief);
        const accept = { workerThreadId: author, expectedHeadSha: current.headSha };
        assert.isDefined(
          refusal(
            yield* h.invokeAs(lead, "t3_group_review", {
              action: "accept",
              ...accept,
              expectedHeadSha: initial.headSha,
            }),
          ),
        );
        current = { ...current, checks: "pending" };
        assert.equal((yield* review(lead, "accept", accept)).status, "waiting_ci");
        current = { ...current, checks: "passing" };
        const accepted = yield* review(lead, "accept", accept);
        assert.equal(accepted.status, "accepted");
        // The lead has read the report, so the answer to its decision does not repeat it.
        assert.isUndefined(accepted.report);
        current = { ...current, headSha: "d".repeat(40) };
        const waited = yield* h.invokeAs(lead, "t3_thread_wait", { threadId: author });
        assert.include(JSON.stringify(waited.structuredContent), "review stale");
        assert.equal((yield* review(lead, "accept", accept)).status, "stale");
        // Read-only modes still show the review.
        const mode = (interactionMode: "plan" | "default") =>
          h.orchestrator.dispatch({
            type: "thread.interaction-mode.set",
            commandId: h.commandId(`mode-${interactionMode}`),
            threadId: lead,
            interactionMode,
          });
        yield* mode("plan");
        assert.equal((yield* review(lead, "read", { workerThreadId: author })).status, "stale");
        yield* mode("default");
      }).pipe(Effect.provide(layer));
    }),
);

it.live(
  "sets the review brief at launch and escalates a dispute while another worker is busy",
  () =>
    Effect.gen(function* () {
      const { layer, use } = yield* agentThreadsHarness(
        McpServer.McpServer,
        "group-review-escalation",
        {
          reviewSource: { read: () => Effect.succeed(initial) },
        },
      );
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        yield* h.create("lead");
        yield* h.startTurn(lead, "Delegate implementation.");
        const launch = yield* h.invokeAs(lead, "create_threads", {
          threads: [{ prompt: brief, reviewers }, { prompt: "Check docs." }],
        });
        assert.notEqual(launch.isError, true, JSON.stringify(launch.content));
        const { threads } = yield* decodeThreads(launch.structuredContent);
        const author = threads[0]!.threadId;
        const other = threads[1]!.threadId;
        const worker = yield* h.projections.getThread(author);
        assert.equal(worker.groupReview?.brief, brief);
        assert.isUndefined((yield* h.projections.getThread(other)).groupReview);
        const running = yield* h.providerTurnRunning(author);
        yield* h.untilRunning(author, running);
        assert.include(h.prompts(author)[0], "t3_group_review");
        const action = (caller: ThreadId, fields: Record<string, unknown>) =>
          h.invokeAs(caller, "t3_group_review", fields);
        assert.isDefined(refusal(yield* action(other, { action: "read", workerThreadId: author })));
        assert.isDefined(refusal(yield* action(author, { action: "assign", brief, reviewers })));
        const reason = "Requirement conflicts with offline use.";
        const dispute = yield* action(author, { action: "dispute", reason });
        assert.deepInclude(dispute.structuredContent, { status: "needs_decision" });
        yield* h.reactor.handle(yield* h.endTurn(author));
        const { messages } = yield* h.projections.getThreadRecords(lead, ["messages"], {
          groupWorkerNotificationsOnly: true,
        });
        assert.lengthOf(messages, 1);
        assert.include(messages[0]!.text, reason);
        assert.deepInclude(
          (yield* action(lead, {
            action: "return",
            workerThreadId: author,
            reason: "Keep offline support.",
          })).structuredContent,
          { status: "returned" },
        );
        assert.deepInclude(
          (yield* action(lead, { action: "disable", workerThreadId: author })).structuredContent,
          { status: "disabled" },
        );
        assert.isUndefined((yield* h.projections.getThread(author)).groupReview);
      }).pipe(Effect.provide(layer));
    }),
);

const effort = (value: string) => [{ id: "effort", value }];

it.live(
  "runs the reviewer the lead chose and keeps a result it submitted before its last run",
  () =>
    Effect.gen(function* () {
      let host: Effect.Effect<GroupReviewVersion, ReviewVersionUnavailable> =
        Effect.succeed(initial);
      const { layer, use } = yield* agentThreadsHarness(
        McpServer.McpServer,
        "group-review-choice",
        {
          reviewSource: { read: () => host },
          models: [
            {
              slug: "reviewer",
              name: "Reviewer",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    type: "select",
                    options: [
                      { id: "low", label: "Low", isDefault: true },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      );
      yield* Effect.gen(function* () {
        const h = yield* use;
        const lead = h.thread("lead");
        const author = h.thread("author");
        yield* h.create("lead");
        yield* h.create("author", lead);
        const chosen = { instanceId: modelSelection.instanceId, model: "reviewer" };
        // The worker runs the same model with options of its own, which are not the lead's choice.
        yield* h.orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: h.commandId("author-model"),
          threadId: author,
          modelSelection: { ...chosen, options: effort("high") },
        });
        yield* h.orchestrator.dispatch({
          type: "thread.pull-request.link",
          threadId: author,
          commandId: h.commandId("link"),
          ...pr,
          url,
          source: "agent",
        });
        yield* h.startTurn(lead, "Assign.");
        const assign = (model: string) =>
          h.invokeAs(lead, "t3_group_review", {
            action: "assign",
            workerThreadId: author,
            brief,
            reviewers: [{ providerInstanceId: chosen.instanceId, model }],
          });
        assert.isDefined(refusal(yield* assign("missing")));
        assert.isUndefined((yield* h.projections.getThread(author)).groupReview);
        const assigned = yield* assign("reviewer");
        assert.notEqual(assigned.isError, true, JSON.stringify(assigned.content));
        yield* h.startTurn(author, "Implement.");
        const submitted = yield* h.invokeAs(author, "t3_group_review", { action: "submit", url });
        assert.notEqual(submitted.isError, true, JSON.stringify(submitted.content));
        const review = (yield* h.projections.getThread(author)).groupReview!;
        const child = review.jobs[0]!.threadId;
        assert.deepEqual(
          (yield* h.projections.getThread(child)).modelSelection,
          review.reviewers[0],
        );
        assert.notDeepEqual(review.reviewers[0]!.options, effort("high"));
        yield* h.untilRunning(child, yield* h.providerTurnRunning(child));
        const verdict = {
          headSha: initial.headSha,
          verdict: "clean",
          evidence: "Ran the tests",
          risks: "",
          findings: "No blocking issues",
        };
        const submit = (value: unknown) =>
          h.invokeAs(child, "t3_submit_output", { json: JSON.stringify(value) });
        assert.equal((yield* submit(verdict)).isError, true);
        assert.notEqual((yield* submit({ ...verdict, findings: "" })).isError, true);
        yield* h.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: h.commandId("follow-up"),
          threadId: child,
          messageId: MessageId.make("message:group-review-choice:follow-up"),
          text: "Also say how long it took.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const again = yield* h.providerTurnRunning(child);
        const dequeued = yield* h.watch(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === child &&
            event.payload.ordinal === 2 &&
            event.payload.status !== "queued",
        );
        yield* h.endTurn(child);
        yield* Fiber.join(dequeued);
        yield* h.untilRunning(child, again);
        yield* h.endTurn(child);
        const { groupReview } = yield* h.projections.getThread(author);
        assert.equal(groupReview?.jobs[0]?.verdict?.verdict, "clean");

        const disputed = yield* h.invokeAs(author, "t3_group_review", {
          action: "dispute",
          reason: "The brief changed.",
        });
        assert.deepInclude(disputed.structuredContent, { status: "needs_decision" });
        const accept = (fields: Record<string, unknown>) =>
          h.invokeAs(lead, "t3_group_review", {
            action: "accept",
            workerThreadId: author,
            expectedHeadSha: initial.headSha,
            ...fields,
          });
        assert.isDefined(refusal(yield* accept({})));
        const reason = "Agreed with the user.";
        const answer = accept({ reason }).pipe(
          Effect.flatMap((result) => decodeReview(result.structuredContent)),
        );
        const stored = h.projections
          .getThread(author)
          .pipe(Effect.map((thread) => thread.groupReview!));
        host = Effect.succeed({ ...initial, headSha: "c".repeat(40) });
        assert.include((yield* answer).reason, "changed after this review");
        assert.isUndefined((yield* stored).decision);
        host = Effect.succeed({ ...initial, checks: "failing" });
        assert.include((yield* answer).reason, "CI fails");
        assert.isUndefined((yield* stored).decision);
        // Nothing would ask the lead again, so its decision holds while CI runs.
        host = Effect.succeed({ ...initial, checks: "pending" });
        assert.equal((yield* answer).status, "waiting_ci");
        host = Effect.succeed(initial);
        const read = yield* h
          .invokeAs(author, "t3_group_review", { action: "read" })
          .pipe(Effect.flatMap((result) => decodeReview(result.structuredContent)));
        assert.equal(read.status, "accepted");
        assert.include(read.report, reason);

        const reopen = (change: Partial<GroupReview>) =>
          Effect.gen(function* () {
            const { decision: _, decidedThrough: __, ...open } = yield* stored;
            const id = h.commandId("reopen");
            yield* h.orchestrator.dispatch({
              type: "thread.group-review.update",
              commandId: id,
              threadId: author,
              leadThreadId: lead,
              expectedRevision: open.revision,
              review: { ...open, ...change, revision: id },
            });
          });
        const [job] = (yield* stored).jobs;
        yield* reopen({ dispute: "Flaky reviewer", jobs: [{ ...job!, verdict: null }] });
        assert.isDefined(refusal(yield* accept({ reason })));
        yield* reopen({ jobs: [job!] });
        host = Effect.fail(
          new ReviewVersionUnavailable({ reason: "merged", headSha: initial.headSha }),
        );
        assert.equal((yield* answer).status, "merged");
        assert.isUndefined((yield* stored).decision);
      }).pipe(Effect.provide(layer));
    }),
);

it.live("a lead whose context was replaced is told its review decisions again", () =>
  Effect.gen(function* () {
    const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "group-review-summary", {
      reviewSource: { read: () => Effect.succeed(initial) },
    });
    yield* Effect.gen(function* () {
      const h = yield* use;
      const lead = h.thread("lead");
      const author = h.thread("author");
      yield* h.create("lead");
      yield* h.create("author", lead);
      const turn = (text: string) =>
        Effect.gen(function* () {
          const { turn } = yield* h.startTurn(lead, text);
          yield* h.endTurn(lead);
          return { prompt: h.prompts(lead).at(-1)!, turn };
        });
      yield* h.startTurn(lead, "Assign.");
      const assigned = yield* h.invokeAs(lead, "t3_group_review", {
        action: "assign",
        workerThreadId: author,
        brief,
        reviewers,
      });
      assert.notEqual(assigned.isError, true, JSON.stringify(assigned.content));
      yield* h.endTurn(lead);
      const told = yield* turn("What next?");
      assert.include(told.prompt, "Review assigned");
      assert.notInclude((yield* turn("And then?")).prompt, "Review assigned");

      const now = yield* DateTime.now;
      const compacted = {
        id: TurnItemId.make("item:group-review-summary:compaction"),
        type: "compaction" as const,
        threadId: lead,
        runId: told.turn.runId,
        nodeId: told.turn.rootNodeId,
        providerThreadId: told.turn.providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 900,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        driver: told.turn.providerThread.driver,
      };
      yield* h.projections.apply({
        id: EventId.make("event:group-review-summary:compaction"),
        type: "turn-item.updated",
        threadId: lead,
        runId: told.turn.runId,
        nodeId: told.turn.rootNodeId,
        driver: told.turn.providerThread.driver,
        occurredAt: now,
        payload: compacted,
      });
      assert.include((yield* turn("Continue.")).prompt, "Review assigned");
      assert.notInclude((yield* turn("Go on.")).prompt, "Review assigned");

      yield* h.startTurn(author, "Implement.");
      yield* h.invokeAs(author, "t3_group_review", { action: "dispute", reason: "Out of scope." });
      assert.equal((yield* turn("/help")).prompt, "/help");
      assert.include((yield* turn("What changed?")).prompt, "needs_decision");
    }).pipe(Effect.provide(layer));
  }),
);

it.live("a commit pushed during the first review replaces its reviewer", () =>
  Effect.gen(function* () {
    let current = initial;
    const startedFrom: Array<string | undefined> = [];
    const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, "group-review-push", {
      reviewSource: {
        read: () => Effect.succeed(current),
        diff: (_worker, _version, reviewed) => {
          startedFrom.push(reviewed?.headSha);
          return Effect.undefined;
        },
      },
    });
    yield* Effect.gen(function* () {
      const h = yield* use;
      const lead = h.thread("lead");
      const author = h.thread("author");
      yield* h.create("lead");
      yield* h.create("author", lead);
      yield* h.orchestrator.dispatch({
        type: "thread.pull-request.link",
        threadId: author,
        commandId: h.commandId("link"),
        ...pr,
        url,
        source: "agent",
      });
      yield* h.startTurn(lead, "Assign.");
      yield* h.invokeAs(lead, "t3_group_review", {
        action: "assign",
        workerThreadId: author,
        brief,
        reviewers,
      });
      yield* h.startTurn(author, "Implement.");
      const submit = Effect.gen(function* () {
        const answer = yield* h.invokeAs(author, "t3_group_review", { action: "submit", url });
        assert.notEqual(answer.isError, true, JSON.stringify(answer.content));
        return (yield* h.projections.getThread(author)).groupReview!;
      });
      const first = yield* submit;
      current = { ...initial, headSha: "c".repeat(40) };
      const second = yield* submit;
      assert.equal(second.round, 2);
      assert.equal(second.version?.headSha, current.headSha);
      assert.lengthOf(second.jobs, 1);
      const [replaced] = yield* h.runs(first.jobs[0]!.threadId);
      assert.equal(replaced?.status, "interrupted");
      const [fresh] = yield* h.runs(second.jobs[0]!.threadId);
      assert.notEqual(fresh?.status, "interrupted");
      // Nobody finished the first commit, so the new reviewer gets the whole change.
      assert.deepEqual(startedFrom, [undefined, undefined]);
    }).pipe(Effect.provide(layer));
  }),
);

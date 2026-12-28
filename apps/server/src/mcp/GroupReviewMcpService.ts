import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GroupReview, OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpGroupReviewInput,
  type OrchestratorMcpGroupReviewResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  CHANGED_SINCE_REVIEW,
  fullyReviewed,
  worthRechecking,
  reviewDiffText,
  reviewPrompt,
  reviewStatus,
  reviewDetails,
  reviewHistory,
  sameVersion,
  refreshedReview,
  nextReviewRound,
  settledByLead,
  stampReview,
} from "../orchestration-v2/GroupReview.ts";
import * as GroupReviewSource from "../orchestration-v2/GroupReviewSource.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  threadPullRequestsOf,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

export class GroupReviewMcpService extends Context.Service<
  GroupReviewMcpService,
  {
    readonly run: (
      scope: McpInvocationContext.McpInvocationScope,
      input: OrchestratorMcpGroupReviewInput,
    ) => Effect.Effect<typeof OrchestratorMcpGroupReviewResult.Type, OrchestratorMcpFailure>;
  }
>()("t3/mcp/GroupReviewMcpService") {}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** What an action changed. The report itself already reached the lead, so only a read repeats it. */
function result(workerThreadId: ThreadId, review: GroupReview | undefined) {
  if (!review) return { workerThreadId, status: "disabled" as const };
  const { status, next } = reviewDetails(review);
  return {
    workerThreadId,
    status,
    next,
    ...(review.version ? { headSha: review.version.headSha } : {}),
  };
}

function readResult(workerThreadId: ThreadId, review: GroupReview | undefined, reason?: string) {
  if (!review) return result(workerThreadId, review);
  return {
    ...result(workerThreadId, review),
    report: reviewDetails(review, { full: true }).report,
    brief: review.brief,
    reviewers: review.reviewers,
    ...(review.skills?.length ? { skills: review.skills } : {}),
    reviewThreadIds: review.jobs.map((job) => job.threadId),
    ...(reason ? { reason } : {}),
  };
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const agents = yield* OrchestratorMcpService.OrchestratorMcpService;
  const source = yield* GroupReviewSource.GroupReviewSource;
  const random = yield* SecureRandom.SecureRandom;
  const load = Effect.fn("GroupReviewMcpService.load")(function* (id: ThreadId) {
    const { thread } = yield* threads
      .getThreadRecords(id, [])
      .pipe(Effect.mapError(OrchestratorMcpService.threadManagementFailure));
    if (thread.archivedAt !== null || thread.deletedAt !== null)
      return yield* invalid("Review requires a live group member.");
    return thread;
  });
  const save = Effect.fn("GroupReviewMcpService.save")(function* (
    worker: OrchestrationV2AppThread,
    review: GroupReview | undefined,
  ) {
    const leadThreadId = worker.groupParentThreadId;
    if (!leadThreadId) return yield* invalid("No group lead.");
    const id = yield* random.uuidV4().pipe(Effect.orDie);
    const updated =
      review && stampReview(worker.groupReview, { ...review, revision: id }, yield* DateTime.now);
    yield* threads
      .dispatch({
        type: "thread.group-review.update",
        commandId: CommandId.make(`group-review:${id}`),
        threadId: worker.id,
        leadThreadId,
        expectedRevision: worker.groupReview?.revision ?? null,
        review: updated ?? null,
      })
      .pipe(Effect.mapError(OrchestratorMcpService.threadManagementFailure));
    return result(worker.id, updated);
  });

  /** Rechecks the review with the host and stores what changed. A failed read only shows. */
  const recheck = Effect.fn("GroupReviewMcpService.recheck")(function* (
    worker: OrchestrationV2AppThread,
    review: GroupReview,
  ) {
    const checked = yield* GroupReviewSource.recheckReview(source, worker, review);
    if (checked.unavailable !== undefined) {
      const shown: GroupReview = { ...review, issue: "unverified" };
      return { review, shown, reason: checked.unavailable };
    }
    if (
      reviewStatus(checked.review) !== reviewStatus(review) ||
      checked.review.issue !== review.issue
    )
      yield* save(worker, checked.review);
    return { review: checked.review, shown: checked.review };
  });

  // Reviewers still at work when their assignment ends would spend tokens and wake the worker.
  const cancelReviewers = Effect.fn("GroupReviewMcpService.cancelReviewers")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    worker: OrchestrationV2AppThread,
    review: GroupReview | undefined,
  ) {
    // The worker delegated these tasks, so it is the one that can cancel them.
    const asWorker = { ...scope, thread: { ...scope.thread, threadId: worker.id } };
    yield* Effect.forEach(
      review?.jobs.filter((job) => job.verdict === undefined) ?? [],
      (job) =>
        agents.cancelTask(asWorker, { taskId: job.taskId, reason: "The group review ended." }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("cancelling a group reviewer failed", {
              threadId: worker.id,
              taskId: job.taskId,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const run: GroupReviewMcpService["Service"]["run"] = Effect.fn("GroupReviewMcpService.run")(
    function* (scope, input) {
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_group_review");
      if (
        !scope.capabilities.has("orchestration") ||
        !scope.capabilities.has("pull-requests") ||
        caller.thread.subagent
      )
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Group review requires a group thread with orchestration and PR tools.",
        });
      const self = yield* load(caller.thread.threadId);
      const worker =
        input.workerThreadId === undefined || input.workerThreadId === self.id
          ? self
          : yield* load(input.workerThreadId);
      const isLead = worker.groupParentThreadId === self.id;
      if (!worker.groupParentThreadId || (!isLead && worker.id !== self.id))
        return yield* invalid(
          "Pass workerThreadId: one of your group's workers. Only a worker may leave it out.",
        );
      const review = worker.groupReview;
      if (input.action === "read") {
        if (review && worthRechecking(review)) {
          const { shown, reason } = yield* recheck(worker, review);
          return readResult(worker.id, shown, reason);
        }
        return readResult(worker.id, review);
      }
      const workerAction = input.action === "submit" || input.action === "dispute";
      if (isLead === workerAction)
        return yield* invalid(
          workerAction
            ? "Only the worker may submit or dispute."
            : "Only the worker's lead can do that. Pass workerThreadId.",
        );
      if (input.action === "disable") {
        const disabled = yield* save(worker, undefined);
        yield* cancelReviewers(caller, worker, review);
        return disabled;
      }
      if (input.action === "assign") {
        if (!input.reviewers || !input.brief)
          return yield* invalid("Assign with the full brief and reviewers.");
        if (
          review &&
          !review.decision &&
          !["failed", "needs_decision", "stale", "merged"].includes(reviewStatus(review))
        )
          return yield* invalid(
            "This assignment is active. Read it, return it or disable it first.",
          );
        const reviewers = yield* agents.resolveReviewers(scope, input.reviewers);
        const id = yield* random.uuidV4().pipe(Effect.orDie);
        const assigned = yield* save(worker, {
          id,
          revision: id,
          brief: input.brief,
          reviewers,
          ...(input.skills?.length ? { skills: input.skills } : {}),
          round: 0,
          jobs: [],
          ...(review?.decision === "returned" ? { previous: reviewHistory(review) } : {}),
        });
        yield* cancelReviewers(caller, worker, review);
        return assigned;
      }
      if (!review) return yield* invalid("No assignment. Ask the lead to assign a review first.");
      if (input.action === "return") {
        if (!input.reason) return yield* invalid("Give a reason for returning the work.");
        const returned = yield* save(worker, {
          ...review,
          decision: "returned",
          decisionReason: input.reason,
          issue: undefined,
        });
        yield* cancelReviewers(caller, worker, review);
        return returned;
      }
      if (input.action === "dispute") {
        if (!input.reason || review.decision || settledByLead(review))
          return yield* invalid("Dispute an open assignment with a reason.");
        return yield* save(worker, { ...review, dispute: input.reason });
      }
      if (input.action === "accept") {
        const status = reviewStatus(review);
        if (!review.version || input.expectedHeadSha !== review.version.headSha)
          return yield* invalid("Pass the full reviewed expectedHeadSha.");
        // The lead may accept over an objection or a risk, saying why.
        const overrides = status === "needs_decision";
        if (overrides && (!input.reason || !fullyReviewed(review)))
          return yield* invalid(
            "This review needs your decision. Accept with a reason once every reviewer gave a verdict. Otherwise return it or assign a new review.",
          );
        if (!overrides && !worthRechecking(review))
          return yield* invalid(`A review that is ${status} cannot be accepted.`);
        const { review: verified, shown, reason } = yield* recheck(worker, review);
        const checks = verified.version?.checks;
        const refused =
          reason ??
          (verified.issue === "stale"
            ? CHANGED_SINCE_REVIEW
            : checks === "failing"
              ? "CI fails on this commit."
              : undefined);
        // Accepting over an objection holds while CI runs, since nothing would ask the lead again.
        if (refused || verified.issue || (!overrides && reviewStatus(verified) !== "ready"))
          return { ...result(worker.id, shown), ...(refused ? { reason: refused } : {}) };
        const latest = yield* load(worker.id);
        const open = latest.groupReview;
        if (
          open?.id !== review.id ||
          reviewStatus(open) !== reviewStatus(verified) ||
          open.dispute !== review.dispute ||
          open.version?.headSha !== review.version.headSha
        )
          return yield* invalid("The assignment changed meanwhile. Read it again.");
        return yield* save(latest, {
          ...open,
          version: verified.version,
          decision: "accepted",
          ...(overrides ? { decisionReason: input.reason } : {}),
        });
      }
      const link = threadPullRequestsOf(worker).find(
        (row) => row.url === input.url && row.source !== "stack-dismissed",
      );
      if (!link) return yield* invalid("Submit with the exact URL of a PR linked to this worker.");
      if (review.version && !threadPullRequestKeysEqual(link, review.version))
        return yield* invalid(
          "This assignment already has a PR. Ask the lead for a new assignment.",
        );
      if (review.decision || review.dispute)
        return yield* invalid("This assignment requires a lead decision or a new assignment.");
      const version = yield* source
        .read(worker, link)
        .pipe(Effect.mapError((error) => invalid(error.message)));
      const same = review.version && sameVersion(version, review.version);
      if (same && (review.issue === "failed" || review.jobs.length === review.reviewers.length)) {
        if (!review.issue && version.checks === review.version?.checks)
          return result(worker.id, review);
        return yield* save(worker, refreshedReview(review, version));
      }
      const round = same ? review.round : nextReviewRound(review, version);
      if (!round) return yield* invalid("No autonomous review round available. Consult the lead.");
      const task = reviewPrompt(review, version, same ? review.previous : reviewHistory(review));
      // A commit replaced before every verdict was in still needs a review of the whole change.
      const reviewed = !same && fullyReviewed(review) ? review.version : undefined;
      const diff = yield* source.diff(worker, version, reviewed);
      const launch = Effect.gen(function* () {
        for (const [index, reviewer] of review.reviewers.entries()) {
          if (same && index < review.jobs.length) continue;
          yield* agents.delegateTask(
            scope,
            {
              role: "review",
              task,
              title: `Review #${version.number} @ ${version.headSha.slice(0, 10)} (${round}/2)`,
              clientRequestId: `group-review-${review.id}-${round}-${index}`,
              target: {
                providerInstanceId: reviewer.instanceId,
                model: reviewer.model,
                options: reviewer.options ?? [],
              },
            },
            {
              launch: {
                id: review.id,
                index,
                round,
                version,
                ...(diff ? { diff: reviewDiffText(diff, version) } : {}),
              },
              modelSelection: reviewer,
            },
          );
        }
      });
      yield* launch.pipe(
        // A new commit replaced what the earlier round's reviewers still read.
        Effect.tap(() => (same ? Effect.void : cancelReviewers(caller, worker, review))),
        Effect.tapError(() =>
          Effect.gen(function* () {
            const latest = yield* load(worker.id);
            if (
              latest.groupReview?.id === review.id &&
              !latest.groupReview.decision &&
              (latest.groupReview.round < round ||
                (latest.groupReview.round === round &&
                  latest.groupReview.jobs.length < review.reviewers.length))
            ) {
              yield* save(latest, { ...latest.groupReview, issue: "failed" });
              yield* cancelReviewers(caller, latest, latest.groupReview);
            }
          }),
        ),
      );
      return result(worker.id, (yield* load(worker.id)).groupReview);
    },
  );
  return GroupReviewMcpService.of({ run });
});
export const layer = Layer.effect(GroupReviewMcpService, make);

import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  GroupReview,
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

import { forkParked } from "../serverActivation.ts";
import { groupWorkerReply } from "./GroupWorkerReply.ts";
import {
  onlyChecksFail,
  reviewForRun,
  reviewReport,
  reviewReportKey,
  reportedUnderReview,
  reviewReported,
  reviewReportOutdated,
  reviewStatus,
  stampReview,
  worthRechecking,
} from "./GroupReview.ts";
import * as GroupReviewSource from "./GroupReviewSource.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class GroupReportReactor extends Context.Service<
  GroupReportReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/GroupReportReactor") {}

const STOPPED_RUN_STATUSES: ReadonlySet<string> = new Set(["waiting", "completed", "failed"]);
// A stopped or cancelled worker reports nothing, but it can be the last one a held report waited for.
const QUIET_RUN_STATUSES: ReadonlySet<string> = new Set([
  ...STOPPED_RUN_STATUSES,
  "cancelled",
  "interrupted",
]);
const BUSY_RUN_STATUSES = ["queued", "preparing", "starting", "running"] as const;

// A queue held after a failure waits for the user, so it neither keeps the worker busy nor goes unreported.
const isHeldQueuedRun = (run: {
  readonly status: string;
  readonly queueHeld?: boolean | undefined;
}) => run.status === "queued" && run.queueHeld === true;
// The lead's run is still going when its wait returns or it decides on a review, so a queued report
// can be dropped before the run's end starts it; the run's end races the orchestrator for the queue.
const isCompletedWait = (event: OrchestrationV2DomainEvent) =>
  event.type === "turn-item.updated" &&
  event.payload.type === "dynamic_tool" &&
  event.payload.status === "completed" &&
  resolveT3McpToolId(event.payload.toolName) === "t3_thread_wait";
const triggersReport = (event: OrchestrationV2DomainEvent) =>
  (event.type === "run.updated" &&
    (QUIET_RUN_STATUSES.has(event.payload.status) || isHeldQueuedRun(event.payload))) ||
  (event.type === "thread.pull-request-synced" &&
    event.payload.groupReview?.version !== undefined) ||
  (event.type === "thread.metadata-updated" && event.payload.groupParentThreadId != null) ||
  isCompletedWait(event);

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const source = yield* GroupReviewSource.GroupReviewSource;
  // Two workers stopping together must not each send the same held reports.
  const leadLocks = yield* KeyedLock.make<ThreadId>();
  /** Each worker's last seen review, to tell a changed review from any other thread update. */
  const seenReviews = new Map<ThreadId, string | undefined>();
  const reviewChanged = (thread: OrchestrationV2AppThread) => {
    const revision = thread.groupReview?.revision;
    // Nothing is known after a restart, so each worker's first update is always read.
    if (seenReviews.has(thread.id) && seenReviews.get(thread.id) === revision) return false;
    seenReviews.set(thread.id, revision);
    return true;
  };

  /** A worker's latest run when it has something to report, and whether the worker still works. */
  const readWorker = Effect.fnUntraced(function* (threadId: ThreadId) {
    const worker = yield* projections.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests", "subagents", "providerThreads"],
      {
        // Failed runs too: behind a held queue the latest run is queued, not the failed one.
        runStatuses: [...BUSY_RUN_STATUSES, "failed"],
        includeLatestRun: true,
        runtimeRequestStatuses: ["pending"],
        omitSettledSubagents: true,
      },
    );
    const run = worker.runs
      .filter((candidate) => candidate.status !== "queued")
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
    let busy =
      worker.runs.some(
        (other) =>
          !isHeldQueuedRun(other) &&
          (BUSY_RUN_STATUSES as ReadonlyArray<string>).includes(other.status),
      ) ||
      worker.runtimeRequests.some((request) => request.status === "pending") ||
      // The turn ended but the agent waits on checks it started; its next turn reports.
      worker.providerThreads.some((thread) =>
        backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
      );
    if (!busy && worker.subagents.length > 0) {
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user"],
        monitorNotificationsOnly: true,
      });
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      busy = delegatedTaskProgress({ ...worker, runs, messages }).state !== "result_available";
    }
    const review = run && reviewForRun(worker.thread.groupReview, run.ordinal);
    const state = review && reviewStatus(review);
    const failed = run?.status === "failed" || state === "failed";
    // Nothing here needs the lead: it decided already or reviewers still work.
    const quiet = review?.decision !== undefined || state === "reviewing";
    return {
      thread: { ...worker.thread, groupReview: review },
      storedReview: worker.thread.groupReview,
      busy,
      waitsForChecks: !busy && state === "waiting_ci" && !review?.decision,
      report:
        busy || run === undefined || !STOPPED_RUN_STATUSES.has(run.status) || (!failed && quiet)
          ? undefined
          : {
              run,
              failed,
              // A wait without a run id follows the worker's newest run, queued ones included.
              newest: worker.runs.every((other) => other.ordinal <= run.ordinal),
              // A workspace-preparation retry reruns the same run id, so its new outcome needs its own key.
              key:
                review && run.status !== "failed"
                  ? reviewReportKey(threadId, review, run.id)
                  : `${threadId}:${run.id}:${failed ? "failed" : "finished"}`,
            },
    };
  });

  const dropQueued = (leadId: ThreadId) => (run: { readonly id: RunId }) =>
    engine
      .dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:group-report-received:${run.id}`),
        threadId: leadId,
        runId: run.id,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("dropping a group report its lead no longer needs failed", {
            threadId: leadId,
            runId: run.id,
            cause,
          }),
        ),
      );

  /**
   * Asks an idle worker to fix the checks that failed after it stopped, once a round. True when
   * the worker has it to do; false when it had its turn, so the lead hears of it instead.
   */
  const wakeForChecks = Effect.fnUntraced(function* (worker: ThreadId, review: GroupReview) {
    const key = `group-review-checks:${worker}:${review.id}:${review.round}`;
    const messageId = MessageId.make(`message:${key}`);
    const { messages } = yield* projections.getThreadRecords(worker, ["messages"], {
      messageIds: [messageId],
    });
    if (messages.length > 0 || !review.version) return false;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${key}`),
      threadId: worker,
      messageId,
      text: `CI failed on the reviewed commit of ${review.version.url} (${review.version.headSha}). Find the cause. If the change is at fault, fix it within scope, push, and submit the new head with t3_group_review. If it is not, re-run the failed checks or dispute with the reason.`,
      notification: {
        source: { kind: "system" },
        outcome: "failed",
        summary: `CI failed on #${review.version.number}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return true;
  });

  const reportGroup = Effect.fnUntraced(function* (leadId: ThreadId) {
    const lead = yield* projections.getThreadRecords(leadId, ["messages", "runs"], {
      messageRoles: ["user"],
      groupWorkerNotificationsOnly: true,
      runStatuses: ["queued"],
    });
    if (lead.thread.archivedAt !== null || lead.thread.deletedAt !== null) return;
    const reported = new Set<string>();
    // Reports sent before keys existed: a run that began before one was covered by it.
    const reportedBefore = new Map<ThreadId, number>();
    for (const message of lead.messages) {
      const source = message.notification?.source;
      if (source?.kind !== "group_worker") continue;
      if (source.reportKeys !== undefined) {
        for (const key of source.reportKeys) reported.add(key);
        continue;
      }
      const sentAt = DateTime.toEpochMillis(message.createdAt);
      for (const workerId of source.workerThreadIds) {
        reportedBefore.set(workerId, Math.max(reportedBefore.get(workerId) ?? 0, sentAt));
      }
    }
    const workers = yield* Effect.forEach(
      (yield* projections.listGroupMemberThreadIds(leadId)).toSorted(),
      readWorker,
    );
    const unreported = workers.flatMap((worker) =>
      worker.report === undefined ||
      reported.has(worker.report.key) ||
      (!worker.thread.groupReview &&
        !worker.report.failed &&
        reportedUnderReview(reported, worker.thread.id, worker.report.run.id)) ||
      DateTime.toEpochMillis(worker.report.run.requestedAt) <=
        (reportedBefore.get(worker.thread.id) ?? -1)
        ? []
        : [{ thread: worker.thread, ...worker.report }],
    );
    const queuedReports = lead.runs.flatMap((run) => {
      const source = lead.messages.find((message) => message.id === run.userMessageId)?.notification
        ?.source;
      if (run.status !== "queued" || source?.kind !== "group_worker") return [];
      const reports = (source.reportKeys ?? []).flatMap((key) =>
        workers.flatMap((worker) =>
          worker.report?.key === key ? [{ thread: worker.thread, ...worker.report }] : [],
        ),
      );
      // A report for a run the worker has since moved past is not checked, so it is kept.
      return reports.length > 0 && reports.length === source.workerThreadIds.length
        ? [{ run, reports }]
        : [];
    });
    // The lead decided, or the review moved on, before this report's turn came.
    const outdated = lead.runs.filter((run) => {
      const source = lead.messages.find((message) => message.id === run.userMessageId)?.notification
        ?.source;
      return (
        run.status === "queued" &&
        source?.kind === "group_worker" &&
        source.reportKeys !== undefined &&
        source.reportKeys.length > 0 &&
        source.reportKeys.every((key, index) => {
          const id = source.workerThreadIds[index];
          const worker = workers.find((candidate) => candidate.thread.id === id);
          return id !== undefined && reviewReportOutdated(key, id, worker?.storedReview);
        })
      );
    });
    yield* Effect.forEach(outdated, dropQueued(leadId), { discard: true });
    let pending = unreported;
    // The lead already has a run its own wait returned, or one whose worker asked it and so
    // started a lead turn; a report would repeat it.
    if (unreported.length > 0 || queuedReports.length > 0) {
      const stoppedAt = (run: (typeof unreported)[number]["run"]) =>
        run.completedAt ?? run.startedAt ?? run.requestedAt;
      const waits = yield* projections.listThreadWaitCalls(
        leadId,
        [...unreported, ...queuedReports.flatMap((queued) => queued.reports)]
          // A wait can have returned this review before the worker's later, unrelated run.
          .flatMap((report) => [
            stoppedAt(report.run),
            ...(report.thread.groupReview?.statusAt === undefined
              ? []
              : [DateTime.makeUnsafe(report.thread.groupReview.statusAt)]),
          ])
          .reduce((a, b) => DateTime.min(a, b)),
      );
      for (const wait of waits) {
        if (wait.completed && wait.returned?.reviewKey && !wait.returned.timedOut)
          reported.add(wait.returned.reviewKey);
      }
      const follows = (wait: (typeof waits)[number], report: (typeof unreported)[number]) =>
        wait.targetThreadId === report.thread.id &&
        (wait.targetRunId === null ? report.newest : wait.targetRunId === report.run.id);
      const returned = (wait: (typeof waits)[number], report: (typeof unreported)[number]) =>
        wait.completed &&
        (!report.thread.groupReview ||
          report.run.status === "failed" ||
          wait.returned?.reviewKey === report.key) &&
        DateTime.isGreaterThanOrEqualTo(wait.updatedAt, stoppedAt(report.run)) &&
        (wait.returned === null
          ? follows(wait, report)
          : wait.targetThreadId === report.thread.id &&
            !wait.returned.timedOut &&
            wait.returned.runId === report.run.id);
      // A wait returns only an ended run; one still waiting on a request times out without it.
      // Dropping a queued report needs a wait that names the run it returned.
      const received = (report: (typeof unreported)[number]) =>
        report.run.status !== "waiting" &&
        waits.some((wait) => wait.returned !== null && returned(wait, report));
      yield* Effect.forEach(
        queuedReports.filter((queued) => queued.reports.every(received)),
        ({ run }) => dropQueued(leadId)(run),
        { discard: true },
      );
      const questions = yield* projections.listGroupQuestions(
        leadId,
        unreported.map((report) => report.thread.id),
      );
      pending = unreported.filter((report) => {
        const waited =
          report.run.status !== "waiting" &&
          // A wait in flight is read again when the lead's run ends, with what it returned.
          waits.some((wait) => (wait.active ? follows(wait, report) : returned(wait, report)));
        const question = questions.get(report.thread.id);
        const asked =
          !report.failed &&
          question?.askedOf === "lead" &&
          // A run queued behind the asking one did not ask.
          DateTime.isGreaterThanOrEqualTo(
            question.askedAt,
            report.run.startedAt ?? report.run.requestedAt,
          );
        return !waited && !asked;
      });
    }
    // One report when the whole group has stopped. A failure, a review only the lead can settle, or
    // a worker its lead asked to hear from at once, does not wait for the others.
    const urgent = (report: (typeof unreported)[number]) =>
      report.failed ||
      report.thread.groupReportNow === true ||
      (report.thread.groupReview !== undefined &&
        ["needs_decision", "stale"].includes(reviewStatus(report.thread.groupReview)));
    const working = workers.some((worker) => worker.busy);
    if (
      working &&
      !pending.some(
        (report) =>
          urgent(report) ||
          (report.thread.groupReview && onlyChecksFail(report.thread.groupReview)),
      )
    ) {
      return;
    }
    let woken = false;
    // Do the host read only for an otherwise deliverable result, outside the command transaction.
    const checked = yield* Effect.forEach(
      pending,
      Effect.fnUntraced(
        function* (report) {
          const review = report.thread.groupReview;
          if (report.failed || !review?.version) return report;
          let updated = review;
          if (worthRechecking(review)) {
            // An unreadable host hides nothing from the lead: accepting reads it again.
            const checked = yield* GroupReviewSource.recheckReview(source, report.thread, review);
            if (reviewStatus(checked.review) !== reviewStatus(review)) {
              const stamped = stampReview(review, checked.review, yield* DateTime.now);
              const revision = `verify:${review.revision}:${reviewStatus(stamped)}`;
              updated = { ...stamped, revision };
              yield* engine.dispatch({
                type: "thread.group-review.update",
                threadId: report.thread.id,
                leadThreadId: leadId,
                commandId: CommandId.make(revision),
                expectedRevision: review.revision,
                review: updated,
              });
            }
          }
          const state = reviewStatus(updated);
          if (["waiting_ci", "reviewing"].includes(state)) return undefined;
          if (onlyChecksFail(updated) && (yield* wakeForChecks(report.thread.id, updated))) {
            woken = true;
            return undefined;
          }
          return {
            ...report,
            thread: { ...report.thread, groupReview: updated },
            key: reviewReportKey(report.thread.id, updated, report.run.id),
          };
        },
        // The assignment changed while the host answered. That change is read on its own.
        (effect, report) =>
          effect.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("checking a group review before its report failed", {
                threadId: report.thread.id,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          ),
      ),
    );
    pending = checked
      .filter((report) => report !== undefined)
      .filter((report) => !reported.has(report.key));
    const deliver = pending[0];
    if (!deliver || ((working || woken) && !pending.some(urgent))) return;
    const sections = yield* Effect.forEach(pending, (report) =>
      Effect.gen(function* () {
        const review = report.thread.groupReview;
        // The report of a ready review stands alone; a later run answers something the lead asked.
        const standsAlone =
          review !== undefined &&
          reviewStatus(review) === "ready" &&
          !reviewReported(reported, report.thread.id, review);
        const { messages } =
          standsAlone && report.run.status !== "failed"
            ? { messages: [] }
            : yield* projections.getThreadRecords(report.thread.id, ["messages"], {
                messageRoles: ["assistant"],
                messageRunIds: [report.run.id],
              });
        const title = report.thread.title.replace(/\s+/g, " ").trim() || "Untitled worker";
        return {
          title,
          text: [
            Orchestrator.groupWorkerReportHeader({
              title,
              failed: report.failed,
              threadId: report.thread.id,
            }),
            review && report.run.status !== "failed"
              ? reviewReport(
                  review,
                  standsAlone
                    ? undefined
                    : // Next to the reviewers' results the worker's reply mostly repeats them.
                      groupWorkerReply(messages, review.version ? 400 : undefined),
                )
              : [review ? "Group review failed. No approval." : "", groupWorkerReply(messages)]
                  .filter(Boolean)
                  .join("\n"),
          ].join("\n"),
        };
      }),
    );
    const detail = sections.map((section) => section.text).join("\n\n");
    const text =
      detail +
      Orchestrator.groupReportStillWorkingNote(
        workers.flatMap((worker) =>
          worker.busy || worker.waitsForChecks
            ? [worker.thread.title.replace(/\s+/g, " ").trim() || "Untitled worker"]
            : [],
        ),
      );
    const failures = pending.filter((report) => report.failed).length;
    const key = `group-report:${deliver.key}`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${key}`),
      threadId: leadId,
      messageId: MessageId.make(`message:${key}`),
      text,
      notification: {
        source: {
          kind: "group_worker",
          workerThreadIds: pending.map((report) => report.thread.id),
          reportKeys: pending.map((report) => report.key),
        },
        outcome: failures === 0 ? "completed" : "failed",
        summary:
          pending.length === 1
            ? `${sections[0]!.title} ${deliver.failed ? "failed" : "finished"}`
            : Orchestrator.groupWorkerReportSummary(pending.length, failures),
        detail,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // Runs for every domain event; most events return before any read.
  const handle: GroupReportReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (!triggersReport(event)) return;
      if (event.type === "thread.metadata-updated" && !reviewChanged(event.payload)) return;
      const { thread } = yield* projections.getThreadRecords(event.threadId, []);
      // A worker leads no group, so its own waits settle nothing.
      if (isCompletedWait(event) && thread.groupParentThreadId != null) return;
      // A lead's own run ending settles what its waits returned, so its group is read again.
      const leadId =
        thread.groupParentThreadId ??
        ((yield* projections.listGroupMemberThreadIds(thread.id)).length > 0 ? thread.id : null);
      if (leadId == null) return;
      yield* leadLocks.withLock(
        leadId,
        reportGroup(leadId).pipe(
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.void }),
        ),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reporting a group worker to its lead failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: GroupReportReactor["Service"]["start"] = Effect.fn("GroupReportReactor.start")(
    function* () {
      // Keyed by worker so one worker's run updates report in order.
      const workerReactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
          triggersReport(event) ? workerReactions.run(event.threadId, handle(event)) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("group report event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies GroupReportReactor["Service"];
});

export const layer = Layer.effect(GroupReportReactor, make);

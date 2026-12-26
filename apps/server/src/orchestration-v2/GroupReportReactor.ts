import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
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
// The lead's run is still going when its wait returns, so a queued report can be dropped before
// the run's end starts it; the run's end races the orchestrator for the queue.
const isReturnedWait = (event: OrchestrationV2DomainEvent) =>
  event.type === "turn-item.updated" &&
  event.payload.type === "dynamic_tool" &&
  event.payload.status === "completed" &&
  resolveT3McpToolId(event.payload.toolName) === "t3_thread_wait";
const triggersReport = (event: OrchestrationV2DomainEvent) =>
  (event.type === "run.updated" &&
    (QUIET_RUN_STATUSES.has(event.payload.status) || isHeldQueuedRun(event.payload))) ||
  isReturnedWait(event);

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // Two workers stopping together must not each send the same held reports.
  const leadLocks = yield* KeyedLock.make<ThreadId>();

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
    const failed = run?.status === "failed";
    return {
      thread: worker.thread,
      busy,
      report:
        busy || run === undefined || !STOPPED_RUN_STATUSES.has(run.status)
          ? undefined
          : {
              run,
              failed,
              // A wait without a run id follows the worker's newest run, queued ones included.
              newest: worker.runs.every((other) => other.ordinal <= run.ordinal),
              // A workspace-preparation retry reruns the same run id, so its new outcome needs its own key.
              key: `${threadId}:${run.id}:${failed ? "failed" : "finished"}`,
            },
    };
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
    let pending = unreported;
    // The lead already has a run its own wait returned, or one whose worker asked it and so
    // started a lead turn; a report would repeat it.
    if (unreported.length > 0 || queuedReports.length > 0) {
      const stoppedAt = (run: (typeof unreported)[number]["run"]) =>
        run.completedAt ?? run.startedAt ?? run.requestedAt;
      const waits = yield* projections.listThreadWaitCalls(
        leadId,
        [...unreported, ...queuedReports.flatMap((queued) => queued.reports)]
          .map((report) => stoppedAt(report.run))
          .reduce((a, b) => DateTime.min(a, b)),
      );
      const follows = (wait: (typeof waits)[number], report: (typeof unreported)[number]) =>
        wait.targetThreadId === report.thread.id &&
        (wait.targetRunId === null ? report.newest : wait.targetRunId === report.run.id);
      const returned = (wait: (typeof waits)[number], report: (typeof unreported)[number]) =>
        wait.completed &&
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
        ({ run }) =>
          engine
            .dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make(`server:group-report-received:${run.id}`),
              threadId: leadId,
              runId: run.id,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("dropping a group report its lead already received failed", {
                  threadId: leadId,
                  runId: run.id,
                  cause,
                }),
              ),
            ),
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
    const first = pending[0];
    // One report when the whole group has stopped. A failure, or a worker its lead asked to
    // hear from at once, does not wait for the others.
    if (
      first === undefined ||
      (workers.some((worker) => worker.busy) &&
        !pending.some((report) => report.failed || report.thread.groupReportNow === true))
    ) {
      return;
    }
    const sections = yield* Effect.forEach(pending, (report) =>
      Effect.gen(function* () {
        const { messages } = yield* projections.getThreadRecords(report.thread.id, ["messages"], {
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
            groupWorkerReply(messages),
          ].join("\n"),
        };
      }),
    );
    const detail = sections.map((section) => section.text).join("\n\n");
    const text =
      detail +
      Orchestrator.groupReportStillWorkingNote(
        workers.flatMap((worker) =>
          worker.busy ? [worker.thread.title.replace(/\s+/g, " ").trim() || "Untitled worker"] : [],
        ),
      );
    const failures = pending.filter((report) => report.failed).length;
    const key = `group-report:${first.key}`;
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
            ? `${sections[0]!.title} ${first.failed ? "failed" : "finished"}`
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
      const { thread } = yield* projections.getThreadRecords(event.threadId, []);
      // A worker leads no group, so its own waits settle nothing.
      if (event.type !== "run.updated" && thread.groupParentThreadId != null) return;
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

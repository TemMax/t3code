import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  GroupReview,
  GroupReviewVersion,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as GroupReportReactor from "./GroupReportReactor.ts";
import * as GroupReviewSource from "./GroupReviewSource.ts";
import {
  finishReviewJob,
  refreshedReview,
  refusedReview,
  reviewOutputSchema,
  reviewReportKey,
  reviewStatus,
  startReviewJob,
} from "./GroupReview.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { checkOutput } from "./runOutput.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by group report tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "group-report" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { runEffectWorker: false },
);

const layerReviewedBy = (read: GroupReviewSource.GroupReviewSource["Service"]["read"]) =>
  GroupReportReactor.layer.pipe(
    Layer.provide(
      Layer.succeed(GroupReviewSource.GroupReviewSource, {
        read,
        diff: () => Effect.undefined,
      }),
    ),
    Layer.provideMerge(layerTest),
  );
const layerReactorTest = layerReviewedBy((worker) => Effect.succeed(worker.groupReview!.version!));

const projectId = ProjectId.make("project:group-report");

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const reactor = yield* GroupReportReactor.GroupReportReactor;
  const thread = (name: string) => ThreadId.make(`thread:group-report:${name}`);
  const create = (name: string, lead?: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:group-report:create:${name}`),
      threadId: thread(name),
      projectId,
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(lead === undefined ? {} : { groupParentThreadId: lead }),
    });
  const latestRun = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.map(({ runs }) => runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!));
  const startTurn = (threadId: ThreadId, text: string) =>
    orchestrator
      .dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:group-report:send:${threadId}:${text}`),
        threadId,
        messageId: MessageId.make(`message:group-report:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(Effect.andThen(latestRun(threadId)));
  /** Ends the run the way a provider does: its reply, then the run's final status. */
  const endTurn = (
    run: OrchestrationV2Run,
    status: OrchestrationV2Run["status"],
    reply?: string,
    before: ReadonlyArray<OrchestrationV2DomainEvent> = [],
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const ended = {
        id: EventId.make(`event:group-report:${run.id}:${status}`),
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          status,
          startedAt: run.startedAt ?? now,
          completedAt: status === "waiting" ? null : now,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* sink.write({
        events: [
          ...before,
          ...(reply === undefined
            ? []
            : [
                {
                  id: EventId.make(`event:group-report:${run.id}:reply`),
                  type: "message.updated",
                  threadId: run.threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: MessageId.make(`message:group-report:${run.id}:reply`),
                    threadId: run.threadId,
                    runId: run.id,
                    nodeId: null,
                    role: "assistant",
                    text: reply,
                    attachments: [],
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "provider",
                    createdAt: now,
                    updatedAt: now,
                  },
                } satisfies OrchestrationV2DomainEvent,
              ]),
          ended,
        ],
      });
      return ended;
    });
  const reports = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(
        Effect.map(({ messages }) =>
          messages.filter((message) => message.notification?.source.kind === "group_worker"),
        ),
      );
  /** The lead's `t3_thread_wait` tool call on a worker, as its provider records it. */
  const waitCall = (
    leadRun: OrchestrationV2Run,
    name: string,
    status: "running" | "completed",
    input: { readonly threadId: ThreadId; readonly runId?: string },
    output?: unknown,
    tool = "t3_thread_wait",
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const event = {
        id: EventId.make(`event:group-report:wait:${name}:${status}`),
        type: "turn-item.updated",
        threadId: leadRun.threadId,
        runId: leadRun.id,
        nodeId: leadRun.rootNodeId!,
        driver,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:group-report:wait:${name}`),
          type: "dynamic_tool",
          threadId: leadRun.threadId,
          runId: leadRun.id,
          nodeId: leadRun.rootNodeId!,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status,
          title: null,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
          updatedAt: now,
          toolName: `mcp__t3-code__${tool}`,
          input,
          ...(output === undefined ? {} : { output }),
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* sink.write({ events: [event] });
      return event;
    });
  /** A worker's blocking `t3_thread_send` to its lead, which starts or queues a lead turn. */
  const askLead = (worker: ThreadId, lead: ThreadId, text: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`command:group-report:ask:${worker}:${text}`),
      threadId: lead,
      messageId: MessageId.make(`message:group-report:ask:${worker}:${text}`),
      senderThreadId: worker,
      groupQuestion: true,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
  const leadRuns = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["runs"]).pipe(Effect.map(({ runs }) => runs));
  return {
    orchestrator,
    projections,
    sink,
    reactor,
    thread,
    create,
    startTurn,
    endTurn,
    reports,
    waitCall,
    askLead,
    leadRuns,
  };
});

const version: GroupReviewVersion = {
  host: "github.com",
  repository: "team/app",
  url: "https://github.com/team/app/pull/42",
  number: 42,
  headSha: "f".repeat(40),
  baseBranch: "main",
  mergeBase: "b".repeat(40),
  checks: "passing",
};
const firstJob = {
  taskId: NodeId.make("task1"),
  threadId: ThreadId.make("reviewer1"),
  runId: RunId.make("review1"),
};
const clean = {
  headSha: version.headSha,
  verdict: "clean" as const,
  evidence: "Verified the fix.",
  risks: "",
  findings: "",
};
const reviewing: GroupReview = {
  id: "assignment",
  revision: "opened",
  round: 1,
  version,
  reviewers: [modelSelection],
  brief: "Fix the parser",
  jobs: [firstJob],
};
const ready: GroupReview = { ...reviewing, jobs: [{ ...firstJob, verdict: clean }] };

it("accepts only a complete result from the designated reviewer and revision", () => {
  const { taskId, threadId } = firstJob;
  const finish = (output: unknown, completed = true) =>
    finishReviewJob(reviewing, taskId, threadId, completed, output)!;
  assert.isUndefined(finishReviewJob(reviewing, NodeId.make("unrelated"), threadId, true, clean));
  assert.isUndefined(finishReviewJob(reviewing, taskId, ThreadId.make("other"), true, clean));
  assert.isUndefined(finishReviewJob(ready, taskId, threadId, true, clean));
  for (const invalid of [
    finish(null),
    finish(clean, false),
    finish({ ...clean, headSha: "e".repeat(40) }),
    finish({ ...clean, findings: "blocking problem" }),
    finish({ ...clean, evidence: " " }),
  ]) {
    assert.equal(reviewStatus(invalid), "failed");
  }
  assert.equal(reviewStatus(finish({ ...clean, risks: "possible data loss" })), "needs_decision");
  assert.equal(reviewStatus(finish(clean)), "ready");
});

it("requires agreement, keeps objections on a new head, and allows one fresh round", () => {
  const changes = {
    ...clean,
    verdict: "changes_requested" as const,
    findings: "parser:1 missing boundary check",
  };
  const first: GroupReview = { ...reviewing, jobs: [{ ...firstJob, verdict: changes }] };
  const multi: GroupReview = { ...first, reviewers: [modelSelection, modelSelection] };
  assert.equal(reviewStatus(multi), "reviewing");
  const secondJob = {
    taskId: NodeId.make("task2"),
    threadId: ThreadId.make("reviewer2"),
    runId: RunId.make("review2"),
  };
  const mixed: GroupReview = { ...multi, jobs: [...multi.jobs, { ...secondJob, verdict: clean }] };
  const next = { ...version, headSha: "d".repeat(40) };
  const retry = (review: GroupReview, v = next) =>
    startReviewJob(
      review,
      { id: first.id, round: 2, index: 0, version: v },
      modelSelection,
      secondJob.taskId,
      secondJob.threadId,
      secondJob.runId,
    );
  assert.equal(reviewStatus(first), "changes_requested");
  for (const escalation of [mixed, { ...first, dispute: "Not reproducible" }]) {
    assert.equal(reviewStatus(refreshedReview(escalation, next)), "needs_decision");
    assert.isUndefined(retry(escalation));
  }
  assert.isUndefined(retry(first, version));
  assert.isUndefined(retry(first, { ...next, number: 43 }));
  const second = retry(first)!;
  assert.include(second.previous, changes.findings);
  assert.isUndefined(finishReviewJob(second, firstJob.taskId, firstJob.threadId, true, clean));
  const result = finishReviewJob(second, secondJob.taskId, secondJob.threadId, true, {
    ...changes,
    headSha: next.headSha,
  })!;
  assert.equal(reviewStatus(result), "needs_decision");
  assert.isUndefined(retry(result));
});

it("keeps an acceptance through a re-run and drops it when the version or checks no longer hold", () => {
  const accepted: GroupReview = { ...ready, decision: "accepted", decidedThrough: 1 };
  const state = (current: GroupReviewVersion) => reviewStatus(refreshedReview(accepted, current));
  assert.equal(state(version), "accepted");
  const rerun = refreshedReview(accepted, { ...version, checks: "pending" });
  assert.equal(reviewStatus(rerun), "waiting_ci");
  assert.equal(reviewStatus(refreshedReview(rerun, version)), "accepted");
  assert.equal(state({ ...version, checks: "failing" }), "needs_decision");
  for (const change of [
    { repository: "team/other" },
    { number: 3 },
    { baseBranch: "release" },
    { mergeBase: "a".repeat(40) },
    { headSha: "c".repeat(40) },
  ]) {
    assert.equal(state({ ...version, ...change }), "stale");
  }
  // Accepting settles a dispute, so only the version can reopen it.
  const overruled: GroupReview = { ...accepted, dispute: "Out of scope" };
  assert.equal(reviewStatus(overruled), "accepted");
  assert.equal(reviewStatus(refreshedReview(overruled, { ...version, number: 3 })), "stale");
  const refused = (review: GroupReview, reason: string, headSha = version.headSha) => {
    const next = refusedReview(review, { reason, headSha });
    return next && reviewStatus(next);
  };
  assert.equal(refused(accepted, "merged"), "accepted");
  assert.equal(refused(ready, "merged"), "merged");
  assert.equal(refused(accepted, "merged", "c".repeat(40)), "stale");
  assert.equal(refused(accepted, "missing", "c".repeat(40)), "stale");
  assert.equal(refused(accepted, "closed"), "stale");
  assert.isUndefined(refused(accepted, "unavailable"));
});

it.effect("refuses a verdict that contradicts its findings while the reviewer can fix it", () =>
  Effect.gen(function* () {
    const submit = (value: unknown) =>
      checkOutput(reviewOutputSchema(version), JSON.stringify(value)).pipe(
        Effect.map(Result.isSuccess),
      );
    const changes = { ...clean, verdict: "changes_requested", findings: "parser:1 off by one" };
    const risky = { ...clean, verdict: "needs_decision", risks: "Drops saved filters" };
    for (const valid of [clean, changes, risky, { ...risky, findings: changes.findings }])
      assert.isTrue(yield* submit(valid), JSON.stringify(valid));
    for (const invalid of [
      { ...clean, findings: "No blocking issues" },
      { ...clean, risks: "Did not run the suite" },
      { ...changes, findings: "" },
      { ...changes, risks: "Did not run the suite" },
      { ...risky, risks: "" },
      { ...clean, evidence: "" },
      { ...clean, headSha: "e".repeat(40) },
    ])
      assert.isFalse(yield* submit(invalid), JSON.stringify(invalid));
  }),
);

it.effect(
  "an early wait cannot hide a later verdict and a decision does not silence unrelated work",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const lead = h.thread("lead"),
        worker = h.thread("worker");
      yield* h.create("lead");
      yield* h.create("worker", lead);
      const set = (review: GroupReview, expectedRevision: string | null) =>
        h.orchestrator.dispatch({
          type: "thread.group-review.update",
          threadId: worker,
          leadThreadId: lead,
          commandId: CommandId.make(review.revision),
          review,
          expectedRevision,
        });
      const leadRun = yield* h.startTurn(lead, "Follow progress");
      const run = yield* h.startTurn(worker, "Ship it");
      yield* set(reviewing, null);
      const stop = yield* h.endTurn(run, "completed", "Untrusted author summary");
      yield* h.waitCall(
        leadRun,
        "before",
        "completed",
        { threadId: worker },
        { runId: run.id, timedOut: false, reviewKey: reviewReportKey(worker, reviewing, run.id) },
      );
      yield* set({ ...ready, revision: "done" }, reviewing.revision);
      yield* h.reactor.handle(stop);
      const [report] = yield* h.reports(lead);
      assert.include(report!.text, clean.evidence);
      assert.notInclude(report!.text, "Untrusted author summary");
      yield* set({ ...ready, revision: "accepted", decision: "accepted" }, "done");
      const another = yield* h.startTurn(worker, "Unrelated work");
      yield* h.reactor.handle(yield* h.endTurn(another, "completed", "Follow-up reply"));
      const reports = yield* h.reports(lead);
      // The accepted report no longer waits for the lead; only the new work does.
      assert.include(reports.at(-1)!.text, "Follow-up reply");
      assert.notInclude(reports.at(-1)!.text, clean.evidence);
      const queued = (yield* h.leadRuns(lead)).filter((leadRun) => leadRun.status === "queued");
      assert.deepEqual(
        queued.map((leadRun) => leadRun.userMessageId),
        [reports.at(-1)!.id],
      );
    }).pipe(Effect.provide(layerReactorTest)),
);

/** `harness` with a lead and one worker whose review and pull request the test moves along. */
const reviewHarness = Effect.gen(function* () {
  const h = yield* harness;
  const lead = h.thread("lead");
  const worker = h.thread("worker");
  let step = 0;
  const key = { host: version.host, repository: version.repository, number: version.number };
  const commandId = () => CommandId.make(`command:group-review:${++step}`);
  const reviewOf = (threadId: ThreadId) =>
    h.projections
      .getThreadRecords(threadId, [])
      .pipe(Effect.map(({ thread }) => thread.groupReview));
  const set = (review: GroupReview | null, threadId = worker) =>
    Effect.gen(function* () {
      const current = yield* reviewOf(threadId);
      const id = commandId();
      yield* h.orchestrator.dispatch({
        type: "thread.group-review.update",
        threadId,
        leadThreadId: lead,
        commandId: id,
        review: review && { ...review, revision: id },
        expectedRevision: current?.revision ?? null,
      });
    });
  /** `set`, seen by the reactor as well. */
  const change = (review: GroupReview | null) =>
    Effect.gen(function* () {
      yield* set(review);
      const { thread } = yield* h.projections.getThreadRecords(worker, []);
      yield* h.reactor.handle({
        id: EventId.make(`event:group-review:change:${step}`),
        type: "thread.metadata-updated",
        threadId: worker,
        occurredAt: yield* DateTime.now,
        payload: thread,
      });
    });
  yield* h.create("lead");
  yield* h.create("worker", lead);
  yield* h.orchestrator.dispatch({
    type: "thread.pull-request.link",
    commandId: commandId(),
    threadId: worker,
    ...key,
    url: version.url,
    source: "agent",
  });
  /** The background sync sees the pull request in this state. */
  const sync = (snapshot: {
    readonly checksState?: "passing" | "failing" | "pending";
    readonly headSha?: string;
    readonly state?: "open" | "merged";
  }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const now = yield* DateTime.now;
      yield* h.orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: commandId(),
        threadId: worker,
        ...key,
        snapshot: {
          state: "open",
          title: "Ship it",
          headBranch: "feature",
          headSha: version.headSha,
          baseBranch: version.baseBranch,
          isDraft: false,
          updatedAt: null,
          syncedAt: DateTime.formatIso(now),
          checksState: "passing",
          ...snapshot,
        },
        stack: null,
      });
      const { thread } = yield* h.projections.getThreadRecords(worker, []);
      yield* h.reactor.handle({
        id: EventId.make(`event:group-review:sync:${step}`),
        type: "thread.pull-request-synced",
        threadId: worker,
        occurredAt: now,
        payload: thread,
      });
    });
  const stop = (text: string, reply: string, threadId = worker) =>
    Effect.gen(function* () {
      const run = yield* h.startTurn(threadId, text);
      const stopped = yield* h.endTurn(run, "completed", reply);
      yield* h.reactor.handle(stopped);
      return stopped;
    });
  const status = reviewOf(worker).pipe(Effect.map((review) => review && reviewStatus(review)));
  /** What waits for the lead behind its running turn. */
  const queued = Effect.gen(function* () {
    const waiting = new Set(
      (yield* h.leadRuns(lead))
        .filter((run) => run.status === "queued")
        .map((run) => run.userMessageId),
    );
    return (yield* h.reports(lead)).filter((report) => waiting.has(report.id));
  });
  const workerNotices = h.projections
    .getThreadRecords(worker, ["messages"], { messageRoles: ["user"] })
    .pipe(
      Effect.map(({ messages }) =>
        messages.filter((message) => message.notification?.source.kind === "system"),
      ),
    );
  return { ...h, lead, worker, set, change, sync, stop, status, queued, workerNotices };
});
const allText = (reports: ReadonlyArray<{ readonly text: string }>) =>
  reports.map((report) => report.text).join("\n");

it.effect("tells the lead each time a review becomes ready again after CI", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set({ ...ready, round: 2 });
    yield* h.stop("Ship it", "Submitted.");
    assert.include(allText(yield* h.queued), "review ready");
    yield* h.sync({ checksState: "failing" });
    assert.equal(yield* h.status, "needs_decision");
    assert.include(allText(yield* h.queued), "review needs_decision");
    yield* h.sync({ checksState: "passing" });
    const waiting = yield* h.queued;
    assert.include(allText(waiting), "review ready");
    assert.notInclude(allText(waiting), "review needs_decision");
    // The same state seen again is not news.
    const sent = yield* h.reports(h.lead);
    yield* h.sync({ checksState: "passing" });
    assert.lengthOf(yield* h.reports(h.lead), sent.length);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("wakes the worker once for failed CI, then leaves a second stop to the lead", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set({ ...ready, version: { ...version, checks: "pending" } });
    yield* h.stop("Ship it", "Submitted.");
    assert.lengthOf(yield* h.queued, 0);
    yield* h.sync({ checksState: "failing" });
    assert.lengthOf(yield* h.reports(h.lead), 0);
    const [notice, ...others] = yield* h.workerNotices;
    assert.lengthOf(others, 0);
    assert.include(notice!.text, version.headSha);
    const { runs } = yield* h.projections.getThreadRecords(h.worker, ["runs"]);
    const woken = runs.find((run) => run.userMessageId === notice!.id)!;
    yield* h.reactor.handle(yield* h.endTurn(woken, "completed", "The runner is broken."));
    assert.lengthOf(yield* h.workerNotices, 1);
    assert.include(allText(yield* h.queued), "The runner is broken.");
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("passes on every reply of a worker that has not submitted yet", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.set({ ...reviewing, round: 0, version: undefined, jobs: [] });
    yield* h.stop("Start", "Blocked on access.");
    yield* h.stop("Go on", "Still blocked.");
    const text = allText(yield* h.reports(h.lead));
    assert.include(text, "Blocked on access.");
    assert.include(text, "Still blocked.");
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect.each<[string, GroupReview | null]>([
  ["accepted", { ...ready, decision: "accepted" }],
  ["returned", { ...ready, decision: "returned", decisionReason: "Wrong scope" }],
  ["disabled", null],
])("a queued report does not reach a lead that already has the review %s", ([, decided]) =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set(ready);
    const stopped = yield* h.stop("Ship it", "Submitted.");
    assert.lengthOf(yield* h.queued, 1);
    yield* h.change(decided);
    assert.lengthOf(yield* h.queued, 0);
    yield* h.reactor.handle(stopped);
    assert.lengthOf(yield* h.queued, 0);
    assert.lengthOf(yield* h.reports(h.lead), 1);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("an undecided review that merged keeps its report and hides no later work", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set(ready);
    yield* h.stop("Ship it", "Submitted.");
    yield* h.sync({ state: "merged" });
    assert.equal(yield* h.status, "merged");
    assert.include(allText(yield* h.queued), "review ready");
    yield* h.stop("Next task", "Follow-up reply");
    assert.include(allText(yield* h.queued), "Follow-up reply");
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("passes on what a worker says after its ready review was reported", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set(ready);
    yield* h.stop("Ship it", "Submitted.");
    assert.notInclude(allText(yield* h.queued), "Submitted.");
    yield* h.stop("Why this approach?", "It keeps the cache warm.");
    assert.include(allText(yield* h.reports(h.lead)), "It keeps the cache warm.");
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a worker that re-ran its failed checks as ready", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set({ ...ready, version: { ...version, checks: "failing" } });
    assert.equal(yield* h.status, "changes_requested");
    yield* h.stop("Fix CI", "Re-ran the checks.");
    assert.lengthOf(yield* h.workerNotices, 0);
    assert.include(allText(yield* h.queued), "review ready");
  }).pipe(Effect.provide(layerReviewedBy(() => Effect.succeed(version)))),
);

it.effect("stays quiet when an accepted pull request merges", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.set(ready);
    yield* h.set({ ...ready, decision: "accepted" });
    yield* h.sync({ state: "merged" });
    assert.equal(yield* h.status, "accepted");
    assert.lengthOf(yield* h.reports(h.lead), 0);
  }).pipe(Effect.provide(layerReactorTest)),
);

const movedHead = { ...version, headSha: "c".repeat(40) };

it.effect("reports a new commit on an accepted pull request after the worker ran again", () =>
  Effect.gen(function* () {
    const h = yield* reviewHarness;
    yield* h.startTurn(h.lead, "Coordinate");
    yield* h.set(ready);
    yield* h.set({ ...ready, decision: "accepted" });
    yield* h.stop("Unrelated work", "Follow-up reply");
    yield* h.sync({ headSha: movedHead.headSha });
    assert.equal(yield* h.status, "stale");
    assert.include(allText(yield* h.queued), "review stale");
  }).pipe(Effect.provide(layerReviewedBy(() => Effect.succeed(movedHead)))),
);

it.effect("one worker's changed assignment does not hold back another's report", () => {
  let whileReading: Effect.Effect<void> = Effect.void;
  return Effect.gen(function* () {
    const h = yield* reviewHarness;
    const other = h.thread("other");
    yield* h.create("other", h.lead);
    yield* h.set(ready);
    yield* h.set(ready, other);
    const first = yield* h.startTurn(h.worker, "First half");
    const second = yield* h.startTurn(other, "Second half");
    whileReading = h
      .set({ ...reviewing, id: "reassigned", round: 0, version: undefined, jobs: [] })
      .pipe(Effect.orDie);
    yield* h.reactor.handle(yield* h.endTurn(first, "completed", "One"));
    yield* h.reactor.handle(yield* h.endTurn(second, "completed", "Two"));
    assert.deepEqual(
      (yield* h.reports(h.lead)).map(({ notification }) =>
        notification?.source.kind === "group_worker" ? notification.source.workerThreadIds : [],
      ),
      [[other]],
    );
  }).pipe(
    Effect.provide(
      layerReviewedBy((worker) =>
        worker.title === "worker"
          ? Effect.suspend(() => whileReading).pipe(Effect.as(movedHead))
          : Effect.succeed(version),
      ),
    ),
  );
});

it.effect("reports a finished worker to its idle lead", () =>
  Effect.gen(function* () {
    const { projections, reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build the parser");
    yield* reactor.handle(yield* endTurn(run, "waiting", "The parser is done."));

    const [report] = yield* reports(thread("lead"));
    assert.deepEqual(report?.notification, {
      source: {
        kind: "group_worker",
        workerThreadIds: [thread("worker")],
        reportKeys: [`${thread("worker")}:${run.id}:finished`],
      },
      outcome: "completed",
      summary: "worker finished",
      detail: `worker [finished] (threadId ${thread("worker")}):\nThe parser is done.`,
    });
    assert.equal(report?.text, report?.notification?.detail);
    const { runs } = yield* projections.getThreadRecords(thread("lead"), ["runs"]);
    assert.deepEqual(
      runs.map((leadRun) => [leadRun.userMessageId, leadRun.status]),
      [[report!.id, "starting"]],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("holds reports until the group stops, sends a failure at once, and merges", () =>
  Effect.gen(function* () {
    const { projections, sink, reactor, thread, create, startTurn, endTurn, reports } =
      yield* harness;
    yield* create("lead");
    yield* create("w1", thread("lead"));
    yield* create("w2", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const w1 = yield* startTurn(thread("w1"), "First half");
    const w2 = yield* startTurn(thread("w2"), "Second half");
    yield* reactor.handle(yield* endTurn(w1, "waiting", "First half done."));
    // w2 still works, so w1's report waits for it.
    assert.lengthOf(yield* reports(thread("lead")), 0);
    yield* reactor.handle(yield* endTurn(w2, "failed", "x".repeat(2_500)));

    const [queued] = yield* reports(thread("lead"));
    assert.deepEqual(queued?.notification?.source, {
      kind: "group_worker",
      workerThreadIds: [thread("w1"), thread("w2")],
      reportKeys: [`${thread("w1")}:${w1.id}:finished`, `${thread("w2")}:${w2.id}:failed`],
    });
    assert.equal(queued?.notification?.summary, "2 workers reported");
    assert.equal(
      queued?.text,
      [
        `w1 [finished] (threadId ${thread("w1")}):\nFirst half done.`,
        `w2 [failed] (threadId ${thread("w2")}):\n${"x".repeat(2_000)}…\nRead the rest with t3_thread_read.`,
      ].join("\n\n"),
    );

    // A later run of a reported worker replaces its section instead of adding one.
    const w2Again = yield* startTurn(thread("w2"), "Retry the second half");
    yield* reactor.handle(yield* endTurn(w2Again, "waiting", "Second half done."));
    const [merged, ...others] = yield* reports(thread("lead"));
    assert.lengthOf(others, 0);
    assert.equal(merged?.notification?.summary, "2 workers finished");
    assert.equal(merged?.notification?.outcome, "completed");
    assert.equal(
      merged?.text,
      [
        `w1 [finished] (threadId ${thread("w1")}):\nFirst half done.`,
        `w2 [finished] (threadId ${thread("w2")}):\nSecond half done.`,
      ].join("\n\n"),
    );

    const afterSequence = yield* sink.latestSequence();
    yield* endTurn(leadRun, "completed");
    const started = yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          stored.event.threadId === thread("lead") &&
          stored.event.payload.userMessageId === merged!.id &&
          stored.event.payload.status !== "queued",
      ),
      Stream.runHead,
    );
    assert.isTrue(started._tag === "Some");
    const { runs } = yield* projections.getThreadRecords(thread("lead"), ["runs"]);
    assert.deepEqual(
      runs.filter((run) => run.id !== leadRun.id).map((run) => run.userMessageId),
      [merged!.id],
    );
    const { messages } = yield* projections.getThreadRecords(thread("lead"), ["messages"], {
      messageIds: [merged!.id],
    });
    assert.deepEqual(messages[0]?.notification?.source, {
      kind: "group_worker",
      workerThreadIds: [thread("w1"), thread("w2")],
      reportKeys: [`${thread("w1")}:${w1.id}:finished`, `${thread("w2")}:${w2Again.id}:finished`],
    });
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends one report when the last worker stops, even without a report of its own", () =>
  Effect.gen(function* () {
    const { projections, reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("w1", thread("lead"));
    yield* create("w2", thread("lead"));
    yield* create("w3", thread("lead"));
    const w1 = yield* startTurn(thread("w1"), "First");
    const w2 = yield* startTurn(thread("w2"), "Second");
    const w3 = yield* startTurn(thread("w3"), "Third");
    yield* reactor.handle(yield* endTurn(w1, "waiting", "First done."));
    yield* reactor.handle(yield* endTurn(w2, "waiting", "Second done."));
    assert.lengthOf(yield* reports(thread("lead")), 0);
    // The user stops w3: it reports nothing, and nothing is left to wait for.
    yield* reactor.handle(yield* endTurn(w3, "interrupted", "Partial."));

    const sent = yield* reports(thread("lead"));
    assert.deepEqual(
      sent.map((report) => [
        report.notification?.summary,
        report.notification?.source.kind === "group_worker" &&
          report.notification.source.workerThreadIds,
      ]),
      [["2 workers finished", [thread("w1"), thread("w2")]]],
    );
    const { runs } = yield* projections.getThreadRecords(thread("lead"), ["runs"]);
    assert.lengthOf(runs, 1);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("holds a worker's report while it waits on background work it started", () =>
  Effect.gen(function* () {
    const { projections, sink, reactor, thread, create, startTurn, endTurn, reports } =
      yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build and test");
    const { providerThreads } = yield* projections.getThreadRecords(thread("worker"), [
      "providerThreads",
    ]);
    const providerThread = providerThreads[0]!;
    const background = (tasks: (typeof providerThread)["pendingBackgroundTasks"]) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:group-report:background:${tasks?.length ?? 0}`),
              type: "provider-thread.updated",
              threadId: run.threadId,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: { ...providerThread, pendingBackgroundTasks: tasks, updatedAt: now },
            },
          ],
        });
      });
    yield* background([{ taskId: "checks", kind: "command", awaited: true }]);
    const waiting = yield* endTurn(run, "waiting", "Committed. The checks run in the background.");
    yield* reactor.handle(waiting);
    assert.lengthOf(yield* reports(thread("lead")), 0);

    // The checks end and wake the worker; that turn's reply is the report.
    yield* background([]);
    const wake = yield* startTurn(thread("worker"), "Checks finished");
    yield* reactor.handle(yield* endTurn(wake, "waiting", "All checks pass."));
    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.text),
      [`worker [finished] (threadId ${thread("worker")}):\nAll checks pass.`],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports at once a worker its lead asked to hear from first, until told otherwise", () =>
  Effect.gen(function* () {
    const { orchestrator, reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("author", thread("lead"));
    yield* create("other", thread("lead"));
    const reportNow = (name: string, now: boolean) =>
      orchestrator.dispatch({
        type: "thread.group.attach",
        commandId: CommandId.make(`command:group-report:report-now:${name}:${now}`),
        threadId: thread("author"),
        parentThreadId: thread("lead"),
        reportNow: now,
      });
    yield* startTurn(thread("other"), "Long job");
    yield* reportNow("first", true);
    const draft = yield* startTurn(thread("author"), "Write the fix");
    yield* reactor.handle(yield* endTurn(draft, "waiting", "Fix written."));
    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => [report.notification?.summary, report.text]),
      [
        [
          "author finished",
          `author [finished] (threadId ${thread("author")}):\nFix written.\n\nStill working: "other". Act on this report if it needs action and reply in one line. Give the full summary after the last one reports.`,
        ],
      ],
    );

    // The next message to it carries no such ask, so its report waits for the group again.
    yield* reportNow("second", false);
    const polish = yield* startTurn(thread("author"), "Polish it");
    yield* reactor.handle(yield* endTurn(polish, "waiting", "Polished."));
    assert.lengthOf(yield* reports(thread("lead")), 1);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("drops the still-working note when a later report joins a queued early one", () =>
  Effect.gen(function* () {
    const { orchestrator, reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("author", thread("lead"));
    yield* create("other", thread("lead"));
    yield* orchestrator.dispatch({
      type: "thread.group.attach",
      commandId: CommandId.make("command:group-report:merge-note:report-now"),
      threadId: thread("author"),
      parentThreadId: thread("lead"),
      reportNow: true,
    });
    // The lead is busy, so the early report queues behind its turn.
    yield* startTurn(thread("lead"), "Coordinate");
    const other = yield* startTurn(thread("other"), "Long job");
    const draft = yield* startTurn(thread("author"), "Write the fix");
    yield* reactor.handle(yield* endTurn(draft, "waiting", "Fix written."));
    const [early] = yield* reports(thread("lead"));
    assert.include(early?.text, 'Still working: "other".');

    yield* reactor.handle(yield* endTurn(other, "waiting", "Job done."));
    const merged = yield* reports(thread("lead"));
    assert.deepEqual(
      merged.map((report) => [report.notification?.summary, report.text]),
      [
        [
          "2 workers finished",
          [
            `author [finished] (threadId ${thread("author")}):\nFix written.`,
            `other [finished] (threadId ${thread("other")}):\nJob done.`,
          ].join("\n\n"),
        ],
      ],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends no report while a worker waits for an answer", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Ask first");
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:group-report:question"),
      type: "runtime-request.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:group-report:question"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    yield* reactor.handle(yield* endTurn(run, "waiting", "Which parser?", [question]));
    assert.lengthOf(yield* reports(thread("lead")), 0);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends no report for an interrupted worker", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Stop me");
    yield* reactor.handle(yield* endTurn(run, "interrupted", "Partial work."));
    assert.lengthOf(yield* reports(thread("lead")), 0);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("wakes a snoozed lead", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, reactor, thread, create, startTurn, endTurn, reports } =
      yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("command:group-report:snooze"),
      threadId: thread("lead"),
      snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
    });
    assert.isNotNull((yield* projections.getThreadRecords(thread("lead"), [])).thread.snoozedUntil);
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* reactor.handle(yield* endTurn(run, "waiting", "Built."));
    assert.lengthOf(yield* reports(thread("lead")), 1);
    assert.isNull((yield* projections.getThreadRecords(thread("lead"), [])).thread.snoozedUntil);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends no report to an archived lead", () =>
  Effect.gen(function* () {
    const { orchestrator, reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("command:group-report:archive"),
      threadId: thread("lead"),
    });
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* reactor.handle(yield* endTurn(run, "waiting", "Built."));
    assert.lengthOf(yield* reports(thread("lead")), 0);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("does not report twice for one run", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    const waiting = yield* endTurn(run, "waiting", "Built.");
    yield* reactor.handle(waiting);
    yield* reactor.handle(waiting);
    // The checkpoint then completes the same run.
    yield* reactor.handle(
      yield* endTurn({ ...run, startedAt: waiting.payload.startedAt }, "completed"),
    );
    assert.lengthOf(yield* reports(thread("lead")), 1);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a failed worker whose next message is held in the queue", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, reactor, thread, create, startTurn, endTurn, reports } =
      yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:group-report:queue-next"),
      threadId: thread("worker"),
      messageId: MessageId.make("message:group-report:queue-next"),
      text: "Then test it",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const { runs } = yield* projections.getThreadRecords(thread("worker"), ["runs"]);
    const queued = runs.find((candidate) => candidate.status === "queued")!;
    const now = yield* DateTime.now;
    // After a provider failure the queue is held until the user resumes it.
    const held = {
      id: EventId.make("event:group-report:held"),
      type: "run.updated",
      threadId: queued.threadId,
      runId: queued.id,
      occurredAt: now,
      payload: { ...queued, queueHeld: true },
    } satisfies OrchestrationV2DomainEvent;
    yield* reactor.handle(yield* endTurn(run, "failed", "The provider failed.", [held]));
    const [report] = yield* reports(thread("lead"));
    assert.equal(report?.notification?.outcome, "failed");
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a worker's success after its failed run is retried", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    const failed = yield* endTurn(run, "failed");
    yield* reactor.handle(failed);
    // A workspace-preparation retry runs the same run id again.
    yield* reactor.handle(
      yield* endTurn({ ...run, startedAt: failed.payload.startedAt }, "waiting", "Built."),
    );
    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.notification?.outcome),
      ["failed", "completed"],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends no report for a run its lead is waiting on in its own turn", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, waitCall, leadRuns } =
      yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* waitCall(leadRun, "worker", "running", { threadId: thread("worker") });
    yield* reactor.handle(yield* endTurn(run, "completed", "Built."));

    assert.lengthOf(yield* reports(thread("lead")), 0);
    assert.deepEqual(
      (yield* leadRuns(thread("lead"))).map((candidate) => candidate.id),
      [leadRun.id],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends no report for a run a finished wait already returned", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("w1", thread("lead"));
    yield* create("w2", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const w1 = yield* startTurn(thread("w1"), "First half");
    const w2 = yield* startTurn(thread("w2"), "Second half");
    yield* waitCall(leadRun, "w1", "running", { threadId: thread("w1"), runId: w1.id });
    yield* reactor.handle(yield* endTurn(w1, "completed", "First half done."));
    yield* TestClock.adjust("1 second");
    yield* waitCall(
      leadRun,
      "w1",
      "completed",
      { threadId: thread("w1"), runId: w1.id },
      { structuredContent: { runId: w1.id, status: "completed", timedOut: false } },
    );
    yield* TestClock.adjust("1 second");
    // w2 stopping later reads the group again; w1's run is still the one the wait returned.
    yield* reactor.handle(yield* endTurn(w2, "waiting", "Second half done."));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => [report.notification?.source, report.text]),
      [
        [
          {
            kind: "group_worker",
            workerThreadIds: [thread("w2")],
            reportKeys: [`${thread("w2")}:${w2.id}:finished`],
          },
          `w2 [finished] (threadId ${thread("w2")}):\nSecond half done.`,
        ],
      ],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("still reports a worker whose wait timed out before it stopped", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* waitCall(leadRun, "worker", "completed", { threadId: thread("worker") });
    yield* TestClock.adjust("1 second");
    yield* reactor.handle(yield* endTurn(run, "waiting", "Built."));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.text),
      [`worker [finished] (threadId ${thread("worker")}):\nBuilt.`],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("sends no report for a worker that stopped after asking its lead", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, askLead, leadRuns } =
      yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* askLead(thread("worker"), thread("lead"), "Which parser should I use?");
    yield* reactor.handle(yield* endTurn(run, "waiting", "Waiting for the lead's answer."));

    assert.lengthOf(yield* reports(thread("lead")), 0);
    assert.deepEqual(
      (yield* leadRuns(thread("lead"))).map((leadRun) => leadRun.userMessageId),
      [MessageId.make(`message:group-report:ask:${thread("worker")}:Which parser should I use?`)],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a worker that kept working long after its message to the lead", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, askLead } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* askLead(thread("worker"), thread("lead"), "Opened the pull request.");
    yield* TestClock.adjust("5 minutes");
    yield* reactor.handle(yield* endTurn(run, "waiting", "Checks are green."));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.text),
      [`worker [finished] (threadId ${thread("worker")}):\nChecks are green.`],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a worker that failed after asking its lead", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, askLead } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* askLead(thread("worker"), thread("lead"), "Which parser should I use?");
    yield* reactor.handle(yield* endTurn(run, "failed", "The provider stopped."));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.notification?.outcome),
      ["failed"],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a run that waits on a request while its lead's wait is in flight", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* waitCall(leadRun, "worker", "running", { threadId: thread("worker") });
    yield* reactor.handle(yield* endTurn(run, "waiting", "Built."));

    assert.lengthOf(yield* reports(thread("lead")), 1);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a worker's run that continued after its lead answered", () =>
  Effect.gen(function* () {
    const { sink, reactor, thread, create, startTurn, endTurn, reports, askLead } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* askLead(thread("worker"), thread("lead"), "Which parser should I use?");
    yield* TestClock.adjust("1 second");
    const answeredAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:group-report:answer"),
          type: "message.updated",
          threadId: thread("worker"),
          runId: run.id,
          occurredAt: answeredAt,
          payload: {
            id: MessageId.make("message:group-report:answer"),
            threadId: thread("worker"),
            runId: run.id,
            nodeId: null,
            role: "user",
            text: "Use the streaming parser.",
            attachments: [],
            streaming: false,
            senderThreadId: thread("lead"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: answeredAt,
            updatedAt: answeredAt,
          },
        },
      ],
    });
    yield* reactor.handle(yield* endTurn(run, "waiting", "Built with the streaming parser."));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.text),
      [`worker [finished] (threadId ${thread("worker")}):\nBuilt with the streaming parser.`],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a run once its lead's wait returned without it and the lead's turn ended", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* waitCall(leadRun, "worker", "running", { threadId: thread("worker") });
    yield* reactor.handle(yield* endTurn(run, "completed", "Built."));
    assert.lengthOf(yield* reports(thread("lead")), 0);

    yield* TestClock.adjust("1 second");
    yield* waitCall(
      leadRun,
      "worker",
      "completed",
      { threadId: thread("worker") },
      { structuredContent: { runId: run.id, status: "running", timedOut: true } },
    );
    yield* reactor.handle(yield* endTurn(leadRun, "completed", "Still waiting."));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.text),
      [`worker [finished] (threadId ${thread("worker")}):\nBuilt.`],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("reports a run whose lead was stopped while its wait was in flight", () =>
  Effect.gen(function* () {
    const { sink, reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("worker", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const run = yield* startTurn(thread("worker"), "Build it");
    yield* waitCall(leadRun, "worker", "running", { threadId: thread("worker") });
    yield* reactor.handle(yield* endTurn(run, "completed", "Built."));
    yield* TestClock.adjust("1 second");
    // The provider closes the open call with the turn, without a result.
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:group-report:wait:cut"),
          type: "turn-item.updated",
          threadId: leadRun.threadId,
          runId: leadRun.id,
          nodeId: leadRun.rootNodeId!,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:group-report:wait:worker"),
            type: "dynamic_tool",
            threadId: leadRun.threadId,
            runId: leadRun.id,
            nodeId: leadRun.rootNodeId!,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "interrupted",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            toolName: "mcp__t3-code__t3_thread_wait",
            input: { threadId: thread("worker") },
          },
        },
      ],
    });
    yield* reactor.handle(yield* endTurn(leadRun, "interrupted"));

    assert.deepEqual(
      (yield* reports(thread("lead"))).map((report) => report.text),
      [`worker [finished] (threadId ${thread("worker")}):\nBuilt.`],
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("still sends the others' report when one worker was already received", () =>
  Effect.gen(function* () {
    const { reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("w1", thread("lead"));
    yield* create("w2", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const w1 = yield* startTurn(thread("w1"), "First half");
    const w2 = yield* startTurn(thread("w2"), "Second half");
    yield* waitCall(leadRun, "w1", "running", { threadId: thread("w1"), runId: w1.id });
    yield* reactor.handle(yield* endTurn(w2, "waiting", "Second half done."));
    assert.lengthOf(yield* reports(thread("lead")), 0);
    yield* reactor.handle(yield* endTurn(w1, "completed", "First half done."));

    const [report, ...others] = yield* reports(thread("lead"));
    assert.lengthOf(others, 0);
    assert.deepEqual(report?.notification?.source, {
      kind: "group_worker",
      workerThreadIds: [thread("w2")],
      reportKeys: [`${thread("w2")}:${w2.id}:finished`],
    });
    assert.equal(report?.text, `w2 [finished] (threadId ${thread("w2")}):\nSecond half done.`);
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect("a queued report is not repeated after the lead's later wait returned it", () =>
  Effect.gen(function* () {
    const { sink, reactor, thread, create, startTurn, endTurn, reports, waitCall } = yield* harness;
    yield* create("lead");
    yield* create("a", thread("lead"));
    yield* create("b", thread("lead"));
    const leadRun = yield* startTurn(thread("lead"), "Coordinate");
    const a = yield* startTurn(thread("a"), "First half");
    const b = yield* startTurn(thread("b"), "Second half");
    yield* reactor.handle(
      yield* waitCall(leadRun, "a", "running", { threadId: thread("a"), runId: a.id }),
    );
    // b's report is held while a works, then queues behind the lead's turn once a stops.
    yield* reactor.handle(yield* endTurn(b, "completed", "Second half done."));
    assert.lengthOf(yield* reports(thread("lead")), 0);
    yield* reactor.handle(yield* endTurn(a, "completed", "First half done."));
    const [queued, ...others] = yield* reports(thread("lead"));
    assert.lengthOf(others, 0);
    assert.deepEqual(queued?.notification?.source, {
      kind: "group_worker",
      workerThreadIds: [thread("b")],
      reportKeys: [`${thread("b")}:${b.id}:finished`],
    });
    const afterSequence = yield* sink.latestSequence();

    // The lead's wait on a returns, then the same turn waits on b and gets b's reply.
    yield* TestClock.adjust("1 second");
    yield* reactor.handle(
      yield* waitCall(
        leadRun,
        "a",
        "completed",
        { threadId: thread("a"), runId: a.id },
        { structuredContent: { runId: a.id, status: "completed", timedOut: false } },
      ),
    );
    yield* reactor.handle(yield* waitCall(leadRun, "b", "running", { threadId: thread("b") }));
    yield* reactor.handle(
      yield* waitCall(
        leadRun,
        "b",
        "completed",
        { threadId: thread("b") },
        { structuredContent: { runId: b.id, status: "completed", timedOut: false } },
      ),
    );
    yield* TestClock.adjust("1 second");
    yield* reactor.handle(yield* endTurn(leadRun, "completed", "Both halves are in."));

    // The queued report's run either starts a lead turn that repeats b's reply, or is cancelled.
    const settled = yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          stored.event.payload.userMessageId === queued!.id &&
          stored.event.payload.status !== "queued",
      ),
      Stream.runHead,
    );
    assert.equal(
      settled._tag === "Some" && settled.value.event.type === "run.updated"
        ? settled.value.event.payload.status
        : undefined,
      "cancelled",
    );
  }).pipe(Effect.provide(layerReactorTest)),
);

it.effect(
  "a queued report stays when the lead's later wait does not say which run it returned",
  () =>
    Effect.gen(function* () {
      const { sink, reactor, thread, create, startTurn, endTurn, reports, waitCall } =
        yield* harness;
      yield* create("lead");
      yield* create("a", thread("lead"));
      yield* create("b", thread("lead"));
      const leadRun = yield* startTurn(thread("lead"), "Coordinate");
      const a = yield* startTurn(thread("a"), "First half");
      const b = yield* startTurn(thread("b"), "Second half");
      yield* reactor.handle(
        yield* waitCall(leadRun, "a", "running", { threadId: thread("a"), runId: a.id }),
      );
      // b's report is held while a works, then queues behind the lead's turn once a stops.
      yield* reactor.handle(yield* endTurn(b, "completed", "Second half done."));
      assert.lengthOf(yield* reports(thread("lead")), 0);
      yield* reactor.handle(yield* endTurn(a, "completed", "First half done."));
      const [queued, ...others] = yield* reports(thread("lead"));
      assert.lengthOf(others, 0);
      assert.deepEqual(queued?.notification?.source, {
        kind: "group_worker",
        workerThreadIds: [thread("b")],
        reportKeys: [`${thread("b")}:${b.id}:finished`],
      });
      const afterSequence = yield* sink.latestSequence();

      // The lead's wait on a returns, then the same turn waits on b and gets b's reply.
      yield* TestClock.adjust("1 second");
      yield* reactor.handle(
        yield* waitCall(
          leadRun,
          "a",
          "completed",
          { threadId: thread("a"), runId: a.id },
          { structuredContent: { runId: a.id, status: "completed", timedOut: false } },
        ),
      );
      yield* reactor.handle(yield* waitCall(leadRun, "b", "running", { threadId: thread("b") }));
      yield* reactor.handle(
        yield* waitCall(leadRun, "b", "completed", { threadId: thread("b") }, {}),
      );
      yield* TestClock.adjust("1 second");
      yield* reactor.handle(yield* endTurn(leadRun, "completed", "Both halves are in."));

      const settled = yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.userMessageId === queued!.id &&
            stored.event.payload.status !== "queued",
        ),
        Stream.runHead,
      );
      assert.equal(
        settled._tag === "Some" && settled.value.event.type === "run.updated"
          ? settled.value.event.payload.status
          : undefined,
        "starting",
      );
    }).pipe(Effect.provide(layerReactorTest)),
);

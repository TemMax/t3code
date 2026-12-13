import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as GroupReportReactor from "./GroupReportReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-group-report-",
});

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatformTest),
    ),
  ),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are not used by group report tests"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
  EffectOutbox.layer,
  ProjectionStore.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ProviderRegistryMock.layer()),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
  Layer.provideMerge(ModelManifest.layerTest),
);

const layerReactorTest = GroupReportReactor.layer.pipe(Layer.provideMerge(layerTest));

const projectId = ProjectId.make("project:group-report");

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const reactor = yield* GroupReportReactor.GroupReportReactor;
  const projects = yield* ProjectService.ProjectService;
  yield* projects.create({
    commandId: CommandId.make("command:group-report:project"),
    projectId,
    title: "Group report",
    workspaceRoot: "/workspace/group-report",
  });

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
          toolName: "mcp__t3-code__t3_thread_wait",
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

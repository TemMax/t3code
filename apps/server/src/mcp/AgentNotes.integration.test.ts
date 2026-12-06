import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as GroupReportReactor from "../orchestration-v2/GroupReportReactor.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const NOTES_HEADER = "Notes from other agents since your last turn";
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:agent-notes");
const STOPPED = new Set(["waiting", "completed", "failed"]);

const providerSnapshot: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [
    { slug: modelSelection.model, name: modelSelection.model, isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "agent-notes-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "agent-notes-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const value = stored.get(name) ?? new Uint8Array(bytes).fill(7);
        stored.set(name, value);
        return value;
      }),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

const layerUnusedScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
  list: () => Effect.succeed({ tasks: [] }),
  subscribeList: () => Stream.succeed({ tasks: [] }),
});

interface StartedTurn {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
}

/** A provider that records each prompt and keeps its turn running until the test ends it. */
const recordingAdapter = (cwd: string, started: Array<StartedTurn>) =>
  ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt: yield* DateTime.now,
              completedAt: null,
            };
            started.push({ turn, providerTurn, events });
            yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn });
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native-thread:${threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.die("unused"),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  }) satisfies ProviderAdapter.ProviderAdapterV2["Service"];

/** The `{ code, message }` a refused tool call returns. */
const refusal = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { readonly code: string; readonly message: string })
    : undefined;
};

const notesHarness = Effect.fn("notesHarness")(function* (name: string) {
  const cwd = yield* checkpointWorkspace(name);
  const started: Array<StartedTurn> = [];
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([recordingAdapter(cwd, started)]);
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjectionStore = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
  const layerOrchestration = ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        layerProjectionStore,
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry, {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
        }),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const layer = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    ),
    McpHttpServer.layerThreadToolkit.pipe(Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({}))),
    GroupReportReactor.layer,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerOrchestration),
    Layer.provide(layerRegistry),
    Layer.provide(ProviderRegistryMock.layer([providerSnapshot])),
    Layer.provide(layerUnusedScheduledTasks),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
    ),
    Layer.provide(
      SecretRequests.layer.pipe(
        Layer.provide(layerMemorySecretStore),
        Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        Layer.provide(layerOrchestration),
      ),
    ),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(HandoffTestkit.layerUnused),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const use = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const server = yield* McpServer.McpServer;
    const reactor = yield* GroupReportReactor.GroupReportReactor;
    const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    let commands = 0;
    const commandId = (label: string) => CommandId.make(`command:${name}:${label}:${++commands}`);
    const thread = (label: string) => ThreadId.make(`thread:${name}:${label}`);

    const create = (label: string, lead?: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: commandId(`create-${label}`),
        threadId: thread(label),
        projectId,
        title: label,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        ...(lead === undefined ? {} : { groupParentThreadId: lead }),
      });

    /** Waits, from now on, for the first domain event that matches. */
    const watch = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(matches),
        Stream.runHead,
        Effect.flatMap((found) => Effect.fromOption(found)),
        Effect.orDie,
        Effect.forkScoped,
      );
    const providerTurnRunning = (threadId: ThreadId) =>
      watch(
        (event) =>
          event.threadId === threadId &&
          event.type === "provider-turn.updated" &&
          event.payload.status === "running",
      );
    /** Drains the effect worker until the thread's provider turn runs. */
    const untilRunning = (threadId: ThreadId, running: Fiber.Fiber<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        yield* worker.drain();
        yield* Fiber.join(running);
        // Ingestion checks turn ownership under this lock after committing the running turn.
        yield* locks.withLock(threadId, Effect.void);
      });

    const startTurn = (threadId: ThreadId, text: string) =>
      Effect.gen(function* () {
        const running = yield* providerTurnRunning(threadId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: commandId(`send-${threadId}`),
          threadId,
          messageId: MessageId.make(`message:${name}:${commands}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* untilRunning(threadId, running);
        return latestTurn(threadId);
      });

    const latestTurn = (threadId: ThreadId) => {
      const turn = started.findLast((entry) => entry.turn.threadId === threadId);
      assert.isDefined(turn, `no provider turn started for ${threadId}`);
      return turn!;
    };
    const prompts = (threadId: ThreadId) =>
      started
        .filter((entry) => entry.turn.threadId === threadId)
        .map((entry) => entry.turn.message.text);

    /** Ends the thread's running turn the way a provider does and returns the run's stop. */
    const endTurn = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const { turn, providerTurn, events } = latestTurn(threadId);
        const stopped = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === turn.runId &&
            STOPPED.has(event.payload.status),
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        const event = yield* Fiber.join(stopped);
        yield* worker.drain();
        return event;
      });

    /** Calls a tool as the agent running in `threadId`. */
    const invokeAs = (threadId: ThreadId, toolName: string, args: Record<string, unknown>) =>
      server.callTool({ name: toolName, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make(`environment:${name}`),
          requestNamespace: `mcp-provider-session:${threadId}`,
          thread: {
            threadId,
            providerSessionId: `mcp-provider-session:${threadId}`,
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    const runs = (threadId: ThreadId) =>
      orchestrator.getThreadProjection(threadId).pipe(Effect.map((projection) => projection.runs));
    const pendingNoteCount = (threadId: ThreadId) =>
      orchestrator.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.pendingNoteCount));
    const groupQuestions = (lead: ThreadId, members: ReadonlyArray<ThreadId>) =>
      projections.listGroupQuestions(lead, members);

    return {
      orchestrator,
      worker,
      reactor,
      thread,
      create,
      startTurn,
      endTurn,
      prompts,
      invokeAs,
      runs,
      pendingNoteCount,
      groupQuestions,
    };
  });
  return { layer, use };
});

describe("agent notes", () => {
  it.live("a worker's note reaches the lead's next prompt once", () =>
    Effect.gen(function* () {
      const { layer, use } = yield* notesHarness("agent-notes-once");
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
      const { layer, use } = yield* notesHarness("agent-notes-queue");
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
      const { layer, use } = yield* notesHarness("agent-notes-report");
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
      const { layer, use } = yield* notesHarness("agent-notes-ask");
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
      const { layer, use } = yield* notesHarness("agent-notes-ask-outside");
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
      const { layer, use } = yield* notesHarness("agent-notes-ask-merge");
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

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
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
import { McpSchema, type McpServer } from "effect/ai";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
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

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
export const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:agent-threads");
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
  clientInfo: { name: "agent-threads-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "agent-threads-test", version: "1.0.0" },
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
          forkThread: ({ sourceProviderThread, targetThreadId }) =>
            Effect.succeed({
              ...sourceProviderThread,
              id: ProviderThreadId.make(`provider-thread:${targetThreadId}`),
              appThreadId: targetThreadId,
              nativeThreadRef: {
                driver,
                nativeId: `native-thread:${targetThreadId}`,
                strength: "strong",
              },
              forkedFrom: { providerThreadId: sourceProviderThread.id },
            }),
        };
      }),
  }) satisfies ProviderAdapter.ProviderAdapterV2["Service"];

/** The `{ code, message }` a refused tool call returns. */
export const refusal = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { readonly code: string; readonly message: string })
    : undefined;
};

/**
 * The real orchestrator and thread tools over a provider that only records what it is sent. Each
 * test passes `McpServer` itself, which only test files and McpHttpServer may import.
 */
export const agentThreadsHarness = Effect.fn("agentThreadsHarness")(function* (
  mcpServer: typeof McpServer.McpServer,
  name: string,
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** Models the provider offers besides `modelSelection`. */
    readonly models?: ServerProvider["models"];
  } = {},
) {
  const cwd = yield* checkpointWorkspace(name);
  const started: Array<StartedTurn> = [];
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([recordingAdapter(cwd, started)]);
  const layerDatabase = SqlitePersistence.layerMemory;
  const providers = [
    { ...providerSnapshot, models: [...providerSnapshot.models, ...(options.models ?? [])] },
  ];
  const layerSettings = ServerSettings.layerTest({
    responseStreamingMode: "turn",
    ...options.settings,
  }).pipe(Layer.orDie);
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
          runContinuationWorker: true,
          serverSettings: layerSettings,
          providers,
        }),
      ),
    ),
    Layer.provideMerge(layerSettings),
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
    Layer.provide(ProviderRegistryMock.layer(providers)),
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
    const server = yield* mcpServer;
    const reactor = yield* GroupReportReactor.GroupReportReactor;
    const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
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
    const endTurn = (threadId: ThreadId, failure?: string) =>
      Effect.gen(function* () {
        const { turn, providerTurn, events } = latestTurn(threadId);
        const status = failure === undefined ? "completed" : "failed";
        const stopped = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === turn.runId &&
            STOPPED.has(event.payload.status),
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status, completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          threadDisposition: "reusable",
          ...(failure === undefined
            ? { status: "completed", failure: null }
            : {
                status: "failed",
                failureItemOrdinal: 90,
                failure: makeProviderFailure({ message: failure }),
              }),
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
      settings,
      projections,
      watch,
      providerTurnRunning,
      untilRunning,
      latestTurn,
      commandId,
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

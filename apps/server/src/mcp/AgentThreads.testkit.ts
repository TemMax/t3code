import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import type * as McpServer from "effect/ai/McpServer";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as GroupReportReactor from "../orchestration-v2/GroupReportReactor.ts";
import * as GroupReviewSource from "../orchestration-v2/GroupReviewSource.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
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

interface StartedTurn {
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
}

/** A provider that records each prompt and keeps its turn running until the test ends it. */
const recordingAdapter = (cwd: string, started: Array<StartedTurn>) =>
  ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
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
            capabilities: CodexProviderCapabilities,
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
          steerTurn: () => Effect.void,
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
  }) satisfies ProviderAdapter.ProviderAdapter["Service"];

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
    readonly reviewSource?: Partial<GroupReviewSource.GroupReviewSource["Service"]>;
  } = {},
) {
  const cwd = yield* checkpointWorkspace(name);
  const started: Array<StartedTurn> = [];
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([recordingAdapter(cwd, started)]);
  const providers = [
    { ...providerSnapshot, models: [...providerSnapshot.models, ...(options.models ?? [])] },
  ];
  const environmentId = EnvironmentId.make(`environment:${name}`);
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerManagedPolicy = ManagedPolicy.layerTest();
  // One settings instance for the orchestrator and the tools, so a test's update reaches both.
  const layerSettings = ServerSettings.layerTest({
    responseStreamingMode: "turn",
    ...options.settings,
  }).pipe(Layer.provide(layerManagedPolicy), Layer.orDie);
  const layerOrchestration = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry, {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          serverSettings: layerSettings,
          providers,
        }),
        layerSettings,
        layerManagedPolicy,
      ),
    ),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: `t3-${name}-` }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(layerPlatform),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
  );
  const layerSupport = Layer.mergeAll(
    McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(
        PeerMcpClient.layer.pipe(
          Layer.provideMerge(PeerLinks.layer),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(layerOrchestration),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(layerPlatform),
    ),
    layerRegistry,
    ProviderRegistryMock.layer(providers),
  );
  const layer = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerGroupReviewToolkit,
    GroupReportReactor.layer,
  ).pipe(
    Layer.provide(
      Layer.succeed(GroupReviewSource.GroupReviewSource, {
        read: () => Effect.die("Unexpected group review"),
        diff: () => Effect.undefined,
        ...options.reviewSource,
      }),
    ),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSupport),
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
          environmentId,
          requestNamespace: `mcp-provider-session:${threadId}`,
          thread: {
            threadId,
            providerSessionId: `mcp-provider-session:${threadId}`,
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(
            options.reviewSource
              ? (["orchestration", "pull-requests"] as const)
              : (["orchestration"] as const),
          ),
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

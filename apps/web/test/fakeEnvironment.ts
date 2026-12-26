// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  OrchestrationV2DispatchCommandError,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ServerConfig } from "@t3tools/contracts/server";
import {
  TeamFlowError,
  type TeamFlowArchiveInput,
  type TeamFlowCatalogEvent,
  type TeamFlowGetInput,
  type TeamFlowHistoryInput,
  type TeamFlowPublishInput,
  type TeamFlowSummary,
  type TeamFlowVersion,
  validateTeamFlow,
  teamFlowLeadModel,
} from "@t3tools/contracts/teamFlow";
import type {
  TeamFlowEditorContext,
  TeamFlowEditorEvent,
  TeamFlowEditorStartInput,
  TeamFlowEditorChatInput,
  TeamFlowEditorEndInput,
  TeamFlowEditorSyncInput,
} from "@t3tools/contracts/teamFlowEditor";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
// After the last visit, so the wake is unseen.
const WOKE_AT = DateTime.makeUnsafe("2026-03-17T20:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    freshContext: true,
    worktreeLaunchWithoutBaseRef: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
    threadStop: true,
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  supportsIssues = false,
  settings: Record<string, unknown> = {},
  scratchWorkspaceRoot?: string,
  agentTeams = false,
  teamFlows = false,
  teamFlowExecution = false,
  teamFlowControl = false,
): ServerConfig => ({
  ...decodeServerConfig({
    environment: {
      ...descriptor,
      capabilities: {
        ...descriptor.capabilities,
        issues: supportsIssues,
        agentTeams,
        agentTeamStrategies: agentTeams,
        agentTeamAdvisor: agentTeams,
        teamFlows,
        teamFlowExecution,
        teamFlowControl,
        teamFlowMigration: teamFlows,
        teamFlowEditorChat: teamFlows,
      },
    },
    auth,
    cwd: "/workspace/render",
    ...(scratchWorkspaceRoot !== undefined ? { scratchWorkspaceRoot } : {}),
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings,
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
let baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
// A server only leaves threads out of the shell when it serves their families.
const serverConfig = (): ServerConfig =>
  threads.some((thread) => thread.olderSettled)
    ? { ...baseServerConfig, shellThreadFamilies: true }
    : baseServerConfig;

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

export interface FakeThread {
  /** Makes this a side chat of that thread. */
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this the chat of a team draft in the team editor. */
  readonly teamEditor?: true;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  /** Makes this a thread whose snooze has ended, which the sidebar marks Woke until it is visited. */
  readonly woke?: true;
  /** Makes this a thread deleted on the server: the shell leaves it out and its detail says so. */
  readonly deleted?: true;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  /** Makes this a thread a linked environment's agent started, delegated from that thread. */
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"];
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

/** A one-turn thread whose agent waits on an answer to one question. */
export function threadWithQuestion(name: string, question: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(`${name}-request`);
  return {
    ...thread,
    items: [
      ...thread.items,
      {
        ...base(thread.id, RunId.make(`${name}-run-0`), `${name}-question`, 2),
        type: "user_input_request",
        requestId,
        responseMode: "message",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question,
            required: true,
            allowCustomAnswer: false,
            options: [{ label: "Continue", value: "continue", description: "Resume work" }],
          },
        ],
      },
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId: NodeId.make(`${name}-node`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: AT,
        resolvedAt: null,
      },
    ],
  };
}

const parentOf = (thread: FakeThread) => thread.sideChatOf ?? thread.providerSubagentOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  return {
    id: thread.id,
    projectId: PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
    ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
    ...(thread.delegatedFrom === undefined ? {} : { delegatedFrom: thread.delegatedFrom }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.providerSubagentOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
      ...(thread.teamEditor ? { teamEditor: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: null,
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest ? "completed" : "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: thread.olderSettled ? "settled" : null,
    settledAt: thread.olderSettled ? AT : null,
    lastVisitedAt: AT,
    deletedAt: null,
    ...(thread.woke ? { snoozedAt: AT, snoozedUntil: WOKE_AT } : {}),
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: thread.id,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      ...(shell.linkOrigin === undefined ? {} : { linkOrigin: shell.linkOrigin }),
      ...(shell.delegatedFrom === undefined ? {} : { delegatedFrom: shell.delegatedFrom }),
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: AT,
      updatedAt: AT,
      archivedAt: null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: AT,
      deletedAt: thread.deleted ? AT : null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: [],
    plans: [],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let shellSubscriber: Queue.Queue<OrchestrationV2ShellStreamItem> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<never, OrchestrationV2DispatchCommandError>;
}> = [];
let sequence = 1;
const shellSnapshot = (): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: {
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects,
    threads: threads.filter((thread) => !thread.olderSettled && !thread.deleted).map(shellOf),
    archivedThreads: [],
  },
});
let vcsStatusSubscriber: Queue.Queue<VcsStatusStreamEvent> | null = null;

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

type ServerConfigEvent = { readonly version: 1; readonly type: "snapshot"; config: ServerConfig };
// The app's connection outlives a test, so a new scenario's config is pushed to it.
const serverConfigSubscribers = new Set<Queue.Queue<ServerConfigEvent>>();
const serverConfigSnapshot = (): ServerConfigEvent => ({
  version: 1,
  type: "snapshot",
  config: serverConfig(),
});
const subscribeServerConfig = () =>
  subscribe([serverConfigSnapshot()], (queue) => {
    serverConfigSubscribers.add(queue);
    return () => serverConfigSubscribers.delete(queue);
  });
const publishServerConfig = () => {
  for (const queue of serverConfigSubscribers) Queue.offerUnsafe(queue, serverConfigSnapshot());
};
const publishSnapshots = () => {
  publishServerConfig();
  if (shellSubscriber !== null) {
    sequence += 1;
    Effect.runSync(Queue.offerAll(shellSubscriber, [shellSnapshot(), { kind: "synchronized" }]));
  }
};

// The environment's team library: published versions, oldest first, and archived team ids.
let teamFlowVersions: ReadonlyArray<TeamFlowVersion> = [];
let teamFlowArchived = new Map<string, string>();
const teamFlowSubscribers = new Set<Queue.Queue<TeamFlowCatalogEvent>>();
let teamEditorContexts: TeamFlowEditorContext[] = [];
let teamEditorProposals = 0;
/** Each saved team's chat, as the server keeps it with the team. */
let teamEditorChats = new Map<string, ThreadId>();
const teamEditorWatchers = new Set<Queue.Queue<TeamFlowEditorEvent>>();
const dropTeamEditorChat = (threadId: ThreadId) => {
  for (const [id, chat] of teamEditorChats) if (chat === threadId) teamEditorChats.delete(id);
};
const teamFlowSummaries = (): ReadonlyArray<TeamFlowSummary> => {
  const latest = new Map<string, TeamFlowVersion>();
  for (const version of teamFlowVersions) {
    const current = latest.get(version.id);
    if (current === undefined || current.version < version.version) latest.set(version.id, version);
  }
  return [...latest.values()].map((version) => {
    const lead = teamFlowLeadModel(version.graph);
    return {
      id: version.id,
      ...(version.migratedFrom && { migratedFrom: version.migratedFrom }),
      name: version.graph.name,
      version: version.version,
      ...(lead && { lead }),
      publishedAt: version.publishedAt,
      archivedAt: teamFlowArchived.get(version.id) ?? null,
    };
  });
};
const teamFlowSummary = (id: string) => teamFlowSummaries().find((flow) => flow.id === id);
const publishTeamFlowEvent = (event: TeamFlowCatalogEvent) => {
  for (const queue of teamFlowSubscribers) Queue.offerUnsafe(queue, event);
};
const teamFlowNotFound = (id: string) =>
  Effect.fail(new TeamFlowError({ reason: "not-found", detail: `No team ${id}.` }));
const setTeamFlowArchived = (id: string, archived: boolean) =>
  Effect.suspend(() => {
    if (teamFlowSummary(id) === undefined) return teamFlowNotFound(id);
    if (archived) teamFlowArchived.set(id, teamFlowArchived.get(id) ?? DateTime.formatIso(AT));
    else teamFlowArchived.delete(id);
    const summary = teamFlowSummary(id)!;
    publishTeamFlowEvent({ type: "upserted", flow: summary });
    return Effect.succeed(summary);
  });

type RpcHandler = (input: never, environmentId: EnvironmentId) => unknown;
const handlers: Record<string, RpcHandler> = {
  [WS_METHODS.teamFlowsSubscribe]: () =>
    subscribe<TeamFlowCatalogEvent>([{ type: "snapshot", flows: teamFlowSummaries() }], (queue) => {
      teamFlowSubscribers.add(queue);
      return () => teamFlowSubscribers.delete(queue);
    }),
  [WS_METHODS.teamFlowsHistory]: ({ id }: TeamFlowHistoryInput) =>
    Effect.suspend(() => {
      const summary = teamFlowSummary(id);
      if (summary === undefined) return teamFlowNotFound(id);
      const versions = teamFlowVersions
        .filter((version) => version.id === id)
        .map((version) => ({
          version: version.version,
          name: version.graph.name,
          publishedAt: version.publishedAt,
        }))
        .toSorted((a, b) => b.version - a.version);
      return Effect.succeed({ summary, versions });
    }),
  [WS_METHODS.teamFlowsGet]: ({ id, version }: TeamFlowGetInput) =>
    Effect.suspend(() => {
      const found = teamFlowVersions.find(
        (candidate) => candidate.id === id && candidate.version === version,
      );
      return found === undefined ? teamFlowNotFound(id) : Effect.succeed(found);
    }),
  // The real store's rules: validation, archive, and publication only on the latest version.
  [WS_METHODS.teamFlowsPublish]: (input: TeamFlowPublishInput) =>
    Effect.suspend(() => {
      const issues = validateTeamFlow(input.graph);
      if (issues.length > 0)
        return Effect.fail(
          new TeamFlowError({ reason: "invalid", detail: issues[0]!.message, issues }),
        );
      const current = input.id === undefined ? undefined : teamFlowSummary(input.id);
      if (input.id !== undefined && current === undefined) return teamFlowNotFound(input.id);
      if (current?.archivedAt != null)
        return Effect.fail(new TeamFlowError({ reason: "archived", detail: "Archived." }));
      if (current !== undefined && current.version !== input.expectedVersion)
        return Effect.fail(
          new TeamFlowError({
            reason: "conflict",
            detail: "A newer version was published.",
            currentVersion: current.version,
          }),
        );
      const migratedFrom = input.migrateFrom?.id ?? current?.migratedFrom;
      const version: TeamFlowVersion = {
        ...(migratedFrom && { migratedFrom }),
        id: input.id ?? `flow-${teamFlowSummaries().length + 1}`,
        version: (current?.version ?? 0) + 1,
        publishedAt: DateTime.formatIso(AT),
        graph: input.graph,
      };
      teamFlowVersions = [...teamFlowVersions, version];
      const summary = teamFlowSummary(version.id)!;
      publishTeamFlowEvent({ type: "upserted", flow: summary });
      return Effect.succeed({ summary, version });
    }),
  [WS_METHODS.teamFlowsArchive]: ({ id }: TeamFlowArchiveInput) => setTeamFlowArchived(id, true),
  [WS_METHODS.teamFlowsRestore]: ({ id }: TeamFlowArchiveInput) => setTeamFlowArchived(id, false),
  // No agent answers here; a test proposes for it with `proposeToTeamEditor`.
  [WS_METHODS.teamFlowsEditorStart]: ({ threadId, teamId, context }: TeamFlowEditorStartInput) =>
    Effect.sync(() => {
      teamEditorContexts.push(context);
      if (teamId === undefined) return { threadId };
      // A team's living chat is never replaced, as on the server.
      const live = teamEditorChats.get(teamId) ?? threadId;
      teamEditorChats.set(teamId, live);
      return { threadId: live };
    }),
  [WS_METHODS.teamFlowsEditorSync]: ({ context }: TeamFlowEditorSyncInput) =>
    Effect.sync(() => {
      teamEditorContexts.push(context);
    }),
  [WS_METHODS.teamFlowsEditorChat]: ({ id }: TeamFlowEditorChatInput) =>
    Effect.sync(() => {
      const threadId = teamEditorChats.get(id);
      return threadId === undefined ? null : { threadId };
    }),
  [WS_METHODS.teamFlowsEditorEnd]: ({ threadId }: TeamFlowEditorEndInput) =>
    Effect.sync(() => dropTeamEditorChat(threadId)),
  [WS_METHODS.teamFlowsEditorWatch]: () =>
    subscribe<TeamFlowEditorEvent>([{ type: "watching", synced: true }], (queue) => {
      teamEditorWatchers.add(queue);
      return () => teamEditorWatchers.delete(queue);
    }),
  // Recorded, and accepted only when the scenario asks, since a pending command holds every
  // later command on its thread. Accepted commands' events never arrive.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    Effect.suspend(() => {
      dispatched.push(command);
      // A deleted thread is no team's chat any more, as on the server.
      if (command.type === "thread.delete") dropTeamEditorChat(command.threadId);
      if (acceptCommands && !holdCommand(command)) {
        if (command.type !== "thread.fork" || shellSubscriber === null)
          return Effect.succeed({ sequence: sequence + 1 });
        const fork: FakeThread = {
          id: command.targetThreadId,
          title: command.title ?? (command.sideChat ? "Side chat" : "Fork"),
          ...(command.sideChat ? { sideChatOf: command.sourceThreadId } : {}),
          runs: [],
          items: [],
        };
        threads = [...threads, fork];
        sequence += 1;
        return Queue.offer(shellSubscriber, {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: shellOf(fork),
        }).pipe(Effect.as({ sequence }));
      }
      const reply = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
      pendingDispatches.push({ command, reply });
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: (_input, environmentId) =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      if (environmentId !== ENVIRONMENT_ID) return () => {};
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (_input, environmentId) =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [shellSnapshot(), { kind: "synchronized" }],
      (queue) => {
        if (environmentId !== ENVIRONMENT_ID) return () => {};
        shellSubscriber = queue;
        return () => {
          if (shellSubscriber === queue) shellSubscriber = null;
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        { kind: "synchronized" },
      ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () =>
    subscribe<VcsStatusStreamEvent>([], (queue) => {
      vcsStatusSubscriber = queue;
      return () => {
        if (vcsStatusSubscriber === queue) vcsStatusSubscriber = null;
      };
    }),
  [WS_METHODS.subscribeServerConfig]: subscribeServerConfig,
};

// Unanswered calls stay pending, like a server that has not replied yet.
const clientOf = (environmentId: EnvironmentId) =>
  new Proxy(handlers, {
    get: (target, method: string) => (input: never) => {
      const handler = target[method];
      if (handler) return handler(input, environmentId);
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    },
  }) as unknown as WsRpcProtocolClient;

const session: Omit<EnvironmentConnectionLease["session"], "client"> = {
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig,
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
};

/**
 * Stands in for client-runtime's ConnectionDriver: every connection opens the session above, so
 * a second registered machine starts with the same project and threads. Live updates reach only
 * the first machine.
 */
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> =>
    // Like the real driver, a connection is not up until its session is ready.
    session.ready.pipe(
      Effect.as({
        prepared: {
          environmentId: entry.target.environmentId,
          label: entry.target.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session: { ...session, client: clientOf(entry.target.environmentId) },
        refusedRouteIds: [],
      }),
    ),
  preflight: () => Effect.succeed(true),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
// The app polls for its environment from import, before a test installs one. Hold that
// first discovery until then, so it neither asks the dev server nor waits for the next poll.
let releaseFirstDiscovery = () => {};
const firstInstall = new Promise<void>((resolve) => (releaseFirstDiscovery = resolve));
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname ===
  "/.well-known/t3/environment"
    ? firstInstall.then(() => globalThis.fetch(input, init))
    : realFetch(input, init);
const encodedDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(descriptor),
);

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "title">>;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly providers?: ReadonlyArray<unknown>;
    readonly settings?: Record<string, unknown>;
    readonly scratchWorkspaceRoot?: string;
    /** Serves the capability; the teams themselves go in `settings`. */
    readonly agentTeams?: boolean;
    /** Serves the team library; `true` starts it empty. Omit for a server without it. */
    readonly teamFlows?:
      | boolean
      | {
          readonly versions: ReadonlyArray<TeamFlowVersion>;
          readonly archivedIds?: ReadonlyArray<string>;
        };
    /** Serves text-only agents, scripts and source steps in team graphs. */
    readonly teamFlowExecution?: boolean;
    /** Keeps every field of team format 3. */
    readonly teamFlowControl?: boolean;
    /** Groups the project with its copy on another machine. */
    readonly repositoryIdentity?: OrchestrationProjectShell["repositoryIdentity"];
  },
): Disposable {
  threads = fixtures;
  baseServerConfig = {
    ...makeServerConfig(
      options?.providers ?? [CODEX_PROVIDER],
      fixtures.some((thread) => (thread.issues?.length ?? 0) > 0),
      options?.settings,
      options?.scratchWorkspaceRoot,
      options?.agentTeams,
      options?.teamFlows !== undefined && options.teamFlows !== false,
      options?.teamFlowExecution === true,
      options?.teamFlowControl === true,
    ),
    keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
  };
  dispatched = [];
  teamEditorContexts = [];
  teamEditorChats = new Map();
  acceptCommands = options?.acceptCommands === true;
  projects = [
    { ...project, repositoryIdentity: options?.repositoryIdentity ?? null },
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  holdCommand = options?.holdCommand ?? (() => false);
  const library = typeof options?.teamFlows === "object" ? options.teamFlows : undefined;
  setTeamFlows(library?.versions ?? [], { archivedIds: library?.archivedIds ?? [] });
  publishSnapshots();
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(encodedDescriptor);
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: AuthStandardClientScopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  releaseFirstDiscovery();
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
      dispatched = [];
      acceptCommands = false;
      projects = [project];
      holdCommand = () => false;
      pendingDispatches = [];
      setTeamFlows([]);
      publishSnapshots();
    },
  };
}

/** Answers the oldest unanswered command with the server's rejection. */
/** Delivers a live event to the open thread's subscription, as the server streams one. */
export function pushThreadEvent(event: OrchestrationV2DomainEvent): void {
  const subscriber = threadSubscribers.get(event.threadId);
  if (subscriber === undefined) throw new Error(`No subscription to thread ${event.threadId}`);
  sequence += 1;
  Effect.runSync(Queue.offer(subscriber, { kind: "event", sequence, event }));
}

export async function rejectPendingCommand(message: string): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
      }),
    ),
  );
}

/** Changes settings as another client's save would, and pushes them to the app. */
export function publishServerSettings(patch: Partial<ServerConfig["settings"]>): void {
  baseServerConfig = {
    ...baseServerConfig,
    settings: { ...baseServerConfig.settings, ...patch },
  };
  publishServerConfig();
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

/** Answers one RPC method with `handler` until disposed. */
export function answerRpc(method: string, handler: RpcHandler): Disposable {
  const previous = handlers[method];
  handlers[method] = handler;
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}

/** The drafts team editors sent for their chats, oldest first. */
export function teamEditorDrafts(): ReadonlyArray<TeamFlowEditorContext> {
  return teamEditorContexts;
}

/** Whether an editor follows its chat yet; a proposal made before that reaches no one. */
export function teamEditorWatched(): boolean {
  return teamEditorWatchers.size > 0;
}

/** A change the editor chat's agent proposes, against the draft last sent unless `against` is given. */
export function proposeToTeamEditor(
  explanation: string,
  graph: TeamFlowEditorContext["graph"],
  against = teamEditorContexts.at(-1)!.graph,
): void {
  const event: TeamFlowEditorEvent = {
    type: "proposal",
    sequence: (teamEditorProposals += 1),
    explanation,
    graph,
    against,
  };
  for (const queue of teamEditorWatchers) Queue.offerUnsafe(queue, event);
}

/** Replaces the team library and pushes the new catalog to the app. */
export function setTeamFlows(
  versions: ReadonlyArray<TeamFlowVersion>,
  options?: { readonly archivedIds?: ReadonlyArray<string> },
): void {
  teamFlowVersions = versions;
  teamFlowArchived = new Map(
    (options?.archivedIds ?? []).map((id) => [id, DateTime.formatIso(AT)]),
  );
  publishTeamFlowEvent({ type: "snapshot", flows: teamFlowSummaries() });
}

/** Replaces a thread as the server would after its events, and pushes the new snapshot to it. */
export function updateFakeThread(thread: FakeThread): void {
  threads = threads.map((candidate) => (candidate.id === thread.id ? thread : candidate));
  sequence += 1;
  const queue = threadSubscribers.get(thread.id);
  if (queue !== undefined) {
    Queue.offerAllUnsafe(queue, [
      { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
      { kind: "synchronized" },
    ]);
  }
  if (shellSubscriber !== null) {
    Queue.offerUnsafe(shellSubscriber, {
      kind: "thread.updated",
      sequence,
      location: "active",
      thread: shellOf(thread),
    });
  }
}

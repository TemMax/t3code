import {
  CommandId,
  TeamFlowProposalError,
  isManagedSettingPath,
  type ModelSelection,
  type RuntimeMode,
  type ServerProvider,
  type ProjectId,
  type TeamFlowEditorChat,
  type TeamFlowEditorChatInput,
  type TeamFlowEditorContext,
  type TeamFlowEditorEndInput,
  type TeamFlowEditorEvent,
  type TeamFlowEditorStartInput,
  type TeamFlowEditorSyncInput,
  type TeamFlowEditorWatchInput,
  type TeamFlowProposal,
  type ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { teamFlowSimulationReport } from "./TeamFlowSimulationReport.ts";
import * as TeamFlowStore from "./TeamFlowStore.ts";
import {
  buildTeamFlowEditorBrief,
  decodeTeamFlowCandidate,
  checkTeamFlowEditorContext,
  checkTeamFlowProposalReply,
  type TeamFlowProposer,
} from "./TeamFlowProposal.ts";

/**
 * How long the chat of a draft that is no saved team's outlives the last editor that watched it. A
 * draft lives only in an editor's window, and a window whose computer sleeps overnight still holds
 * its draft, so the wait is long. A saved team's chat is kept with the team instead
 * (`TeamFlowStore.editorChat`).
 */
const UNWATCHED_GRACE = Duration.hours(24);

/**
 * Follows each message of an editor chat, so every provider's agent knows what the chat is about
 * and reads the draft as it stands now: the person edits it between messages.
 */
export const TEAM_EDITOR_TURN_NOTE = [
  "This chat sits beside the T3 Code team editor, where the person is editing an agent team.",
  'Before you answer about the team or change it, call the `t3_team_draft` tool with action "read" (find it with tool search if it is not listed). Change the team only with its "propose" action, never by editing files. For anything else, work as in any thread.',
].join("\n");

/**
 * Threads the tool listing treats as editor chats. `McpSchema.EnabledWhen` runs outside any
 * service, on every list request, so it reads this set instead of the service below.
 */
const editorThreads = new Set<string>();

/** Whether a thread is an editor chat an editor has opened or watched since the server started. */
export const isTeamEditorThread = (threadId: string | undefined): boolean =>
  threadId !== undefined && editorThreads.has(threadId);

const missing = () =>
  new TeamFlowProposalError({
    reason: "unavailable",
    detail:
      "The team editor has not sent this draft yet. Ask the person to open the team in the editor.",
  });

/**
 * The drafts editor chats are about, as their editors last sent them, and who watches each chat.
 * The draft itself lives in the person's editor: nothing here is stored, and a proposal changes
 * only what the editor is shown.
 */
export class TeamFlowEditorDrafts extends Context.Service<
  TeamFlowEditorDrafts,
  {
    /** Keeps the draft for the thread's agent to read, replacing what the editor sent before. */
    readonly put: (threadId: ThreadId, context: TeamFlowEditorContext) => Effect.Effect<void>;
    /** What the agent reads before it answers. */
    readonly brief: (
      threadId: ThreadId,
      /** What this server's models are set with. */
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<string, TeamFlowProposalError>;
    /** Checks the agent's change against the draft and shows it to the editors watching. */
    readonly propose: (
      threadId: ThreadId,
      reply: { readonly summary: string; readonly graph: string },
      limits: {
        readonly modelSelection: ModelSelection;
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly maxRuntimeMode: RuntimeMode | undefined;
      },
    ) => Effect.Effect<TeamFlowProposal, TeamFlowProposalError>;
    /**
     * Walks the team on the canvas, or the one `graph` stands for, without running anything, and
     * returns the log for the thread's agent.
     */
    readonly simulate: (
      threadId: ThreadId,
      input: { readonly scenario: string | undefined; readonly graph: string | undefined },
    ) => Effect.Effect<string, TeamFlowProposalError>;
    /** Proposals for the thread's draft. While any editor watches, the thread is kept. */
    readonly watch: (threadId: ThreadId) => Stream.Stream<TeamFlowEditorEvent>;
    readonly isWatched: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Threads whose last watcher left. */
    readonly unwatched: Queue.Dequeue<ThreadId>;
    readonly forget: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Runs one change to which chat a team keeps at a time. The RPC handlers are built per
     * connection, and two of them must not both make a chat the same team's.
     */
    readonly linking: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/agentTeams/TeamFlowEditor/TeamFlowEditorDrafts") {}

const makeDrafts = Effect.gen(function* () {
  const contexts = new Map<ThreadId, TeamFlowEditorContext>();
  const watchers = new Map<ThreadId, number>();
  const events = yield* PubSub.unbounded<{
    readonly threadId: ThreadId;
    readonly event: TeamFlowEditorEvent;
  }>();
  const unwatched = yield* Queue.unbounded<ThreadId>();
  const linking = yield* Semaphore.make(1);
  let sequence = 0;

  return TeamFlowEditorDrafts.of({
    put: Effect.fn("TeamFlowEditorDrafts.put")((threadId, context) =>
      Effect.sync(() => {
        editorThreads.add(threadId);
        contexts.set(threadId, context);
      }),
    ),
    brief: Effect.fn("TeamFlowEditorDrafts.brief")(function* (threadId, providers) {
      const context = contexts.get(threadId);
      if (context === undefined) return yield* missing();
      return buildTeamFlowEditorBrief(context, providers);
    }),
    propose: Effect.fn("TeamFlowEditorDrafts.propose")(function* (threadId, reply, limits) {
      const context = contexts.get(threadId);
      if (context === undefined) return yield* missing();
      const { lastDecision: _lastDecision, ...rest } = context;
      const checked = checkTeamFlowProposalReply(
        context,
        limits.modelSelection,
        { explanation: reply.summary, graph: reply.graph },
        limits,
      );
      if (!checked.ok) return yield* checked.error;
      const { proposal } = checked;
      if (proposal.graph === undefined) return proposal;
      // The agent's next edit patches this graph, whether or not an editor has answered yet.
      contexts.set(threadId, { ...rest, proposal: proposal.graph });
      sequence += 1;
      yield* PubSub.publish(events, {
        threadId,
        event: {
          type: "proposal",
          sequence,
          explanation: proposal.explanation,
          graph: proposal.graph,
          against: context.graph,
        },
      });
      return proposal;
    }),
    simulate: Effect.fn("TeamFlowEditorDrafts.simulate")(function* (threadId, input) {
      const context = contexts.get(threadId);
      if (context === undefined) return yield* missing();
      const refuse = (detail: string) =>
        new TeamFlowProposalError({ reason: "invalid-reply", detail });
      const given = input.graph?.trim();
      const candidate =
        given === undefined || given === "" ? undefined : decodeTeamFlowCandidate(context, given);
      if (given !== undefined && given !== "" && candidate === undefined)
        return yield* refuse("The `graph` to simulate does not match the team format.");
      const walked = teamFlowSimulationReport(
        candidate ?? context.proposal ?? context.graph,
        input.scenario,
        candidate !== undefined
          ? "the team in your `graph`, which is not proposed"
          : context.proposal !== undefined
            ? "the pending proposal on the canvas"
            : "the draft",
        DateTime.formatIso(yield* DateTime.now),
      );
      return walked.ok ? walked.report : yield* refuse(walked.problem);
    }),
    watch: (threadId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(events);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              editorThreads.add(threadId);
              watchers.set(threadId, (watchers.get(threadId) ?? 0) + 1);
            }),
            () =>
              Effect.suspend(() => {
                const left = (watchers.get(threadId) ?? 1) - 1;
                if (left > 0) {
                  watchers.set(threadId, left);
                  return Effect.void;
                }
                watchers.delete(threadId);
                return Queue.offer(unwatched, threadId).pipe(Effect.asVoid);
              }),
          );
          return Stream.concat(
            Stream.make<[TeamFlowEditorEvent]>({
              type: "watching",
              synced: contexts.has(threadId),
            }),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((entry) => entry.threadId === threadId),
              Stream.map((entry) => entry.event),
            ),
          );
        }),
      ),
    isWatched: Effect.fn("TeamFlowEditorDrafts.isWatched")((threadId) =>
      Effect.sync(() => (watchers.get(threadId) ?? 0) > 0),
    ),
    unwatched,
    forget: Effect.fn("TeamFlowEditorDrafts.forget")((threadId) =>
      Effect.sync(() => {
        editorThreads.delete(threadId);
        contexts.delete(threadId);
      }),
    ),
    linking: linking.withPermits(1),
  });
});

export const layerDrafts = Layer.effect(TeamFlowEditorDrafts, makeDrafts);

const fail = (reason: TeamFlowProposalError["reason"], detail: string) =>
  new TeamFlowProposalError({ reason, detail });

/**
 * What the editor asks for over RPC: the chat's thread, the draft it is about and its proposals.
 * Built where the RPC handlers are, from their services, so the server's layers stay as they are.
 */
export const makeChats = Effect.gen(function* () {
  const drafts = yield* TeamFlowEditorDrafts;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* TeamFlowStore.TeamFlowStore;
  /**
   * The team each thread is known to be the chat of, so a draft sent again reads no file. A
   * team's chat is never replaced while its thread lives, so what is known here stays true.
   */
  const linked = new Map<ThreadId, string>();

  const teamChat = (teamId: string) =>
    store
      .editorChat(teamId)
      .pipe(
        Effect.mapError((cause) =>
          cause.reason === "not-found"
            ? fail("invalid-input", "The team for the editor chat was not found.")
            : fail("failed", "Could not read the team's chat."),
        ),
      );
  const keepTeamChat = (teamId: string, chat: TeamFlowEditorChat) =>
    store
      .setEditorChat(teamId, chat)
      .pipe(Effect.mapError(() => fail("failed", "Could not save the team's chat.")));

  const deleteThread = Effect.fn("TeamFlowEditorChats.deleteThread")(function* (
    threadId: ThreadId,
  ) {
    linked.delete(threadId);
    yield* drafts.forget(threadId);
    yield* threads
      .dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`team-editor-end:${yield* randomUuidV4}`),
        threadId,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not delete a team editor chat's thread", { threadId, cause }),
        ),
      );
  });

  const editorThread = Effect.fn("TeamFlowEditorChats.editorThread")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => fail("failed", "Could not read the editor chat.")));
    if (shell === null) return null;
    if (shell.lineage.teamEditor !== true || shell.deletedAt !== null)
      return yield* fail("invalid-input", "That thread is not a team editor chat.");
    return shell;
  });
  /** A thread that is gone or deleted is no chat; one that could not be read stays a failure. */
  const liveEditorThread = (threadId: ThreadId) =>
    editorThread(threadId).pipe(
      Effect.catchIf(
        (cause) => cause.reason === "invalid-input",
        () => Effect.succeed(null),
      ),
    );

  /** The thread of the team's chat while that thread lives. */
  const liveTeamChat = Effect.fn("TeamFlowEditorChats.liveTeamChat")(function* (teamId: string) {
    const chat = yield* teamChat(teamId);
    if (chat === null || chat.threadId === null) return null;
    return (yield* liveEditorThread(chat.threadId)) === null ? null : chat.threadId;
  });

  /**
   * Makes the thread the team's chat unless the team has a living one, which is never replaced:
   * the person ends a chat, nothing else does. Answers with the thread that is the team's chat.
   */
  const link = Effect.fn("TeamFlowEditorChats.link")(function* (
    teamId: string,
    threadId: ThreadId,
    projectId: ProjectId,
  ) {
    if (linked.get(threadId) === teamId) return threadId;
    const live = yield* liveTeamChat(teamId);
    if (live !== null && live !== threadId) return live;
    if (live === null) yield* keepTeamChat(teamId, { threadId, projectId });
    linked.set(threadId, teamId);
    return threadId;
  });

  /** Only a person drafts teams, as only a person publishes them. */
  const allowed = Effect.fn("TeamFlowEditorChats.allowed")(function* (caller: TeamFlowProposer) {
    if (caller.person !== true)
      return yield* fail(
        "forbidden",
        "Only a person signed in to this environment can draft teams.",
      );
    if (isManagedSettingPath(settings.managedPolicy, "agentTeams"))
      return yield* fail("forbidden", "Your organization manages agent teams.");
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => fail("failed", "Could not read this environment's settings.")),
    );
    if (!current.enableAgentTeams)
      return yield* fail("forbidden", "Agent teams are turned off in this environment.");
    return current;
  });

  type Allowed = Effect.Success<ReturnType<typeof allowed>>;
  const launch = Effect.fn("TeamFlowEditorChats.launch")(function* (
    input: TeamFlowEditorStartInput,
    current: Allowed,
  ) {
    // A start asked for again, as after a lost reply, finds the chat it already made.
    if ((yield* editorThread(input.threadId)) === null) {
      const project = yield* projects
        .getById(input.projectId)
        .pipe(Effect.mapError(() => fail("failed", "Could not read the project.")));
      if (Option.isNone(project))
        return yield* fail("invalid-input", "The project for the editor chat was not found.");
      const defaults = resolveProjectSettings(current, input.projectId, project.value).settings;
      // The project's own model first; the editor's pick only where the project has none.
      const modelSelection =
        resolveNewThreadModelSelection({
          defaultSelection: defaults.defaultModelSelection,
          fallbackSelection: defaults.fallbackModelSelection,
          providers: yield* providers.getProviders,
          settings: defaults,
          projectId: input.projectId,
          now: DateTime.toEpochMillis(yield* DateTime.now),
        }).selection ?? input.modelSelection;
      if (modelSelection == null)
        return yield* fail("unavailable", "Choose a model for the editor chat.");
      yield* launches
        .launch({
          commandId: CommandId.make(`team-editor-start:${input.threadId}`),
          threadId: input.threadId,
          projectId: input.projectId,
          title: "Team editor",
          titleRenamed: true,
          modelSelection,
          runtimeMode: defaults.defaultRuntimeMode,
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "web",
          teamEditor: true,
        })
        .pipe(
          Effect.mapError((cause) =>
            fail(
              "failed",
              cause._tag === "ThreadManagementProviderInstanceDisabledError"
                ? cause.message
                : "Could not start the editor chat.",
            ),
          ),
        );
    }
    yield* drafts.put(input.threadId, input.context);
    return { threadId: input.threadId };
  });

  return {
    start: Effect.fn("TeamFlowEditorChats.start")(function* (
      input: TeamFlowEditorStartInput,
      caller: TeamFlowProposer,
    ) {
      const current = yield* allowed(caller);
      const invalid = checkTeamFlowEditorContext(input.context);
      if (invalid !== undefined) return yield* invalid;
      const { teamId } = input;
      if (teamId === undefined) return yield* launch(input, current);
      return yield* drafts.linking(
        Effect.gen(function* () {
          // The team's chat, started in another window or found too late here, is the one to use.
          const live = yield* liveTeamChat(teamId);
          if (live !== null && live !== input.threadId) return { threadId: live };
          const made = yield* launch(input, current);
          yield* link(teamId, input.threadId, input.projectId).pipe(
            Effect.tapError(() => deleteThread(input.threadId)),
          );
          return made;
        }),
      );
    }),
    sync: Effect.fn("TeamFlowEditorChats.sync")(function* (
      input: TeamFlowEditorSyncInput,
      caller: TeamFlowProposer,
    ) {
      yield* allowed(caller);
      const shell = yield* editorThread(input.threadId);
      if (shell === null)
        return yield* fail("invalid-input", "The editor chat is no longer there.");
      const invalid = checkTeamFlowEditorContext(input.context);
      if (invalid !== undefined) return yield* invalid;
      yield* drafts.put(input.threadId, input.context);
      // A team that already has a living chat keeps it; this one then stays a draft's chat.
      const { teamId } = input;
      if (teamId !== undefined)
        yield* drafts.linking(link(teamId, input.threadId, shell.projectId));
    }),
    /** The saved team's chat, if its thread is still there. */
    find: Effect.fn("TeamFlowEditorChats.find")(function* (
      input: TeamFlowEditorChatInput,
      caller: TeamFlowProposer,
    ) {
      yield* allowed(caller);
      const chat = yield* teamChat(input.id);
      if (chat === null || chat.threadId === null) return chat;
      return (yield* liveEditorThread(chat.threadId)) === null ? { ...chat, threadId: null } : chat;
    }),
    /** Ends a chat for good: its thread is deleted, and its team remembers only the project. */
    end: Effect.fn("TeamFlowEditorChats.end")(function* (
      input: TeamFlowEditorEndInput,
      caller: TeamFlowProposer,
    ) {
      yield* allowed(caller);
      const shell = yield* liveEditorThread(input.threadId);
      yield* drafts.linking(
        Effect.gen(function* () {
          const teamId = (yield* store.editorChatThreads.pipe(
            Effect.mapError(() => fail("failed", "Could not read the team's chat.")),
          )).get(input.threadId);
          if (teamId !== undefined) {
            const chat = yield* teamChat(teamId);
            if (chat?.threadId === input.threadId)
              yield* keepTeamChat(teamId, { ...chat, threadId: null });
          }
          if (shell !== null) yield* deleteThread(input.threadId);
        }),
      );
    }),
    watch: (input: TeamFlowEditorWatchInput, caller: TeamFlowProposer) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* allowed(caller);
          if ((yield* editorThread(input.threadId)) === null)
            return yield* fail("invalid-input", "The editor chat is no longer there.");
          return drafts.watch(input.threadId);
        }),
      ),
  };
});

/**
 * Deletes the thread of a chat that is no saved team's once no editor has watched it for
 * `UNWATCHED_GRACE`: after its last watcher leaves, and after a start for the threads an earlier
 * server run left behind.
 */
export const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const drafts = yield* TeamFlowEditorDrafts;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const store = yield* TeamFlowStore.TeamFlowStore;

    const deleteUnwatched = Effect.fn("TeamFlowEditor.deleteUnwatched")(function* (
      threadId: ThreadId,
    ) {
      if (yield* drafts.isWatched(threadId)) return;
      // A chat whose team cannot be read is kept: deleting it cannot be undone.
      const kept = yield* store.editorChatThreads.pipe(
        Effect.map((chats) => chats.has(threadId)),
        Effect.orElseSucceed(() => true),
      );
      if (kept) return;
      yield* drafts.forget(threadId);
      yield* threads
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`team-editor-cleanup:${yield* randomUuidV4}`),
          threadId,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not delete a team editor chat's thread", { threadId, cause }),
          ),
        );
    });
    const after = (wait: Duration.Duration, threadId: ThreadId) =>
      Effect.sleep(wait).pipe(Effect.andThen(deleteUnwatched(threadId)));

    yield* forkParked(
      Effect.gen(function* () {
        const snapshot = yield* threads.getShellSnapshot({ location: "active" });
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        // Counted from the chat's last change, so restarts do not keep pushing the deletion back.
        yield* Effect.forEach(
          snapshot.threads.filter((thread) => thread.lineage.teamEditor === true),
          (thread) =>
            Effect.forkScoped(
              after(
                Duration.millis(
                  Math.max(
                    0,
                    DateTime.toEpochMillis(thread.updatedAt) +
                      Duration.toMillis(UNWATCHED_GRACE) -
                      now,
                  ),
                ),
                thread.id,
              ),
            ),
          { discard: true },
        );
        while (true) {
          yield* Effect.forkScoped(after(UNWATCHED_GRACE, yield* Queue.take(drafts.unwatched)));
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Team editor chat cleanup stopped", { cause }),
        ),
      ),
    );
  }),
);

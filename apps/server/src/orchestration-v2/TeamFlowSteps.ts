// A team flow step's turn is an ordinary thread turn that was asked for a result.
import { AGENT_TEAM_SOLO } from "@t3tools/contracts/agentTeam";
import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2WorkflowOrigin,
} from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  addTeamFlowUsage,
  type TeamFlowUsage,
  type ThreadLeanSession,
} from "@t3tools/contracts/teamFlow";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { copyAttachmentsToThread } from "./AttachmentClaims.ts";
import { SESSION_CHANGED_BEFORE_DISPATCH } from "./Orchestrator.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export class TeamFlowStepError extends Schema.TaggedError<TeamFlowStepError>()(
  "TeamFlowStepError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface TeamFlowStepTurn {
  readonly threadId: ThreadId;
  readonly turnId: RunId;
}

export interface TeamFlowStepStart {
  /** The same key is the same turn, however often it is asked for. */
  readonly key: string;
  readonly projectId: ProjectId;
  /** Marks a new thread as this step's, which keeps it out of thread lists. */
  readonly origin: Omit<OrchestrationV2WorkflowOrigin, "environmentId">;
  /** Go on in this thread instead of starting one. */
  readonly thread: ThreadId | undefined;
  readonly expectedLatestRunId?: RunId;
  readonly title: string;
  readonly prompt: string;
  /** The files and references of the user's message, when the prompt carries its text. */
  readonly message?:
    | {
        readonly attachments: ReadonlyArray<ChatAttachment>;
        readonly context: OrchestrationMessageContext | undefined;
      }
    | undefined;
  /** Absent for a step with nothing to choose: its plain reply is its result. */
  readonly outputSchema: Readonly<Record<string, Schema.Json>> | undefined;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy;
  /** The step's agent may start subagents and other threads. */
  readonly subagents: boolean;
  /** The step's agent opens its sessions lean. Used when the step creates its thread. */
  readonly leanSession?: ThreadLeanSession | undefined;
}

/** A thread's latest turn, and the latest one sent to it: its own subagents can wake it again. */
export interface TeamFlowLastTurn {
  readonly latest: RunId;
  readonly sent: RunId;
}

export interface TeamFlowStepResult {
  /** `stopped` is someone ending the turn on purpose; `failed` is the turn dying. */
  readonly ending: "completed" | "failed" | "stopped";
  readonly reply: string;
  readonly output?: unknown;
  readonly tokens?: number;
  /** What the turn used, failed and stopped turns included; absent when nothing was reported. */
  readonly usage?: TeamFlowUsage;
}

/**
 * A turn's main-agent usage as a team flow counts it. A counter the provider left out stays
 * unknown, and a total that leaves out part of the work is marked partial.
 */
function teamFlowTurnUsage(
  usages: ReadonlyArray<TurnTokenUsage | undefined>,
): TeamFlowUsage | undefined {
  let total: TeamFlowUsage | undefined;
  let missing = false;
  for (const usage of usages) {
    if (usage === undefined) {
      missing = true;
      continue;
    }
    const counted: TeamFlowUsage = {
      ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
      ...(usage.cachedInputTokens === undefined
        ? {}
        : { cachedInputTokens: usage.cachedInputTokens }),
      ...(usage.cacheCreationTokens === undefined
        ? {}
        : { cacheCreationTokens: usage.cacheCreationTokens }),
      ...(usage.requests === undefined ? {} : { requests: usage.requests }),
      ...(usage.usageStatus !== "complete" ||
      usage.hasSubagents ||
      (usage.otherUsage?.inputTokens ?? 0) > 0 ||
      (usage.otherUsage?.outputTokens ?? 0) > 0
        ? { partial: true }
        : {}),
    };
    total = addTeamFlowUsage(total, counted);
  }
  return total === undefined || !missing ? total : { ...total, partial: true };
}

/** A thread an agent worked in for an earlier message, as it stands now. */
export interface TeamFlowEarlierSession {
  readonly runtimeMode: RuntimeMode;
  readonly worktreePath: string | null;
}

export interface TeamFlowStepWorkspace {
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

/** Where team flow steps run. The server runs them as threads; tests script them. */
export class TeamFlowSteps extends Context.Service<
  TeamFlowSteps,
  {
    readonly start: (
      input: TeamFlowStepStart,
    ) => Effect.Effect<TeamFlowStepTurn, TeamFlowStepError>;
    /** Waits for the turn to end and, with `subagents`, for the work it started and its answer. */
    readonly result: (
      turn: TeamFlowStepTurn & { readonly subagents: boolean },
    ) => Effect.Effect<TeamFlowStepResult, TeamFlowStepError>;
    /** Stops the turn if it still runs, and every task its thread delegated. */
    readonly interrupt: (
      turn: TeamFlowStepTurn & { readonly reason: string },
    ) => Effect.Effect<void, TeamFlowStepError>;
    /**
     * The thread if a new message can go on in it: undefined when it or its worktree is gone, it
     * is archived, or it does other work than this exact launch.
     */
    readonly earlierSession: (
      threadId: ThreadId,
      launchKey: string,
    ) => Effect.Effect<TeamFlowEarlierSession | undefined, TeamFlowStepError>;
    /** Where a step's thread works, or undefined when the thread or its worktree is gone. */
    readonly workspace: (
      threadId: ThreadId,
    ) => Effect.Effect<TeamFlowStepWorkspace | undefined, TeamFlowStepError>;
    /** The latest turn other than this exact launch, or undefined when the thread is gone or has none. */
    readonly lastTurn: (
      threadId: ThreadId,
      launchKey: string,
    ) => Effect.Effect<TeamFlowLastTurn | undefined, TeamFlowStepError>;
  }
>()("t3/orchestration-v2/TeamFlowSteps") {}

// A turn can run for hours; each look is bounded so a wait that lost its event asks again.
const WAIT_SLICE = Duration.minutes(10);

const failed = (reason: string) => (cause: unknown) =>
  new TeamFlowStepError({
    reason: `${reason}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const digest = yield* Digest.Digest;
  const files = yield* Effect.context<FileSystem.FileSystem | ServerConfig.ServerConfig>();
  const environmentId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  // Thread, message and command ids derive from the key, so a start asked for again after a
  // restart finds the turn it already started.
  const idOf = Effect.fn("TeamFlowSteps.idOf")(function* (key: string) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(key))
      .pipe(Effect.mapError(failed("Could not derive the turn's id")));
    return `team-flow:${Hex.encode(hash)}`;
  });

  const projectOf = Effect.fn("TeamFlowSteps.projectOf")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("Could not read the step's thread")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* new TeamFlowStepError({ reason: `Thread ${threadId} no longer exists.` });
    }
    return shell.projectId;
  });

  /** The user's files as the step's thread keeps them, with the references to them. */
  const messageFor = Effect.fn("TeamFlowSteps.messageFor")(function* (
    threadId: ThreadId,
    message: TeamFlowStepStart["message"],
  ) {
    const attachments = message?.attachments ?? [];
    const copies = yield* copyAttachmentsToThread({ threadId, attachments }).pipe(
      Effect.provide(files),
      Effect.mapError((cause) => new TeamFlowStepError({ reason: cause.message })),
    );
    const context = remapComposerContextAttachments(message?.context, attachments, copies);
    return { attachments: copies, ...(context === undefined ? {} : { context }) };
  });

  const worktreeExists = Effect.fn("TeamFlowSteps.worktreeExists")(function* (path: string) {
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(files));
    return yield* fs.exists(path);
  });

  return TeamFlowSteps.of({
    start: Effect.fn("TeamFlowSteps.start")(function* (input) {
      const id = yield* idOf(input.key);
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      if (input.thread !== undefined) {
        const sent = yield* threads
          .sendToThread({
            projectId: yield* projectOf(input.thread),
            commandId,
            threadId: input.thread,
            messageId,
            text: input.prompt,
            ...(yield* messageFor(input.thread, input.message)),
            modelSelection: input.modelSelection,
            mode: "queue",
            ...(input.expectedLatestRunId === undefined
              ? {}
              : { expectedLatestRunId: input.expectedLatestRunId }),
            ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError((cause) =>
              input.expectedLatestRunId !== undefined &&
              cause._tag === "OrchestratorCommandRejectedError" &&
              cause.cause === SESSION_CHANGED_BEFORE_DISPATCH
                ? new TeamFlowStepError({
                    reason:
                      "The session changed before this step could continue. Choose a fresh session or a different source step.",
                  })
                : failed("Could not send to the step's thread")(cause),
            ),
          );
        return { threadId: input.thread, turnId: sent.run.id };
      }
      const newThreadId = ThreadId.make(id);
      const launched = yield* launches
        .launch({
          commandId,
          threadId: newThreadId,
          projectId: input.projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: "default",
          // A step does its own part; the graph, not the agent, decides who works next.
          ...(input.subagents ? {} : { agentTeamId: AGENT_TEAM_SOLO }),
          ...(input.leanSession === undefined ? {} : { leanSession: input.leanSession }),
          workspaceStrategy: input.workspace,
          initialMessage: {
            messageId,
            text: input.prompt,
            ...(yield* messageFor(newThreadId, input.message)),
            ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId, ...input.origin },
        })
        .pipe(Effect.mapError(failed("Could not start the step's thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new TeamFlowStepError({
          reason: `Thread ${launched.threadId} started without a turn for the step.`,
        });
      }
      return { threadId: launched.threadId, turnId: run.id };
    }),
    result: Effect.fn("TeamFlowSteps.result")(function* (turn) {
      const projectId = yield* projectOf(turn.threadId);
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId,
            threadId: turn.threadId,
            runId: turn.turnId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
            ...(turn.subagents ? { untilDelegatedWorkSettled: true } : {}),
          })
          .pipe(Effect.mapError(failed("Could not wait for the step's turn")));
        const asked = waited.run;
        if (waited.timedOut || asked === null) continue;
        // Its own subagents woke the agent again: the last of those turns has the answer, while a
        // submitted result stays with the turn that was asked for it.
        const run = waited.resultRun ?? asked;
        const worked =
          run.id === asked.id
            ? [run]
            : (yield* threads
                .getThreadRecords(turn.threadId, ["runs"])
                .pipe(Effect.mapError(failed("Could not read the step's turns")))).runs.filter(
                (candidate) =>
                  candidate.ordinal >= asked.ordinal && candidate.ordinal <= run.ordinal,
              );
        const attempts = worked.flatMap((candidate) => candidate.activeAttemptId ?? []);
        if (run.status !== "completed") {
          const { providerTurns } = yield* threads
            .getThreadRecords(turn.threadId, ["providerTurns"], {
              providerTurnAttemptIds: attempts,
            })
            .pipe(Effect.orElseSucceed(() => ({ providerTurns: [] })));
          const usage = teamFlowTurnUsage(
            providerTurns.map((providerTurn) => providerTurn.turnTokenUsage),
          );
          return {
            ending: run.status === "failed" ? "failed" : "stopped",
            reply: "",
            ...(usage === undefined ? {} : { usage }),
          };
        }
        const records = yield* threads
          .getThreadRecords(turn.threadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [run.id],
            turnItemRunId: run.id,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            providerTurnAttemptIds: attempts,
          })
          .pipe(Effect.mapError(failed("Could not read the step's reply")));
        const tokens = records.providerTurns.reduce(
          (sum, providerTurn) =>
            sum +
            (providerTurn.turnTokenUsage?.inputTokens ?? 0) +
            (providerTurn.turnTokenUsage?.outputTokens ?? 0),
          0,
        );
        const usage = teamFlowTurnUsage(
          records.providerTurns.map((providerTurn) => providerTurn.turnTokenUsage),
        );
        return {
          ending: "completed",
          reply: subagentResultForRun(records, run).text,
          ...(asked.output === undefined ? {} : { output: asked.output.value }),
          ...(tokens > 0 ? { tokens } : {}),
          ...(usage === undefined ? {} : { usage }),
        };
      }
    }),
    earlierSession: Effect.fn("TeamFlowSteps.earlierSession")(
      function* (threadId, launchKey) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null)
          return undefined;
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const messageId = yield* idOf(launchKey);
        if (
          runs.some(
            (run) =>
              run.userMessageId !== messageId && !ThreadManagement.isTerminalRunStatus(run.status),
          )
        )
          return undefined;
        const { runtimeMode, worktreePath } = shell;
        if (worktreePath !== null && !(yield* worktreeExists(worktreePath))) return undefined;
        return { runtimeMode, worktreePath };
      },
      Effect.mapError(failed("Could not read the agent's earlier session")),
    ),
    workspace: Effect.fn("TeamFlowSteps.workspace")(
      function* (threadId) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null) return undefined;
        const { worktreePath, branch } = shell;
        if (worktreePath !== null && !(yield* worktreeExists(worktreePath))) return undefined;
        return { worktreePath, branch };
      },
      Effect.mapError(failed("Could not read where the step worked")),
    ),
    lastTurn: Effect.fn("TeamFlowSteps.lastTurn")(
      function* (threadId, launchKey) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null) return undefined;
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        type Run = (typeof runs)[number];
        let latest: Run | undefined;
        // A crash can leave this send committed before its flow records the turn. Let dispatch
        // replay that receipt. Without a receipt the locked latest-turn check still rejects it.
        const messageId = yield* idOf(launchKey);
        for (const run of runs) {
          if (run.userMessageId === messageId) continue;
          if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
        }
        if (latest === undefined) return undefined;
        const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user"],
        });
        const woken = new Set(
          messages.flatMap((message) =>
            message.delegatedCompletion === undefined && message.notification === undefined
              ? []
              : [message.id],
          ),
        );
        let sent: Run = latest;
        for (const run of runs) {
          if (run.userMessageId === messageId || woken.has(run.userMessageId)) continue;
          if (woken.has(sent.userMessageId) || run.ordinal > sent.ordinal) sent = run;
        }
        return { latest: latest.id, sent: sent.id };
      },
      Effect.mapError(failed("Could not read the step's thread")),
    ),
    interrupt: Effect.fn("TeamFlowSteps.interrupt")(function* (turn) {
      const shell = yield* threads
        .getThreadShell(turn.threadId)
        .pipe(Effect.mapError(failed("Could not read the step's thread")));
      if (shell === null) return;
      yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId: turn.threadId,
          runId: turn.turnId,
          followRestart: true,
          commandId: CommandId.make(`team-flow:interrupt:${turn.threadId}:${turn.turnId}`),
          reason: turn.reason,
        })
        .pipe(Effect.mapError(failed("Could not stop the step's turn")));
      yield* threads
        .stopDelegatedTasks({
          threadId: turn.threadId,
          commandId: CommandId.make(`team-flow:stop-tasks:${turn.threadId}:${turn.turnId}`),
          reason: turn.reason,
        })
        .pipe(Effect.mapError(failed("Could not stop the step's subagents")));
    }),
  });
});

export const layer = Layer.effect(TeamFlowSteps, make);

import { assert, describe, it } from "@effect/vitest";
import { CommandId, EnvironmentId, NodeId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { threadShellFromProjection } from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Thread Lifecycle (Settle and Archive)", () => {
  it.effect("rejects settling and expectedEmpty metadata claims while a run is active", () => {
    const story = Story.make({ name: "lifecycle-active-settle" });
    const t1 = Thread.ref("active-settle");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.settle(t1)),
      Story.when(Thread.send(t1, "keep running")),
      Story.turnStarts(t1, "keep running"),

      Story.when(
        Thread.updateMetadata(t1, { worktreePath: "/tmp/reassigned", expectedEmpty: true }),
      ),
      Story.rejected("OrchestratorDispatchError", /is no longer empty/),

      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledOverride);
        assert.isNull(p.thread.settledAt);
        assert.isNotNull(p.thread.unsettledAt);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect.each([
    { name: "a native subagent", work: "subagent" as const, settles: false },
    { name: "an awaited background command", work: "awaited-command" as const, settles: false },
    { name: "an unmarked background command", work: "command" as const, settles: true },
    { name: "a task delegated to another thread", work: "delegated" as const, settles: true },
  ])("settling a completed turn with $name running settles: $settles", ({ work, settles }) => {
    const story = Story.make({ name: `lifecycle-settle-bg-${work}` });
    const t1 = Thread.ref(`settle-bg-${work}`);
    const child = Thread.ref(`settle-bg-child-${work}`);
    return story(
      Story.runningTurn(t1, "start background work"),
      ...(work === "subagent"
        ? [
            Story.emit(
              Provider.turnItem(t1, {
                id: "native-subagent",
                type: "subagent",
                status: "running",
                subagentId: NodeId.make("node:settle-bg-subagent"),
                origin: "provider_native",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                childThreadId: null,
                prompt: "Review the change",
                result: null,
              }),
            ),
            Story.emit(Provider.turnCompleted(t1, { childTurnsContinue: true })),
          ]
        : work === "delegated"
          ? [
              Story.when(Thread.delegate(t1, "delegated work", { as: child })),
              Story.call(Provider.startTurn, { threadId: child, text: /delegated work/ }),
              Story.succeed(Provider.startTurn),
              Story.emit(Provider.turnRunning(child)),
              Story.emit(Provider.turnCompleted(t1)),
            ]
          : [
              Story.emit(
                Provider.backgroundTasks(t1, [
                  {
                    taskId: "bg-cmd",
                    kind: "command",
                    ...(work === "awaited-command" ? { awaited: true } : {}),
                  },
                ]),
              ),
              Story.emit(Provider.turnCompleted(t1)),
            ]),

      Story.when(Thread.settle(t1)),
      ...(settles
        ? [
            Story.call(Provider.unloadThread, { threadId: t1 }),
            Story.succeed(Provider.unloadThread),
            Story.projection(t1, (p) => {
              assert.equal(p.thread.settledOverride, "settled");
            }),
          ]
        : [
            Story.rejected(
              "OrchestratorDispatchError",
              /still running background agents or commands/,
            ),
            Story.projection(t1, (p) => {
              assert.isNull(p.thread.settledOverride);
            }),
          ]),
      ...(work === "delegated"
        ? [
            Story.emit(Provider.turnCompleted(child)),
            Story.call(Provider.startTurn, { threadId: t1 }),
            Story.succeed(Provider.startTurn),
            Story.emit(Provider.turnRunning(t1)),
            Story.emit(Provider.turnCompleted(t1)),
          ]
        : []),
    );
  });

  it.effect("refuses to move a thread to another folder while background work runs", () => {
    const story = Story.make({
      name: "lifecycle-move-background-work",
      providers: {
        codex: {
          driver: "codex",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          hasPendingBackgroundWork: Effect.succeed(true),
        },
      },
    });
    const t1 = Thread.ref("move-with-background-work");
    return story(
      Story.runningTurn(t1, "start a background command"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.updateMetadata(t1, { branch: "feature", worktreePath: "/tmp/feature" })),
      Story.rejected("OrchestratorDispatchError", /still running background agents or commands/),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.worktreePath);
      }),
    );
  });

  it.effect("unsettles a settled native child when the parent resumes its task", () => {
    const story = Story.make({ name: "lifecycle-native-child-resume" });
    const parent = Thread.ref("native-resume-parent");
    const child = Thread.ref("native-resume-child");
    return story(
      Story.runningTurn(parent, "spawn a subagent"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(Provider.nativeChild(parent, { child, status: "completed", result: "done" })),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.settle(child)),
      Story.projection(child, (p) => {
        assert.equal(p.thread.settledOverride, "settled");
      }),

      // Claude's SendMessage continues the same native task on a later parent turn.
      Story.when(Thread.send(parent, "continue that subagent")),
      Story.turnStarts(parent, "continue that subagent"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.projection(child, (p) => {
        assert.isNull(p.thread.settledOverride);
        assert.isNull(p.thread.settledAt);
        // The child has no runs, so its shell presents the runless work as its activity.
        assert.lengthOf(p.runs, 0);
        assert.equal(threadShellFromProjection(p).activityRunStatus, "running");
      }),
      Story.shell(child, (shell, index) => {
        assert.isNull(shell.latestRunId);
        assert.equal(shell.activityRunStatus, "running");
        assert.isNotNull(shell.activityRunStartedAt);
        // Snapshots that omit idle subagents keep it.
        assert.isTrue(index?.mayBeLive);
      }),

      Story.emit(Provider.nativeChild(parent, { child, status: "completed", result: "again" })),
      Story.projection(child, (p) => {
        assert.isNull(threadShellFromProjection(p).activityRunStatus);
      }),
      Story.shell(child, (shell) => {
        assert.isNull(shell.activityRunStatus);
        assert.isNull(shell.activityRunStartedAt);
      }),
    );
  });

  it.effect("settles past held automatic messages but preserves a held user queue", () => {
    const story = Story.make({ name: "lifecycle-settle-held-queue" });
    const t1 = Thread.ref("settle-held");
    const sender = Thread.ref("settle-sender");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(
        Thread.queue(t1, "bg-wake", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
        Thread.queue(t1, "agent-msg", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
        Thread.queue(t1, "scheduled-msg", {
          scheduledTaskId: ScheduledTaskId.make("schedule:settle"),
        }),
      ),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),

      // A stale expectedLatestRunId rejects settling; the latest run id settles and cancels held automatic runs.
      Story.when(Thread.settle(t1, { expectedLatestRunIndex: 0 })),
      Story.rejected("OrchestratorDispatchError", /received another run before settlement/),
      Story.when(Thread.settle(t1, { expectedLatestRunIndex: 3 })),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),
      Story.projection(t1, (p) => {
        assert.isNotNull(p.thread.settledAt);
        assert.isTrue(
          p.runs.every((run) => run.status === "interrupted" || run.status === "cancelled"),
        );
      }),

      // A held user message blocks settling and stays queued.
      Story.when(Thread.unsettle(t1)),
      Story.when(Thread.send(t1, "active-2")),
      Story.call(Provider.startTurn, { threadId: t1, text: /active-2/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(
        Thread.queue(t1, "user-queued"),
        Thread.queue(t1, "agent-queued-2", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /has a queued message/),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.lengthOf(
          p.runs.filter((run) => run.status === "queued"),
          2,
        );
      }),
    );
  });

  it.effect("rejects archiving an idle parent until its delegated child completes", () => {
    const story = Story.make({ name: "lifecycle-archive-delegated-parent" });
    const parent = Thread.ref("archive-parent");
    const child = Thread.ref("archive-child");
    return story(
      Story.runningTurn(parent, "delegate work"),
      Story.when(Thread.delegate(parent, "keep working", { as: child })),
      Story.call(Provider.startTurn, { threadId: child, text: /keep working/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(child)),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.archive(parent)),
      Story.rejected("OrchestratorDispatchError", /has running delegated tasks/),
      Story.projection(parent, (p) => {
        assert.isNull(p.thread.archivedAt);
      }),

      Story.emit(Provider.assistantMessage(child, "Done")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.startTurn, { threadId: parent, text: /Done/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.archive(parent)),
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.projection(parent, (p) => {
        assert.isNotNull(p.thread.archivedAt);
      }),
    );
  });

  it.effect(
    "archives a finished worker for cleanup only while it and its side chats are idle",
    () => {
      const lead = Thread.ref("cleanup-lead");
      const worker = Thread.ref("cleanup-worker");
      const side = Thread.ref("cleanup-side-chat");
      const archive = (
        label: string,
        isStillWanted?: () => boolean,
        check: (archived: boolean) => void = (archived) => assert.isTrue(archived),
      ) =>
        Story.perform(`cleanup archive: ${label}`, ({ orchestrator }) =>
          orchestrator
            .archiveWorkerForCleanup({
              commandId: CommandId.make(`cleanup:${label}`),
              threadId: worker,
              leadThreadId: lead,
              ...(isStillWanted === undefined ? {} : { isStillWanted }),
            })
            .pipe(Effect.map((result) => check(result !== null))),
        );
      const refused = (label: string, reason: RegExp) =>
        Story.perform(`cleanup refused: ${label}`, ({ orchestrator }) =>
          orchestrator
            .archiveWorkerForCleanup({
              commandId: CommandId.make(`cleanup:${label}`),
              threadId: worker,
              leadThreadId: lead,
            })
            .pipe(
              Effect.match({
                onFailure: (error) => assert.match(String(error.cause), reason),
                onSuccess: () => assert.fail("the cleanup archive was not refused"),
              }),
            ),
        );
      const archived = (expected: boolean) =>
        [worker, side].map((threadId) =>
          Story.projection(threadId, ({ thread }) => {
            assert.equal(thread.archivedAt !== null, expected);
          }),
        );
      let checks = 0;
      return Story.make({ name: "lifecycle-worker-cleanup" })(
        Story.when(Thread.create(lead)),
        Story.when(Thread.create(worker, { lead })),
        Story.when(Thread.send(worker, "Do the task")),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(worker)),
        Story.when(Thread.fork(worker, side, { sideChat: true })),

        // A worker with a follow-up that runs, or waits held in its queue, keeps both.
        Story.when(Thread.send(worker, "Follow up")),
        Story.turnStarts(worker, /Follow up$/),
        Story.when(Thread.queue(worker, "And then this")),
        refused("running worker", /active or pending work/),
        Story.runs(worker, ["completed", "running", "queued"]),
        Story.when(Thread.stop(worker)),
        Story.turnInterrupts(worker),
        refused("queued worker", /active or pending work/),
        Story.runs(worker, ["completed", "interrupted", "queued:held"]),
        archived(false),
        Story.when(Thread.cancelQueued(worker)),

        Story.when(Thread.send(side, "A question in the side chat")),
        Story.call(Provider.forkThread, { threadId: side }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(side),
        refused("busy side chat", /Side chat/),
        Story.runs(side, ["running"]),
        archived(false),

        // A side chat that will resume after its usage limit resets is still at work.
        Story.emit(
          Provider.turnFailed(side, {
            message: "Plan limit reached.",
            class: "usage_limit",
            code: "usageLimitExceeded",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.perform("arm the limit recovery", ({ orchestrator }) =>
          Effect.gen(function* () {
            const { runs } = yield* orchestrator.getThreadProjection(side);
            yield* orchestrator.autoArmLimitRecovery({
              commandId: CommandId.make("cleanup:arm-limit"),
              threadId: side,
              limitRecovery: {
                runId: runs[0]!.id,
                resetAt: "1970-01-01T01:00:00.000Z",
                autoResume: true,
                snooze: false,
              },
            });
          }),
        ),
        refused("limited side chat", /limit recovery/),
        archived(false),

        Story.when(Thread.send(side, "Start the dev server")),
        Story.turnStarts(side),
        Story.emit(Provider.commandItem(side, { id: "dev-server", command: "pnpm dev" })),
        Story.emit(Provider.turnCompleted(side)),
        refused("background command", /active or pending work/),
        archived(false),
        Story.emit(
          Provider.commandItem(side, {
            id: "dev-server",
            command: "pnpm dev",
            status: "completed",
          }),
        ),

        Story.when(Thread.detachFromLead(worker)),
        refused("detached worker", /no longer an agent worker/),
        Story.when(Thread.attachToLead(worker, lead)),
        archived(false),

        // The intent passes the checks before the dispatch, then is withdrawn at the commit.
        archive(
          "withdrawn",
          () => {
            checks += 1;
            return checks <= 2;
          },
          (done) => {
            assert.isFalse(done);
            assert.isAtLeast(checks, 3);
          },
        ),
        archived(false),

        archive("idle", () => true),
        archived(true),
        // The archive also releases both native threads.
        ...[worker, side].flatMap((threadId) => [
          Story.call(Provider.unloadThread, { threadId }),
          Story.succeed(Provider.unloadThread),
        ]),
      );
    },
  );

  it.effect("keeps a finished thread working in its shell while a PR watch is active", () => {
    const story = Story.make({ name: "lifecycle-pr-watch-shell" });
    const t1 = Thread.ref("watched-pr");
    const environmentId = EnvironmentId.make("environment:watched-pr");
    return story(
      Story.runningTurn(t1, "babysit the PR"),
      Story.emit(Provider.assistantMessage(t1, "Watching CI")),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.watchPr(t1, 7)),
      Story.shell(t1, (shell) => {
        assert.deepEqual(shell.pendingBackgroundTasks, [
          {
            taskId: "pull-request-watch:github.com/pingdotgg/t3code#7",
            description: "Watching pull request #7",
            kind: "monitor",
            awaited: true,
          },
        ]);
        assert.equal(
          projectThreadAwarenessV2({ environmentId, project: { title: "Project" }, thread: shell })
            ?.phase,
          "running",
        );
      }),

      Story.when(Thread.unwatchPr(t1, 7)),
      Story.shell(t1, (shell) => {
        assert.deepEqual(shell.pendingBackgroundTasks, []);
        assert.equal(
          projectThreadAwarenessV2({ environmentId, project: { title: "Project" }, thread: shell })
            ?.phase,
          "completed",
        );
      }),
    );
  });

  it.effect(
    "dates completion at background-work release rather than the earlier root turn end",
    () => {
      const story = Story.make({ name: "lifecycle-held-completion" });
      const t1 = Thread.ref("held-completion");
      const environmentId = EnvironmentId.make("environment:held-completion");
      let turnCompletedAt: DateTime.Utc | null = null;
      return story(
        Story.runningTurn(t1, "watch the build"),
        Story.emit(
          Provider.backgroundTasks(t1, [{ taskId: "watch", kind: "monitor", awaited: true }]),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          turnCompletedAt = p.runs[0]?.completedAt ?? null;
        }),
        Story.shell(t1, (shell) => {
          assert.equal(
            projectThreadAwarenessV2({
              environmentId,
              project: { title: "Project" },
              thread: shell,
            })?.phase,
            "running",
          );
        }),

        Story.advance("30 seconds"),
        Story.emit(Provider.backgroundTasks(t1, [])),
        Story.shell(t1, (shell) => {
          const awareness = projectThreadAwarenessV2({
            environmentId,
            project: { title: "Project" },
            thread: shell,
          });
          assert.equal(awareness?.phase, "completed");
          assert.isNotNull(turnCompletedAt);
          assert.isDefined(awareness?.updatedAt);
          assert.isTrue(
            DateTime.toEpochMillis(DateTime.makeUnsafe(awareness!.updatedAt)) >
              DateTime.toEpochMillis(turnCompletedAt!),
          );
        }),
      );
    },
  );

  it.effect("keeps visit and mark-unread updates out of thread updatedAt", () => {
    const story = Story.make({ name: "lifecycle-visit-updated-at" });
    const t1 = Thread.ref("visit-updated-at");
    let completedUpdatedAt: DateTime.Utc | null = null;
    return story(
      Story.runningTurn(t1, "finish a turn"),
      Story.emit(Provider.assistantMessage(t1, "Done")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.shell(t1, (shell) => {
        completedUpdatedAt = shell.updatedAt;
      }),

      Story.advance("5 minutes"),
      Story.when(Thread.visit(t1)),
      Story.shell(t1, (shell) => {
        assert.isNotNull(shell.lastVisitedAt);
        assert.deepEqual(shell.updatedAt, completedUpdatedAt);
      }),

      Story.advance("5 minutes"),
      Story.when(Thread.markUnread(t1)),
      Story.shell(t1, (shell) => {
        assert.isNotNull(shell.lastVisitedAt);
        assert.isNotNull(completedUpdatedAt);
        assert.isTrue(
          DateTime.toEpochMillis(shell.lastVisitedAt!) <
            DateTime.toEpochMillis(completedUpdatedAt!),
        );
        assert.deepEqual(shell.updatedAt, completedUpdatedAt);
      }),
    );
  });

  it.effect(
    "exposes only interruptible active runs and clears stale rate limits once a later turn succeeds",
    () => {
      const story = Story.make({ name: "lifecycle-shell-active-and-limit" });
      const t1 = Thread.ref("shell-active-and-limit");
      return story(
        Story.runningTurn(t1, "hit rate limit"),
        Story.shell(t1, (shell) => {
          assert.isNotNull(shell.activeRunId);
        }),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Plan limit reached.",
            class: "usage_limit",
            resetInMs: 60_000,
          }),
        ),
        Story.shell(t1, (shell) => {
          assert.isNull(shell.activeRunId);
          assert.equal(shell.lastError, "Plan limit reached.");
          assert.equal(shell.lastErrorClass, "usage_limit");
          assert.isNotNull(shell.usageLimitResetAt ?? null);
        }),

        // A subsequent successful turn clears the failed-turn limit from the shell.
        Story.when(Thread.send(t1, "retry after limit")),
        Story.turnStarts(t1, "retry after limit"),
        Story.emit(Provider.assistantMessage(t1, "Recovered")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.shell(t1, (shell) => {
          assert.isNull(shell.activeRunId);
          assert.isNull(shell.lastError ?? null);
          assert.isNull(shell.lastErrorClass ?? null);
          assert.isNull(shell.usageLimitResetAt ?? null);
        }),
      );
    },
  );
});

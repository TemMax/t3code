import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EventId, ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { withInlineContext } from "../src/orchestration-v2/ContextHandoffDelivery.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Provider turn startup", () => {
  const story = Story.make({
    name: "provider-turn-start",
    providers: { codex: { supportsResumeTurn: true } },
  });

  it.effect.each([true, false])(
    "continues the original request with native acceptance = %s",
    (accepted) => {
      const thread = Thread.ref("manual-continuation");
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.startTurn, { threadId: thread, text: "Original request" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnInterrupted(thread, accepted ? {} : { promptDropped: true })),
        Story.runs(thread, ["interrupted"]),

        Story.when(Thread.continue(thread)),
        accepted
          ? [
              Story.call(Provider.resumeTurn, { threadId: thread }),
              Story.succeed(Provider.resumeTurn),
              Story.emit(Provider.turnRunning(thread)),
            ]
          : Story.turnStarts(thread, /Original request$/),
        Story.runs(thread, ["interrupted", "running"]),
      );
    },
  );

  it.effect("resends a message that failed on a missing workspace once the thread moves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-moved-" });
      const thread = Thread.ref("missing-workspace");
      yield* story(
        Story.when(Thread.create(thread, { worktreePath: `${cwd}/removed` })),
        Story.when(Thread.send(thread, "Original request")),
        Story.runs(thread, ["failed"]),

        Story.when(Thread.updateMetadata(thread, { worktreePath: cwd })),
        Story.when(Thread.continue(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: /Original request$/, cwd }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.runs(thread, ["failed", "running"]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives actionable guidance when native resume needs a new message", () => {
    const thread = Thread.ref("resume-unsupported");
    return Story.make({ name: "resume-unsupported" })(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.runs(thread, ["interrupted", "failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(
          error?.failure?.message,
          "This provider cannot resume without a new message. Send a message to continue.",
        );
      }),
    );
  });

  it.effect("uses the new steering instruction when a manual continuation is restarted", () => {
    const thread = Thread.ref("steered-continuation");
    return story(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.call(Provider.resumeTurn, { threadId: thread }),
      Story.succeed(Provider.resumeTurn),
      Story.emit(Provider.turnRunning(thread)),

      Story.when(Thread.restart(thread, "New steering instruction")),
      Story.turnInterrupts(thread),
      Story.turnStarts(thread, "New steering instruction"),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(attempts.at(-1)?.reason, "steering_restart");
      }),
    );
  });

  it.effect("carries side-chat context past a rejected prompt and delivers it once", () => {
    const parent = Thread.ref("parent");
    const side = Thread.ref("side");
    return story(
      Story.runningTurn(parent, "Investigate the workspace"),
      Story.emit(Provider.assistantMessage(parent, "SIDE_CHAT_FINDING")),
      Story.when(Thread.fork(parent, side, { sideChat: true })),

      Story.when(Thread.send(side, "First question")),
      Story.call(Provider.startTurn, {
        threadId: side,
        text: /SIDE_CHAT_FINDING[\s\S]*First question/,
      }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
      ),
      Story.runs(side, ["failed"]),
      Story.projection(side, ({ contextHandoffs }) => {
        assert.lengthOf(contextHandoffs, 1);
        assert.isUndefined(contextHandoffs[0]?.delivery);
      }),

      Story.when(Thread.send(side, "Second question")),
      Story.turnStarts(side, /SIDE_CHAT_FINDING[\s\S]*Second question/),
      Story.emit(Provider.turnCompleted(side)),
      Story.projection(side, ({ contextHandoffs, runs }) => {
        assert.equal(contextHandoffs[0]?.delivery?.status, "inline");
        assert.equal(contextHandoffs[0]?.delivery?.runId, runs[1]?.id);
      }),

      Story.when(Thread.send(side, "Follow-up without copied context")),
      Story.turnStarts(side, "Follow-up without copied context"),
    );
  });

  it.effect.each([true, false])(
    "uses the last kept fork boundary while the parent is busy (native capability = %s)",
    (canForkWhileSourceRunning) => {
      const forkStory = Story.make({
        name: "busy-parent-fork",
        providers: {
          codex: { capabilities: { threads: { canForkWhileSourceRunning } } },
        },
      });
      const parent = Thread.ref("fork-parent");
      const child = Thread.ref("fork-child");
      return forkStory(
        Story.runningTurn(parent, "KEPT_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "KEPT_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "DISCARDED_PROMPT")),
        Story.turnStarts(parent, "DISCARDED_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "DISCARDED_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),

        Story.when(Thread.fork(parent, child)),
        Story.when(
          Thread.send(child, "Continue from the fork"),
          Thread.send(parent, "CURRENT_PARENT_WORK"),
        ),
        canForkWhileSourceRunning
          ? [
              Story.call(Provider.forkThread, {
                threadId: child,
                sourceTurnOrdinal: 1,
                sourceTurnOrdinals: [1],
              }),
              Story.succeed(Provider.forkThread),
              ...Story.turnStarts(child, "Continue from the fork"),
            ]
          : Story.turnStarts(
              child,
              /^(?![\s\S]*(?:DISCARDED_HISTORY|CURRENT_PARENT_WORK))[\s\S]*KEPT_HISTORY[\s\S]*Continue from the fork$/,
            ),
        Story.turnStarts(parent, "CURRENT_PARENT_WORK"),
        Story.projection(child, ({ contextTransfers, contextHandoffs }) => {
          assert.deepEqual(
            contextHandoffs[0]?.coveredRunOrdinals,
            canForkWhileSourceRunning ? undefined : { from: 1, to: 1 },
          );
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkWhileSourceRunning ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect("retries session-open failures across backoff delays before failing the run", () => {
    const scripted = Story.make({
      name: "provider-turn-start-open-retry",
      providers: { codex: { scriptOpenSession: true } },
    });
    const retryDelays = [100, 200, 400, 800].map(Duration.millis);
    const openError = Story.fail(
      Provider.openSession,
      ({ driver, providerSessionId }) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId,
          cause: new Error("Session initialization failed"),
        }),
    );
    const thread = Thread.ref("session-open-retry");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Start my work")),
      Story.call(Provider.openSession, { threadId: thread }),
      openError,
      ...retryDelays.flatMap((delay) => [
        Story.runs(thread, ["starting"]),
        Story.advance(delay),
        Story.call(Provider.openSession, { threadId: thread }),
        openError,
      ]),
      Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
        assert.equal(runs.at(-1)?.status, "failed");
        assert.isNull(runs.at(-1)?.startedAt);
        assert.equal(attempts.at(-1)?.status, "failed");
        assert.isNull(attempts.at(-1)?.startedAt);
        assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.title,
          "Provider session failed to open",
        );
      }),
    );
  });

  it.effect(
    "allows an independent provider to start while a turn in the same checkout is running",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-shared-" });
        const concurrent = Story.make({
          name: "shared-checkout-start",
          providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
        });
        const first = Thread.ref("first");
        const second = Thread.ref("second");
        const { codex, claude } = concurrent.providers;
        yield* concurrent(
          Story.when(Thread.create(first, { worktreePath: cwd })),
          Story.when(Thread.send(first, "First provider")),
          Story.call(codex.startTurn, { threadId: first, text: "First provider" }),
          Story.runs(first, ["running"]),

          Story.when(
            Thread.create(second, {
              worktreePath: cwd,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claude"),
                model: "claude-test",
              },
            }),
          ),
          Story.when(Thread.send(second, "Second provider")),
          Story.turnStarts(second, "Second provider", { provider: claude }),
          Story.succeed(codex.startTurn),
          Story.runs(second, ["running"]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("group context", () => {
    const lead = Thread.ref("group-lead");
    const other = Thread.ref("group-other");
    const me = Thread.ref("group-me");
    const prompt = "Next step";
    const summaryFor = (otherState: string, boardUpdates?: string) =>
      [
        'T3 group "Lead" (you are a worker):',
        "- Lead (lead): idle",
        `- Other: ${otherState}`,
        "- Me (you): working",
        ...(boardUpdates === undefined
          ? []
          : [`Board updates: ${boardUpdates}`, "Read the board with t3_thread_board."]),
        "A worker's message to its lead is a note read at the lead's next turn; mode \"ask\" is a question that starts a turn. Read details with t3_thread_read.",
      ].join("\n");
    /** A worker beside a working one and an archived one; the lead has not run. */
    const group = [
      Story.when(Thread.create(lead, { title: "Lead" })),
      Story.when(Thread.create(other, { title: "Other", lead })),
      Story.when(Thread.create(me, { title: "Me", lead })),
      Story.when(Thread.create(Thread.ref("group-archived"), { title: "Archived", lead })),
      Story.when(Thread.archive(Thread.ref("group-archived"))),
      Story.when(Thread.send(other, "Build the API")),
      Story.turnStarts(other),
    ].flat();
    /** The thread's next turn reaches the provider with exactly `text`, then completes. */
    const turn = (threadId: ThreadId, text: string, message = prompt) =>
      [
        Story.when(Thread.send(threadId, message)),
        Story.turnStarts(threadId, text),
        Story.emit(Provider.turnCompleted(threadId)),
      ].flat();
    const otherNote = (text: string) =>
      [
        "Notes from other agents since your last turn. They did not start a turn; answer one with t3_thread_send only if it needs an answer:",
        `- From T3 thread "${other}" ("Other"): ${text}`,
      ].join("\n");
    const pendingNotes = (threadId: ThreadId, expected: ReadonlyArray<string>) =>
      Story.perform(`${threadId} has ${expected.length} pending notes`, ({ projections }) =>
        projections.listPendingThreadNotes(threadId).pipe(
          Effect.map((notes) =>
            assert.deepEqual(
              notes.map(({ text }) => text),
              expected,
            ),
          ),
        ),
      );
    const deliveredNotes = (threadId: ThreadId, runIndexes: ReadonlyArray<number>) =>
      Story.projection(threadId, ({ runs, turnItems }) => {
        assert.deepEqual(
          turnItems.flatMap((item) =>
            item.type === "notification" && item.source.kind === "agent_notes"
              ? [runs.findIndex((run) => run.id === item.runId)]
              : [],
          ),
          runIndexes,
        );
      });

    it.effect("prepends the group summary once and again only after the group changes", () =>
      story(
        ...group,
        ...turn(me, withInlineContext(summaryFor("working"), prompt)),
        ...turn(me, prompt),
        Story.emit(Provider.turnFailed(other, { message: "The build broke." })),
        ...turn(me, withInlineContext(summaryFor("failed"), prompt)),
      ),
    );

    it.effect("lists board topics another member changed since this thread's last summary", () =>
      story(
        ...group,
        Story.when(Thread.writeBoard(lead, "Plan")),
        ...turn(me, withInlineContext(summaryFor("working"), prompt)),
        Story.advance("1 second"),
        Story.when(Thread.writeBoard(other, "API")),
        Story.advance("1 second"),
        Story.when(Thread.writeBoard(lead, "Plan", "Ship the API first")),
        ...turn(
          me,
          withInlineContext(summaryFor("working", '"Plan" by Lead; "API" by Other'), prompt),
        ),
        ...turn(me, prompt),
        ...[0, 1, 2, 3, 4, 5].flatMap((index) => [
          Story.advance("1 second"),
          Story.when(Thread.writeBoard(other, `Note ${index}`)),
        ]),
        ...turn(
          me,
          withInlineContext(
            summaryFor(
              "working",
              '"Note 5" by Other; "Note 4" by Other; "Note 3" by Other; "Note 2" by Other; "Note 1" by Other',
            ),
            prompt,
          ),
        ),
        // The sixth change did not fit, so the next turn still lists it.
        ...turn(me, withInlineContext(summaryFor("working", '"Note 0" by Other'), prompt)),
      ),
    );

    it.effect("leaves out the thread's own board edits", () =>
      story(
        ...group,
        ...turn(me, withInlineContext(summaryFor("working"), prompt)),
        Story.advance("1 second"),
        Story.when(Thread.writeBoard(me, "Mine")),
        ...turn(me, prompt),
        Story.advance("1 second"),
        Story.perform("Other edits the topic", ({ eventSink, projections }) =>
          Effect.gen(function* () {
            const topic = (yield* projections.listBoardTopics(lead)).find(
              ({ title }) => title === "Mine",
            );
            assert.isDefined(topic);
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("event:other-edits-topic"),
                  type: "board.topic-updated",
                  threadId: lead,
                  occurredAt: now,
                  payload: {
                    ...topic,
                    lastEditorThreadId: other,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              ],
            });
          }),
        ),
        ...turn(me, withInlineContext(summaryFor("working", '"Mine" by Other'), prompt)),
      ),
    );

    it.effect("keeps the group summary and the notes for the next prompted turn", () =>
      story(
        ...group,
        ...turn(me, withInlineContext(summaryFor("working"), prompt)),
        Story.when(Thread.send(me, "Original request")),
        Story.turnStarts(me, "Original request"),
        Story.emit(Provider.turnInterrupted(me)),
        Story.when(Thread.note(me, other, "Schema is merged.")),
        Story.emit(Provider.turnFailed(other, { message: "The build broke." })),

        // A resume sends no prompt, so it delivers neither.
        Story.when(Thread.continue(me)),
        Story.call(Provider.resumeTurn, { threadId: me }),
        Story.succeed(Provider.resumeTurn),
        Story.emit(Provider.turnRunning(me)),
        Story.emit(Provider.turnCompleted(me)),
        pendingNotes(me, ["Schema is merged."]),
        deliveredNotes(me, []),
        ...turn(
          me,
          withInlineContext(`${otherNote("Schema is merged.")}\n\n${summaryFor("failed")}`, prompt),
        ),
        pendingNotes(me, []),
        deliveredNotes(me, [3]),

        // A slash command's text goes to the provider alone, so the note waits again.
        Story.when(Thread.note(me, other, "The build is green.")),
        ...turn(me, "/review", "/review"),
        pendingNotes(me, ["The build is green."]),
        ...turn(me, withInlineContext(otherNote("The build is green."), prompt)),
        pendingNotes(me, []),
        deliveredNotes(me, [3, 5]),
      ),
    );

    it.effect("leaves a thread outside any group unchanged", () => {
      const alone = Thread.ref("alone");
      return story(Story.when(Thread.create(alone)), ...turn(alone, prompt));
    });

    it.effect("shows the lead a worker's open question", () =>
      story(
        Story.when(Thread.create(lead, { title: "Lead" })),
        Story.when(Thread.create(other, { title: "Other", lead })),
        ...turn(
          other,
          withInlineContext(
            [
              'T3 group "Lead" (you are a worker):',
              "- Lead (lead): idle",
              "- Other (you): working",
              "A worker's message to its lead is a note read at the lead's next turn; mode \"ask\" is a question that starts a turn. Read details with t3_thread_read.",
            ].join("\n"),
            prompt,
          ),
        ),
        Story.when(Thread.ask(lead, other, "Which base branch?")),
        Story.turnStarts(
          lead,
          /- Other: needs input, asks you: "Which base branch\?"[\s\S]*Ask the user all open questions above in one message, then answer each worker with t3_thread_send\./,
        ),
      ),
    );

    it.effect("prepends notes before the group summary once and marks them delivered", () => {
      const text = withInlineContext(
        `${otherNote("Schema is merged.")}\n\n${summaryFor("working")}`,
        prompt,
      );
      return story(
        ...group,
        Story.when(Thread.note(me, other, "Schema is merged.")),
        Story.when(Thread.send(me, prompt)),
        Story.call(Provider.startTurn, {
          threadId: me,
          text,
          inlineContextLength: text.length - prompt.length,
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(me)),
        Story.emit(Provider.turnCompleted(me)),
        pendingNotes(me, []),
        deliveredNotes(me, [0]),
        ...turn(me, prompt),
        deliveredNotes(me, [0]),
      );
    });

    it.effect("keeps notes pending when the turn start fails", () =>
      story(
        ...group,
        Story.when(Thread.note(me, other, "Schema is merged.")),
        Story.when(Thread.send(me, prompt)),
        Story.call(Provider.startTurn, { threadId: me, text: /Schema is merged\./ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
        ),
        Story.runs(me, ["failed"]),
        pendingNotes(me, ["Schema is merged."]),
        deliveredNotes(me, []),

        Story.when(Thread.send(me, prompt)),
        Story.turnStarts(me, /Schema is merged\.[\s\S]*Next step$/),
        pendingNotes(me, []),
        deliveredNotes(me, [1]),
      ),
    );

    it.effect("keeps notes pending when marking them delivered fails", () => {
      let storeFails = false;
      return Story.make({
        name: "notes-delivery-fails",
        wrapProjectionStore: (store) => ({
          ...store,
          listPendingThreadNotes: (threadId) =>
            storeFails
              ? Effect.die("the event store is unavailable")
              : store.listPendingThreadNotes(threadId),
        }),
      })(
        ...group,
        Story.when(Thread.note(me, other, "Schema is merged.")),
        Story.when(Thread.send(me, prompt)),
        Story.call(Provider.startTurn, { threadId: me, text: /Schema is merged\./ }),
        Story.perform("the store goes away", () => Effect.sync(() => void (storeFails = true))),
        Story.succeed(Provider.startTurn),
        Story.perform("the store is back", () => Effect.sync(() => void (storeFails = false))),
        Story.emit(Provider.turnRunning(me)),
        Story.emit(Provider.turnCompleted(me)),
        Story.runs(me, ["completed"]),
        pendingNotes(me, ["Schema is merged."]),

        Story.when(Thread.send(me, prompt)),
        Story.turnStarts(me, /Schema is merged\.[\s\S]*Next step$/),
        pendingNotes(me, []),
      );
    });
  });
});

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const openError = (requiresSignIn = false) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause: new Error("Session initialization failed"),
      }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

describe("Regressions: Provider turn startup", () => {
  it.effect.each([
    { carriesOver: "nothing", recovers: false },
    { carriesOver: "a turn run here", recovers: true },
  ] as const)(
    "[#64835] an import with $carriesOver to carry over, whose load fails, moves to a fresh session: $recovers",
    ({ recovers }) => {
      const thread = Thread.ref("imported-session");
      const ref = {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "original",
        strength: "strong",
      } as const;
      const resume = [
        Story.call(Provider.resumeThread, { threadId: thread, nativeThreadId: ref.nativeId }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("import"),
            }),
        ),
      ];
      return Story.make({
        name: "imported-session",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.when(Thread.create(thread, { importedNativeThread: { ref } })),
        ...(recovers
          ? [
              Story.when(Thread.send(thread, "Earlier constraints")),
              Story.call(Provider.resumeThread, { threadId: thread }),
              Story.succeed(Provider.resumeThread),
              Story.turnStarts(thread, "Earlier constraints"),
              Story.emit(Provider.turnCompleted(thread)),
              Story.emit(Provider.streamEnded(thread)),
            ]
          : []),
        Story.when(Thread.send(thread, "Continue here")),
        resume,
        recovers
          ? Story.turnStarts(thread, /Earlier constraints[\s\S]*Continue here/)
          : [
              ...retryDelays.flatMap((delay) => [Story.advance(delay), ...resume]),
              Story.runs(thread, ["failed"]),
              Story.projection(thread, ({ providerThreads }) => {
                assert.deepEqual(
                  providerThreads.map((item) => [item.status, item.nativeThreadRef]),
                  [["not_loaded", ref]],
                );
              }),
            ],
      );
    },
  );

  it.effect(
    "[#59997] a failed native resume restores prompts before the latest completed run",
    () => {
      const parent = Thread.ref("resume-source");
      const thread = Thread.ref("resume-older-prompts");
      return Story.make({
        name: "resume-older-prompts",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.runningTurn(parent, "Original constraints"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, thread)),
        Story.when(Thread.send(thread, "Keep the first decision")),
        Story.call(Provider.forkThread, { threadId: thread }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(thread, "Keep the first decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Keep the second decision")),
        Story.turnStarts(thread, "Keep the second decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),
        Story.when(Thread.send(thread, "Continue here")),
        Story.call(Provider.resumeThread, { threadId: thread }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("missing"),
            }),
        ),
        Story.turnStarts(
          thread,
          /Keep the first decision[\s\S]*Keep the second decision[\s\S]*Continue here/,
        ),
        Story.projection(thread, ({ contextHandoffs }) => {
          assert.equal(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          assert.deepEqual(contextHandoffs.at(-1)?.coveredRunOrdinals, { from: 1, to: 2 });
        }),
      );
    },
  );

  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });

  it.effect("[#63941] two Stops during the start keep the native session", () => {
    const thread = Thread.ref("stopped-twice-during-start");
    const stoppedStart = (text: string) => [
      Story.when(Thread.send(thread, text)),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
    ];
    return Story.make({ name: "stopped-twice-during-start" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      ...stoppedStart("First stopped"),
      ...stoppedStart("Second stopped"),
      Story.when(Thread.send(thread, "Continue here")),
      Story.turnStarts(thread, /Continue here$/),
      Story.projection(thread, ({ providerThreads, turnItems }) => {
        assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, `native:codex:${thread}`);
        assert.isFalse(turnItems.some((item) => item.type === "handoff"));
      }),
    );
  });

  // Codex keeps a rejected input in its native thread, so every later turn on it fails too.
  it.effect.each([
    {
      name: "encrypted history",
      code: "invalid_encrypted_content",
      message: "Encrypted content could not be verified",
    },
    {
      name: "[#56619] audio input too long",
      code: "badRequest",
      message:
        "The audio input is too long. Please remove or replace the affected audio attachment and try again.",
    },
    {
      name: "[#61812] audio data URL too long",
      code: "other",
      message:
        '{"type":"error","status":400,"error":{"message":"Invalid \'input[6].content[2].audio_url\': string too long. Expected a string with maximum length 52428800, but got a string with length 52437814 instead.","type":"invalid_request_error","param":"input[6].content[2].audio_url","code":"string_above_max_length"}}',
    },
    {
      name: "audio input not supported by the model",
      code: "other",
      message:
        '{"error":{"code":"invalid_value","message":"Audio input is not supported by this model.","param":"input","type":"invalid_request_error"}}',
    },
  ])("leaves the native thread after Codex rejects its stored input ($name)", (row) => {
    const thread = Thread.ref("rejected-native-input");
    return Story.make({ name: "rejected-native-input" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "Summarize the attached recordings")),
      Story.turnStarts(thread, "Summarize the attached recordings"),
      Story.emit(Provider.turnFailed(thread, { code: row.code, message: row.message })),
      Story.runs(thread, ["completed", "failed"]),

      Story.when(Thread.send(thread, "Text only follow-up")),
      Story.turnStarts(thread, /Text only follow-up$/),
      Story.projection(thread, ({ providerThreads }) => {
        assert.match(
          providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
          new RegExp(`^native:codex:${thread}:fresh-\\d+$`),
          "the follow-up must leave the native thread that holds the rejected input",
        );
      }),
    );
  });

  it.effect("[#59206] Codex does not get another thread's full message as user input", () => {
    const thread = Thread.ref("inter-thread-receiver");
    const body = `MARKER_UPDATE_BODY ${"recognizable update text ".repeat(80)}`;
    return Story.make({
      name: "inter-thread-receiver",
      providers: { codex: { prefersMessageReferences: true } },
    })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.send(thread, body, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("inter-thread-sender"),
        }),
      ),
      // Codex keeps every user message verbatim across compactions, so the body must not be one.
      Story.turnStarts(
        thread,
        /^(?![\s\S]*MARKER_UPDATE_BODY)[\s\S]*t3_thread_read .*"itemId":"turn-item:message:/,
      ),
    );
  });
});

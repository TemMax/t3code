import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { makeKimiPromptOutcomeWatch } from "./kimiAcp.ts";
import { kimiUsageWindows } from "./kimiUsageLimits.ts";
import {
  extractKimiSubagentUpdate,
  makeKimiSubagents,
  normalizeKimiToolCall,
} from "./kimiSubagents.ts";

const SESSION_ID = "session_06abd65a-ab8c-4f7a-a504-9b105fc7cd0d";
const endTurn = { stopReason: "end_turn" } as const;
// Records trimmed from Kimi Code 2.5.3's wire.jsonl after the follow-up model request failed.
const failedTurn = (turnId: number) =>
  JSON.stringify({
    type: "turn.ended",
    agentId: "main",
    turnId,
    reason: "failed",
    error: {
      code: "provider.overloaded",
      message: "upstream overloaded",
      name: "APIProviderOverloadedError",
      details: { statusCode: 500 },
      retryable: true,
    },
    durationMs: 138873,
    time: 1794813146537,
  }) + "\n";
const completedTurn = (turnId: number) =>
  JSON.stringify({ type: "turn.ended", agentId: "main", turnId, reason: "completed" }) + "\n";
const usageRecord = (agentId: string, usageScope: string, usage: Record<string, number | string>) =>
  JSON.stringify({
    type: "usage.record",
    agentId,
    model: "kimi-code/kimi-for-coding",
    usage: { inputCacheCreation: 0, ...usage },
    usageScope,
    time: 1794813146537,
  }) + "\n";

it("keeps plan windows separate from Kimi Code's share of the monthly allowance", () => {
  const usages = {
    limit5h: { usedRatio: 0.36, resetAt: "2026-12-15T16:00:00+01:00" },
    monthTotal: { usedRatio: 0.17 },
    monthCode: { usedRatio: 0.08 },
  };
  assert.deepStrictEqual(kimiUsageWindows(usages), [
    {
      id: "kimi_limit5h",
      kind: "session",
      label: "5h",
      usedPercent: 36,
      windowDurationMins: 300,
      resetsAt: "2026-12-15T15:00:00.000Z",
    },
    {
      id: "kimi_monthTotal",
      kind: "monthly",
      label: "Monthly",
      usedPercent: 17,
      windowDurationMins: 43200,
      kimiCodeUsedPercent: 8,
    },
  ]);
  assert.deepStrictEqual(
    kimiUsageWindows({ monthTotal: { usedRatio: 0.1 }, monthCode: { usedRatio: 0.4 } }),
    [
      {
        id: "kimi_monthTotal",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 10,
        windowDurationMins: 43200,
        kimiCodeUsedPercent: 10,
      },
    ],
  );
  assert.deepStrictEqual(kimiUsageWindows({ monthCode: { usedRatio: 0.4 } }), []);
  assert.deepStrictEqual(kimiUsageWindows({ monthTotal: { usedRatio: 0.1 }, monthCode: {} })[0], {
    id: "kimi_monthTotal",
    kind: "monthly",
    label: "Monthly",
    usedPercent: 10,
    windowDurationMins: 43200,
  });
  assert.deepStrictEqual(kimiUsageWindows({ limit7d: { usedRatio: 1.02, resetAt: "unknown" } }), [
    {
      id: "kimi_limit7d",
      kind: "weekly",
      label: "7d",
      usedPercent: 100,
      windowDurationMins: 10080,
    },
  ]);
});

it.layer(NodeServices.layer)("makeKimiPromptOutcomeWatch", (it) => {
  it.effect(
    "follows a background Agent through its parent call, even when a sibling finishes first",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const agents = path.join(home, "sessions", "wd_proj", SESSION_ID, "agents");
        const main = path.join(agents, "main", "wire.jsonl");
        for (const dir of ["main", "agent-0"])
          yield* fs.makeDirectory(path.join(agents, dir), { recursive: true });
        const line = (record: unknown) => JSON.stringify(record) + "\n";
        const tool = normalizeKimiToolCall({
          toolCallId: "0:call",
          status: "completed",
          data: {
            title: "Launching background coder agent: Test task",
            rawInput: { description: "Test task", prompt: "check", run_in_background: true },
            rawOutput:
              "task_id: agent-t\nstatus: running\nagent_id: agent-0\nactual_subagent_type: coder",
          },
        });
        const update = extractKimiSubagentUpdate(tool, SESSION_ID);
        assert.isDefined(update);
        assert.strictEqual(update.status, "running");
        assert.notStrictEqual(
          update.nativeTaskId,
          extractKimiSubagentUpdate(tool, "other")?.nativeTaskId,
        );
        const { nativeTaskId } = update;
        const tracker = yield* makeKimiSubagents();
        tracker.startPrompt(SESSION_ID, main, 0n);
        const spawn = {
          type: "subagent.spawned",
          subagentId: "agent-0",
          parentToolCallId: "call",
          model: "mock",
          time: 5,
        };
        yield* fs.writeFileString(
          main,
          [
            { type: "turn.prompt", turnId: 0 },
            spawn,
            { ...spawn, subagentId: "agent-1", parentToolCallId: "other" },
            { type: "subagent.completed", subagentId: "agent-1", resultSummary: "wrong" },
          ]
            .map(line)
            .join(""),
        );
        const query = { sessionId: SESSION_ID, nativeTaskIds: [nativeTaskId] };
        assert.deepStrictEqual(yield* tracker.subagentsOutlivingPrompt(query), [nativeTaskId]);
        const event = {
          type: "content.part",
          uuid: "answer",
          part: { type: "text", text: "done" },
        };
        yield* fs.writeFileString(
          path.join(agents, "agent-0", "wire.jsonl"),
          line({ type: "context.append_loop_event", agentId: "agent-0", time: 6, event }),
        );
        assert.deepStrictEqual(
          yield* tracker.readSubagentTranscript({
            sessionId: SESSION_ID,
            nativeTaskId,
            childSessionId: null,
            launch: update,
            siblings: [],
            finalize: true,
          }),
          {
            model: "mock",
            entries: [{ kind: "assistant_message", itemId: "answer", text: "done" }],
          },
        );
        yield* fs.writeFileString(
          main,
          line({ type: "subagent.completed", subagentId: "agent-0", resultSummary: "done" }),
          { flag: "a" },
        );
        assert.deepStrictEqual(yield* tracker.subagentsOutlivingPrompt(query), [
          { nativeTaskId, status: "completed", result: "done" },
        ]);
      }),
  );

  it.effect("reports only the turn this prompt ended, once Kimi writes its outcome", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const agentDirectory = path.join(home, "sessions", "wd_proj_1", SESSION_ID, "agents", "main");
      yield* fileSystem.makeDirectory(agentDirectory, { recursive: true });
      const wire = path.join(agentDirectory, "wire.jsonl");
      // An earlier turn's failure is history, not this prompt's outcome.
      yield* fileSystem.writeFileString(wire, failedTurn(0));
      const append = (text: string) => fileSystem.writeFileString(wire, text, { flag: "a" });
      // Signals once a poll has closed the log, so the check is already waiting for its next poll.
      const polls = yield* Queue.unbounded<void>();
      const { watch } = yield* makeKimiPromptOutcomeWatch(home).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          open: (path, options) =>
            Effect.addFinalizer(() => Queue.offer(polls, undefined)).pipe(
              Effect.andThen(fileSystem.open(path, options)),
            ),
        }),
      );

      const completed = yield* watch(SESSION_ID);
      yield* append(completedTurn(1));
      assert.isUndefined(yield* completed(endTurn));
      yield* Queue.take(polls);

      // Kimi answers the prompt before `turn.ended` reaches disk.
      const failed = yield* watch(SESSION_ID);
      yield* append(failedTurn(2).slice(0, 40));
      const pending = yield* failed(endTurn).pipe(Effect.forkChild);
      yield* Queue.take(polls);
      yield* append(failedTurn(2).slice(40));
      yield* TestClock.adjust("50 millis");
      assert.deepStrictEqual(yield* Fiber.join(pending), {
        class: "provider_error",
        message: "upstream overloaded",
        code: "provider.overloaded",
        retryable: true,
      });
    }),
  );

  it.effect("counts each request of the session log once, in the turn that ran it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const agentDirectory = path.join(home, "sessions", "wd_proj_1", SESSION_ID, "agents", "main");
      yield* fileSystem.makeDirectory(agentDirectory, { recursive: true });
      const wire = path.join(agentDirectory, "wire.jsonl");
      // Requests from before this runtime's first prompt are history.
      yield* fileSystem.writeFileString(
        wire,
        usageRecord("main", "turn", { inputOther: 5000, output: 500 }) + completedTurn(0),
      );
      const append = (text: string) => fileSystem.writeFileString(wire, text, { flag: "a" });
      const turnPrompt = (agentId = "main") =>
        JSON.stringify({ type: "turn.prompt", agentId }) + "\n";
      const { watch, readTurnUsage } = yield* makeKimiPromptOutcomeWatch(home);
      assert.isUndefined(yield* readTurnUsage(SESSION_ID, true));

      // Records trimmed from Kimi Code 2.10.0: a prompt whose reply Kimi continued in the same
      // turn after a background agent ended, then the reply it started on its own afterwards.
      yield* watch(SESSION_ID);
      yield* append(
        turnPrompt() +
          usageRecord("main", "turn", { inputOther: 569, output: 127, inputCacheRead: 17152 }) +
          // A subagent's, a compaction's and a prompt prediction's requests are not this turn's.
          usageRecord("agent-0", "turn", { inputOther: 115, output: 14 }) +
          usageRecord("main", "session", { inputOther: 700, output: 300 }) +
          usageRecord("main", "prediction", { inputOther: 50, output: 5 }) +
          usageRecord("main", "turn", { inputOther: 407, output: 13, inputCacheRead: 17664 }) +
          completedTurn(0) +
          turnPrompt(),
      );
      assert.deepStrictEqual(yield* readTurnUsage(SESSION_ID, true), {
        totalTokens: 35_932,
        inputTokens: 35_792,
        outputTokens: 140,
        cachedReadTokens: 34_816,
      });
      yield* append(
        usageRecord("main", "turn", { inputOther: 406, output: 14, inputCacheRead: 17920 }) +
          completedTurn(1),
      );
      assert.deepStrictEqual(yield* readTurnUsage(SESSION_ID, true), {
        totalTokens: 18_340,
        inputTokens: 18_326,
        outputTokens: 14,
        cachedReadTokens: 17_920,
      });
      assert.isUndefined(yield* readTurnUsage(SESSION_ID, true));

      // Kimi 2.10.0 fails the prompt over RPC; the requests made before the error still count.
      yield* append(
        turnPrompt() +
          usageRecord("main", "turn", { inputOther: 17742, output: 249 }) +
          failedTurn(2),
      );
      assert.deepStrictEqual(yield* readTurnUsage(SESSION_ID, false), {
        totalTokens: 17_991,
        inputTokens: 17_742,
        outputTokens: 249,
      });

      // An interrupted turn takes the request Kimi logs while it unwinds.
      yield* append(turnPrompt() + usageRecord("main", "turn", { inputOther: 300, output: 20 }));
      const interrupted = yield* readTurnUsage(SESSION_ID, false).pipe(Effect.forkChild);
      yield* append(
        usageRecord("main", "turn", { inputOther: 100, output: 5 }) +
          JSON.stringify({ type: "turn.ended", agentId: "main", turnId: 3, reason: "cancelled" }) +
          "\n",
      );
      yield* TestClock.adjust("50 millis");
      assert.deepStrictEqual(yield* Fiber.join(interrupted), {
        totalTokens: 425,
        inputTokens: 400,
        outputTokens: 25,
      });

      // Kimi estimates a request whose provider sent no usage; such a turn reports none.
      yield* append(
        turnPrompt() +
          usageRecord("main", "turn", { inputOther: 900, output: 30, source: "estimated" }) +
          completedTurn(4),
      );
      assert.isUndefined(yield* readTurnUsage(SESSION_ID, true));
    }),
  );
});

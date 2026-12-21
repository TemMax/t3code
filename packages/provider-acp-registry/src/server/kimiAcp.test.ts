import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { AcpRequestError } from "effect-acp/errors";

import { acpRegistryPromptFailure } from "./adapter.ts";
import { makeKimiPromptOutcomeWatch } from "./kimiAcp.ts";
import { kimiUsageWindows } from "./kimiUsageLimits.ts";
import { validSubagentPool } from "./kimiSubagentModels.ts";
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
const usageRecord = (
  agentId: string,
  usageScope: string,
  usage: Record<string, number | string>,
  time = 1794813146537,
) =>
  JSON.stringify({
    type: "usage.record",
    agentId,
    model: "kimi-code/kimi-for-coding",
    usage: { inputCacheCreation: 0, ...usage },
    usageScope,
    time,
  }) + "\n";

it("only saves configured aliases and a reasoning effort shared by the pool", () => {
  const catalog = [
    { id: "local/pro", name: "Pro", efforts: ["low", "high"] },
    { id: "local/fast", name: "Fast", efforts: ["low"] },
  ];
  const pool = { defaultModel: "local/fast", models: ["local/fast", "local/pro"], effort: "low" };
  assert.isTrue(validSubagentPool(catalog, null));
  assert.isTrue(validSubagentPool(catalog, pool));
  assert.isFalse(validSubagentPool(catalog, { ...pool, effort: "high" }));
  assert.isFalse(validSubagentPool(catalog, { ...pool, models: ["local/pro"] }));
  assert.isFalse(validSubagentPool(catalog, { ...pool, models: ["local/fast", "Pro"] }));
});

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
  it.effect("uses the named Kimi plan reset even when ACP reports an authentication error", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00Z"));
      const requestFailure = (code: number, errorMessage: string) =>
        acpRegistryPromptFailure("kimi-code", new AcpRequestError({ code, errorMessage }));
      const reset = "2026-12-17T15:00:00.000Z";
      const { readUsageLimitResetAt } = yield* makeKimiPromptOutcomeWatch(
        "/unused",
        undefined,
        Effect.succeed({
          checkedAt: "2026-12-15T12:00:00.000Z",
          windows: kimiUsageWindows({
            limit5h: { usedRatio: 1, resetAt: "2026-12-15T16:00:00Z" },
            limit7d: { usedRatio: 0, resetAt: reset },
            monthTotal: { usedRatio: 0.3 },
          }),
        }),
      );
      // Kimi CLI 2.10.0 returns -32000 for a 403 and -32603 for a 429.
      const weekly = requestFailure(
        -32000,
        "Authentication required: You've reached your weekly (7-day) usage limit.",
      );
      assert.equal(weekly.class, "usage_limit");
      assert.equal(yield* readUsageLimitResetAt(weekly), reset);
      const monthly = requestFailure(
        -32000,
        "You've reached your usage limit for this billing cycle.",
      );
      assert.equal(monthly.class, "usage_limit");
      assert.isUndefined(yield* readUsageLimitResetAt(monthly));
      const fiveHour = requestFailure(-32603, "You've reached your 5-hour usage limit.");
      assert.equal(fiveHour.class, "usage_limit");
      assert.equal(yield* readUsageLimitResetAt(fiveHour), "2026-12-15T16:00:00.000Z");
      const overlapping = yield* makeKimiPromptOutcomeWatch(
        "/unused",
        undefined,
        Effect.succeed({
          checkedAt: "2026-12-15T12:00:00.000Z",
          windows: kimiUsageWindows({
            limit5h: { usedRatio: 1, resetAt: "2026-12-15T16:00:00Z" },
            limit7d: { usedRatio: 1, resetAt: reset },
          }),
        }),
      );
      assert.equal(yield* overlapping.readUsageLimitResetAt(fiveHour), reset);
      yield* TestClock.setTime(Date.parse("2026-12-15T16:00:00Z"));
      assert.isUndefined(yield* readUsageLimitResetAt(fiveHour));
      assert.equal(requestFailure(-32603, "Insufficient balance.").class, "provider_error");
      assert.equal(requestFailure(-32000, "Authentication required").class, "provider_error");
    }),
  );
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
        assert.deepStrictEqual(yield* tracker.subagentsOutlivingPrompt(query), {
          atWork: [nativeTaskId],
          parked: [],
          ended: [],
          outcomes: new Map(),
        });
        const event = {
          type: "content.part",
          uuid: "answer",
          part: { type: "text", text: "done" },
        };
        const childWire = path.join(agents, "agent-0", "wire.jsonl");
        yield* fs.writeFileString(
          childWire,
          // A request from before the launch: a fork's copy or an earlier prompt's.
          usageRecord("agent-0", "turn", { inputOther: 9000, output: 900 }, 4) +
            line({ type: "context.append_loop_event", agentId: "agent-0", time: 6, event }) +
            usageRecord(
              "agent-0",
              "turn",
              { inputOther: 100, output: 10, inputCacheRead: 50, inputCacheCreation: 5 },
              7,
            ) +
            usageRecord("agent-0", "session", { inputOther: 700, output: 70 }, 8) +
            // Kimi names the configured alias on requests and the model it ran at turn end.
            line({
              type: "turn.ended",
              agentId: "agent-0",
              reason: "completed",
              replyModel: { model: "kimi-k2.6" },
              time: 9,
            }),
        );
        const read = (id: string) =>
          tracker.readSubagentTranscript({
            sessionId: SESSION_ID,
            nativeTaskId: id,
            childSessionId: null,
            launch: update,
            siblings: [],
            finalize: true,
          });
        assert.deepStrictEqual(yield* read(nativeTaskId), {
          model: "kimi-k2.6",
          entries: [{ kind: "assistant_message", itemId: "answer", text: "done" }],
          tokenUsage: { inputTokens: 155, outputTokens: 10 },
        });

        // A resumed agent writes on in the same file; each launch keeps its own requests.
        const resumedId = `${SESSION_ID}:0:resume`;
        yield* fs.writeFileString(main, line({ ...spawn, parentToolCallId: "resume", time: 20 }), {
          flag: "a",
        });
        yield* fs.writeFileString(
          childWire,
          usageRecord("agent-0", "turn", { inputOther: 7, output: 3 }, 21),
          { flag: "a" },
        );
        assert.deepStrictEqual((yield* read(nativeTaskId)).tokenUsage, {
          inputTokens: 155,
          outputTokens: 10,
        });
        const resumed = yield* read(resumedId);
        assert.strictEqual(resumed.model, "mock");
        assert.deepStrictEqual(resumed.tokenUsage, { inputTokens: 7, outputTokens: 3 });
        // Kimi estimates a request whose provider sent no usage; the count is then withdrawn.
        yield* fs.writeFileString(
          childWire,
          usageRecord("agent-0", "turn", { inputOther: 5, output: 1, source: "estimated" }, 22),
          { flag: "a" },
        );
        assert.isNull((yield* read(resumedId)).tokenUsage);
        yield* fs.writeFileString(
          main,
          line({ type: "subagent.completed", subagentId: "agent-0", resultSummary: "done" }),
          { flag: "a" },
        );
        assert.deepStrictEqual(yield* tracker.subagentsOutlivingPrompt(query), {
          atWork: [],
          parked: [],
          ended: [nativeTaskId],
          outcomes: new Map([[nativeTaskId, { status: "completed" as const, result: "done" }]]),
        });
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
      const limited = yield* watch(SESSION_ID);
      yield* append(
        JSON.stringify({
          type: "turn.ended",
          agentId: "main",
          reason: "failed",
          error: {
            code: "provider.api_error",
            message: "You've reached your 5-hour usage limit.",
            retryable: false,
          },
        }) + "\n",
      );
      assert.equal((yield* limited(endTurn))?.class, "usage_limit");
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

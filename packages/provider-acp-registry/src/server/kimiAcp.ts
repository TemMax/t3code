import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import { KimiUsage } from "./kimiUsage.ts";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const READ_CHUNK_BYTES = 65_536;
const CHILD_TAIL_BYTES = 512n * 1024n;

export const readKimiWire = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  wire: string,
  offset?: bigint,
  previousSize?: bigint,
) {
  const file = yield* fs.open(wire, { flag: "r" });
  const size = (yield* file.stat).size;
  if (size === previousSize) return { lines: [], offset: size, size };
  const start = offset ?? (size > CHILD_TAIL_BYTES ? size - CHILD_TAIL_BYTES : 0n);
  const chunks: Uint8Array[] = [];
  let position = start;
  while (position < size) {
    const chunk = yield* file.readAlloc(READ_CHUNK_BYTES, { position });
    if (Option.isNone(chunk) || !chunk.value.length) break;
    chunks.push(chunk.value);
    position += BigInt(chunk.value.length);
  }
  const bytes = Buffer.concat(chunks);
  const complete = bytes.lastIndexOf(10) + 1;
  return {
    lines: bytes.subarray(0, complete).toString("utf8").split("\n"),
    offset: start + BigInt(complete),
    size,
  };
}, Effect.scoped);

const KimiTurnPrompt = Schema.Struct({
  type: Schema.Literal("turn.prompt"),
  agentId: Schema.Literal("main"),
});

const KimiTurnEnded = Schema.Struct({
  type: Schema.Literal("turn.ended"),
  agentId: Schema.Literal("main"),
  reason: Schema.String,
  error: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      retryable: Schema.optional(Schema.Boolean),
    }),
  ),
});
type KimiTurnEnded = typeof KimiTurnEnded.Type;

// Only the main agent's own turn requests: subagents keep their own logs, and Kimi files
// compaction, titles and prompt predictions under the `session` and `prediction` scopes.
const KimiTurnUsageRecord = Schema.Struct({
  type: Schema.Literal("usage.record"),
  agentId: Schema.Literal("main"),
  usageScope: Schema.Literal("turn"),
  usage: KimiUsage,
});
type KimiTurnUsage = (typeof KimiTurnUsageRecord.Type)["usage"];

const decodeWireRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([KimiTurnPrompt, KimiTurnEnded, KimiTurnUsageRecord])),
);
const WIRE_MARKERS = ['"turn.prompt"', '"turn.ended"', '"usage.record"'];

class KimiTurnNotEnded extends Schema.TaggedError<KimiTurnNotEnded>()("KimiTurnNotEnded", {}) {}

const noOutcome = (_result: EffectAcpSchema.PromptResponse) =>
  Effect.succeed<OrchestrationV2ProviderFailure | undefined>(undefined);

/**
 * Sums the turn's requests as ACP counters, with input covering cache reads and writes.
 * Kimi estimates a request whose provider reported no usage, so such a turn reports none.
 */
function turnUsage(records: ReadonlyArray<KimiTurnUsage>): EffectAcpSchema.Usage | undefined {
  if (records.length === 0) return undefined;
  if (records.some((usage) => usage.source !== undefined && usage.source !== "remote")) {
    return undefined;
  }
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens: number | undefined;
  let cachedWriteTokens = 0;
  for (const usage of records) {
    const cacheRead = usage.inputCacheRead ?? 0;
    const cacheWrite = usage.inputCacheCreation ?? 0;
    inputTokens += usage.inputOther + cacheRead + cacheWrite;
    outputTokens += usage.output;
    if (usage.inputCacheRead !== undefined) cachedReadTokens = (cachedReadTokens ?? 0) + cacheRead;
    cachedWriteTokens += cacheWrite;
  }
  return {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    // Kimi writes 0 when the provider does not report cache writes.
    ...(cachedWriteTokens === 0 ? {} : { cachedWriteTokens }),
  };
}

// Kimi uses the same ACP error codes for plan limits, invalid credentials and
// insufficient API balance. Only the message identifies the subscription window.
export function kimiLimitWindow(message: string) {
  if (/\b5[- ]hour usage limit\b/iu.test(message)) return "session";
  if (/\b(?:weekly(?: \(7-day\))?|7[- ]day) usage limit\b/iu.test(message)) return "weekly";
  if (
    /\b(?:monthly usage limit|usage limit for (?:this|the current) billing cycle)\b/iu.test(message)
  )
    return "monthly";
  return undefined;
}

function turnFailure(ended: KimiTurnEnded): OrchestrationV2ProviderFailure | undefined {
  if (ended.reason !== "failed") return undefined;
  const code = ended.error?.code;
  return makeProviderFailure({
    message: ended.error?.message ?? "Kimi stopped this turn because of an error.",
    code: code ?? null,
    class:
      code === "provider.rate_limit" || kimiLimitWindow(ended.error?.message ?? "") !== undefined
        ? "usage_limit"
        : code === "provider.connection_error"
          ? "transport_error"
          : "provider_error",
    retryable: ended.error?.retryable ?? null,
  });
}

/**
 * Kimi Code (2.5.3, 2.6.1) answers a failed turn with `end_turn` and no error. Its main
 * agent's `wire.jsonl` records the real outcome, so the check reads the `turn.ended`
 * this prompt appended. ACP has no per-turn token counts, so `readTurnUsage` sums the
 * `usage.record` lines since the session's last read, which also covers RPC-failed prompts.
 */
export const makeKimiPromptOutcomeWatch = Effect.fn("KimiTurnOutcome.make")(function* (
  configuredHome: string | undefined,
  startPrompt?: (sessionId: string, wire: string, offset: bigint) => void,
  usageLimits?: Effect.Effect<ServerProviderUsageLimits>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessionsDirectory = path.join(
    configuredHome || path.join(yield* HostProcess.HomeDirectory, ".kimi-code"),
    "sessions",
  );
  const usageCursors = new Map<string, { wire: string | undefined; offset: bigint }>();
  const findWire = (sessionId: string) => {
    const wirePath = (workspace: string) =>
      path.join(sessionsDirectory, workspace, sessionId, "agents", "main", "wire.jsonl");
    return fileSystem.readDirectoryEntries(sessionsDirectory).pipe(
      Effect.map(directoryCandidateNames),
      Effect.flatMap((workspaces) =>
        Effect.findFirst(workspaces, (workspace) => fileSystem.exists(wirePath(workspace))),
      ),
      Effect.map(Option.map(wirePath)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  };

  const watch = Effect.fn("KimiTurnOutcome.watch")(function* (sessionId: string) {
    if (!NATIVE_SESSION_ID.test(sessionId)) return noOutcome;
    const before = yield* findWire(sessionId);
    const startOffset = Option.isSome(before)
      ? yield* fileSystem.stat(before.value).pipe(
          Effect.map((info) => info.size),
          Effect.orElseSucceed(() => 0n),
        )
      : 0n;
    // Requests logged before this runtime's first prompt belong to earlier turns.
    if (!usageCursors.has(sessionId)) {
      usageCursors.set(sessionId, { wire: Option.getOrUndefined(before), offset: startOffset });
    }

    if (Option.isSome(before)) startPrompt?.(sessionId, before.value, startOffset);
    return Effect.fn("KimiTurnOutcome.check")(function* (result: EffectAcpSchema.PromptResponse) {
      if (result.stopReason !== "end_turn") return undefined;
      // A new session's log can first appear with its first prompt.
      const wire = Option.isSome(before) ? before : yield* findWire(sessionId);
      if (Option.isNone(wire)) return undefined;
      if (Option.isNone(before)) startPrompt?.(sessionId, wire.value, startOffset);
      let offset = startOffset;
      let ended: KimiTurnEnded | undefined;
      // Each poll decodes only the complete lines appended since the last one.
      const readAppended = Effect.gen(function* () {
        const appended = yield* readKimiWire(fileSystem, wire.value, offset);
        offset = appended.offset;
        for (const line of appended.lines) {
          if (!line.includes('"turn.ended"')) continue;
          const record = decodeWireRecord(line);
          if (Option.isSome(record) && record.value.type === "turn.ended") ended = record.value;
        }
        if (ended === undefined) return yield* new KimiTurnNotEnded();
        return ended;
      });
      // Kimi writes `turn.ended` on a microtask after it answers the prompt.
      return yield* readAppended.pipe(
        Effect.retry({
          times: 40,
          schedule: Schedule.spaced("50 millis"),
          while: (error) => error._tag === "KimiTurnNotEnded",
        }),
        Effect.map(turnFailure),
        Effect.catch(() =>
          Effect.logWarning("Kimi's session log has no outcome for this turn.").pipe(
            Effect.as(undefined),
          ),
        ),
      );
    });
  });

  /**
   * A completed turn takes the Kimi turns that ended since the last read and leaves a reply
   * Kimi has just started to the next turn. A turn that ended early also takes the Kimi
   * turn still open, once it has had a moment to log its last request and end.
   */
  const readTurnUsage = Effect.fn("KimiTurnUsage.read")(
    function* (sessionId: string, completed: boolean) {
      const cursor = usageCursors.get(sessionId);
      if (cursor === undefined) return undefined;
      cursor.wire ??= Option.getOrUndefined(yield* findWire(sessionId));
      const wire = cursor.wire;
      if (wire === undefined) return undefined;
      const scan = Effect.map(readKimiWire(fileSystem, wire, cursor.offset), ({ lines }) => {
        const scanned = {
          all: [] as Array<KimiTurnUsage>,
          ended: [] as Array<KimiTurnUsage>,
          allOffset: cursor.offset,
          endedOffset: cursor.offset,
          open: false,
        };
        for (const line of lines.slice(0, -1)) {
          scanned.allOffset += BigInt(Buffer.byteLength(line) + 1);
          if (!WIRE_MARKERS.some((marker) => line.includes(marker))) continue;
          const record = decodeWireRecord(line);
          if (Option.isNone(record)) continue;
          if (record.value.type === "usage.record") scanned.all.push(record.value.usage);
          scanned.open = record.value.type !== "turn.ended";
          if (!scanned.open) {
            scanned.ended = [...scanned.all];
            scanned.endedOffset = scanned.allOffset;
          }
        }
        return scanned;
      });
      let scanned = yield* scan;
      for (let attempt = 0; !completed && scanned.open && attempt < 20; attempt++) {
        yield* Effect.sleep("50 millis");
        scanned = yield* scan;
      }
      cursor.offset = completed ? scanned.endedOffset : scanned.allOffset;
      return turnUsage(completed ? scanned.ended : scanned.all);
    },
    Effect.orElseSucceed(() => undefined),
  );

  const readUsageLimitResetAt = Effect.fn("KimiTurnOutcome.resetAt")(function* (
    failure: OrchestrationV2ProviderFailure,
  ) {
    const kind = kimiLimitWindow(failure.message);
    if (!usageLimits || !kind) return undefined;
    const { windows } = yield* usageLimits;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // The named window may lag behind the refusal. If multiple limits block the
    // account, resuming at the first reset would fail again immediately.
    if (!windows.some((window) => window.kind === kind)) return undefined;
    let reset = 0;
    for (const window of windows) {
      if (window.kind !== kind && window.usedPercent < 100) continue;
      const time = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      if (!Number.isFinite(time) || time <= now) return undefined;
      reset = Math.max(reset, time);
    }
    return DateTime.formatIso(DateTime.makeUnsafe(reset));
  });
  return { watch, readTurnUsage, readUsageLimitResetAt };
});

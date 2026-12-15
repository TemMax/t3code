import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { isKimiCode, type AcpRegistrySettings } from "../settings.ts";

const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const KimiUsage = Schema.Struct({
  inputOther: TokenCount,
  output: TokenCount,
  inputCacheRead: Schema.optional(TokenCount),
  inputCacheCreation: Schema.optional(TokenCount),
  source: Schema.optional(Schema.String),
});

const Request = Schema.Struct({
  type: Schema.Literal("usage.record"),
  agentId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  time: Schema.Int,
  usageScope: Schema.optional(Schema.String),
  usage: KimiUsage,
});
const ScanState = Schema.Struct({
  sessionId: Schema.String,
  pending: Schema.mutable(Schema.Array(Request)),
});
type ScanState = typeof ScanState.Type;
const decodeRecord = Schema.decodeUnknownOption(Request);
const decodeEnd = Schema.decodeUnknownOption(
  Schema.Struct({
    replyModel: Schema.optional(Schema.Struct({ model: Schema.NonEmptyString })),
    modelSteps: Schema.optional(
      Schema.Array(Schema.Struct({ role: Schema.String, model: Schema.NonEmptyString })),
    ),
  }),
);

function requestRecord(
  { agentId, time, model, usage }: typeof Request.Type,
  sessionId: string,
  rateModel?: string,
): UsageRecord {
  const totals = {
    uncachedInputTokens: usage.inputOther,
    cachedInputTokens: usage.inputCacheRead ?? 0,
    cacheCreationTokens: usage.inputCacheCreation ?? 0,
    outputTokens: usage.output,
    reasoningTokens: 0,
  };
  return {
    provider: "kimi",
    timestampMs: time,
    model,
    ...(rateModel ? { rateModel } : {}),
    sessionId,
    totals,
    reportedCostUsd: null,
    speed: "standard",
    // Forks copy the original wire records including their millisecond timestamps.
    dedupeKey: JSON.stringify(["kimi", agentId, time, model, ...Object.values(totals)]),
  };
}

// Kimi writes the configured alias on requests and the actual model at turn end.
// A parent also lists child steps, whose requests belong to separate files.
export function kimiTurnModel(turnEnded: unknown): string | undefined {
  const end = decodeEnd(turnEnded);
  if (Option.isNone(end)) return undefined;
  const models = new Set(
    end.value.modelSteps?.filter((step) => step.role === "step").map((step) => step.model),
  );
  if (end.value.replyModel) models.add(end.value.replyModel.model);
  const [model] = models;
  return model && models.size === 1 ? model : undefined;
}

function turnRateModel(value: unknown): string | undefined {
  const model = kimiTurnModel(value);
  return model && /^kimi-k\d/iu.test(model) ? `moonshot/${model}` : model;
}

function parseRecord(value: unknown, state: ScanState): readonly UsageRecord[] {
  if (!state.sessionId || !value || typeof value !== "object" || !("type" in value)) return [];
  if (value.type === "turn.ended" || value.type === "turn.prompt") {
    const rateModel = value.type === "turn.ended" ? turnRateModel(value) : undefined;
    return state.pending
      .splice(0)
      .map((request) => requestRecord(request, state.sessionId, rateModel));
  }
  const decoded = decodeRecord(value);
  if (Option.isNone(decoded)) return [];
  const request = decoded.value;
  if (request.usage.source !== undefined && request.usage.source !== "remote") return [];
  const record = requestRecord(request, state.sessionId);
  if (totalTokens(record.totals) === 0) return [];
  if (request.usageScope !== "turn") return [record];
  state.pending.push(request);
  return [];
}

const format: TranscriptUsageFormat<ScanState> = {
  selectFields: {
    type: true,
    agentId: true,
    model: true,
    time: true,
    usageScope: true,
    usage: true,
    replyModel: true,
    modelSteps: true,
  },
  usageMarkers: ['"usage.record"', '"turn.prompt"', '"turn.ended"'],
  state: {
    initial: (file) => {
      const parts = file.split(/[\\/]/u);
      return { sessionId: parts.at(-3) === "agents" ? (parts.at(-4) ?? "") : "", pending: [] };
    },
    schema: ScanState,
  },
  parseLine(line, state) {
    try {
      return parseRecord(JSON.parse(line), state);
    } catch {
      return [];
    }
  },
  parseProjected: parseRecord,
  readPendingRecords: (state) =>
    state.pending.map((request) => requestRecord(request, state.sessionId)),
};

export const kimiCodeHome = Effect.fn("KimiCode.home")(function* (environment: NodeJS.ProcessEnv) {
  const path = yield* Path.Path;
  const home =
    ((yield* HostProcess.Platform) === "win32" ? environment.USERPROFILE : environment.HOME) ||
    (yield* HostProcess.HomeDirectory);
  return environment.KIMI_CODE_HOME
    ? expandHomePath(environment.KIMI_CODE_HOME, home)
    : path.join(home, ".kimi-code");
});

export const kimiUsageReader: ProviderUsageReader<AcpRegistrySettings, Path.Path> = {
  kind: "transcripts",
  provider: "kimi",
  format,
  supportsInstance: isKimiCode,
  directories: Effect.fn("KimiUsage.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const home = yield* kimiCodeHome(environment);
    return path.isAbsolute(home)
      ? [{ dir: path.join(home, "sessions"), fileName: "wire.jsonl" }]
      : [];
  }),
};

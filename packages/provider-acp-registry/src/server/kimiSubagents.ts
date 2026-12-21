import type {
  AcpAdapterFlavor,
  AcpAdapterSubagentUpdate,
  AcpSubagentTranscriptEntry,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { readKimiWire } from "./kimiAcp.ts";
import { KimiUsage, kimiTurnModel } from "./kimiUsage.ts";

const decodeInput = Schema.decodeUnknownOption(
  Schema.Struct({
    description: Schema.String,
    prompt: Schema.String,
    model: Schema.optional(Schema.String),
  }),
);

// Kimi's first update names the tool, then replaces its title with a description and progress.
export function normalizeKimiToolCall(tool: AcpToolCallState): AcpToolCallState {
  const title = tool.data.title;
  if (
    tool.data.name !== undefined ||
    typeof title !== "string" ||
    !(title === "Agent" || /^Launching (?:background )?.+? agent: /u.test(title))
  )
    return tool;
  return { ...tool, data: { ...tool.data, name: "Agent" } };
}

export function extractKimiSubagentUpdate(
  tool: AcpToolCallState,
  sessionId?: string,
): AcpAdapterSubagentUpdate | undefined {
  if (tool.data.name !== "Agent") return;
  const input = Option.getOrUndefined(decodeInput(tool.data.rawInput));
  const terminal = tool.status === "completed" || tool.status === "failed";
  // Suppress streamed argument fragments without creating a child for an invalid invocation.
  if (!input && terminal) return;
  const output = typeof tool.data.rawOutput === "string" ? tool.data.rawOutput : "";
  const background = /^task_id: [^\n]+\nstatus: running\nagent_id: /u.test(output);
  const failed =
    tool.status === "failed" ||
    /^agent_id: [^\n]+\nactual_subagent_type: [^\n]+\nstatus: failed\n/u.test(output);
  const summary = output.split("\n[summary]\n").at(1)?.split("\n\nresume_hint:")[0];
  return {
    nativeTaskId: sessionId ? `${sessionId}:${tool.toolCallId}` : tool.toolCallId,
    childSessionId: null,
    prompt: input?.prompt ?? "",
    title: input?.description || null,
    model: input?.model ?? null,
    status: failed ? "failed" : terminal && !background ? "completed" : "running",
    result: terminal && !background ? summary || output || null : null,
  };
}

const decodeParent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("turn.prompt"), turnId: Schema.Int }),
      Schema.Struct({
        type: Schema.Literal("subagent.spawned"),
        parentToolCallId: Schema.String,
        subagentId: Schema.String.check(Schema.isPattern(/^agent-[\w-]+$/u)),
        model: Schema.optional(Schema.String),
        time: Schema.Number,
      }),
      Schema.Struct({
        type: Schema.Literals(["subagent.completed", "subagent.failed", "subagent.cancelled"]),
        subagentId: Schema.String,
        resultSummary: Schema.optional(Schema.String),
        error: Schema.optional(Schema.String),
      }),
    ]),
  ),
);
const decodeChild = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("context.append_loop_event"),
      agentId: Schema.String,
      time: Schema.Number,
      event: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("content.part"),
          uuid: Schema.String,
          part: Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
        }),
        Schema.Struct({
          type: Schema.Literal("tool.call"),
          uuid: Schema.String,
          name: Schema.String,
          args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        }),
        Schema.Struct({
          type: Schema.Literal("tool.result"),
          parentUuid: Schema.String,
          result: Schema.Struct({
            isError: Schema.optional(Schema.Boolean),
            output: Schema.optional(Schema.String),
          }),
        }),
      ]),
    }),
  ),
);

interface Launch {
  readonly agentId: string;
  readonly model: string | undefined;
  readonly time: number;
  lastSize?: bigint;
  terminal?: { status: "completed" | "failed" | "cancelled"; result: string | null };
}

const decodeChildLog = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("usage.record"),
      agentId: Schema.String,
      usageScope: Schema.optional(Schema.String),
      time: Schema.Number,
      usage: KimiUsage,
    }),
    Schema.Struct({
      type: Schema.Literal("turn.ended"),
      agentId: Schema.optional(Schema.String),
      time: Schema.Number,
    }),
  ]),
);

/** Everything a child's own wire logged, read once from its start: a launch takes its share by time. */
interface ChildLog {
  offset: bigint;
  readonly requests: Array<{ readonly time: number; readonly usage: typeof KimiUsage.Type }>;
  readonly models: Array<{ readonly time: number; readonly model: string }>;
}

// Records from before `since` are an earlier prompt's or a fork's copies.
function appendChildLog(log: ChildLog, agentId: string, since: number, lines: readonly string[]) {
  for (const line of lines) {
    if (!line.includes('"usage.record"') && !line.includes('"turn.ended"')) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const record = Option.getOrUndefined(decodeChildLog(value));
    if (!record || record.time < since || (record.agentId ?? agentId) !== agentId) continue;
    if (record.type === "usage.record") {
      // Compactions, titles and predictions file under other scopes, as for the main agent.
      if (record.usageScope === "turn")
        log.requests.push({ time: record.time, usage: record.usage });
      continue;
    }
    const model = kimiTurnModel(value);
    if (model) log.models.push({ time: record.time, model });
  }
}

/**
 * The launch's own requests, input counting cache reads and writes, or `null` once Kimi
 * estimated one of them. A resumed agent writes on in the same file after a later launch.
 */
function launchUsage(log: ChildLog, from: number, until: number) {
  let inputTokens = 0;
  let outputTokens = 0;
  let counted = false;
  for (const { time, usage } of log.requests) {
    if (time < from || time >= until) continue;
    if (usage.source !== undefined && usage.source !== "remote") return null;
    inputTokens += usage.inputOther + (usage.inputCacheRead ?? 0) + (usage.inputCacheCreation ?? 0);
    outputTokens += usage.output;
    counted = true;
  }
  return counted ? { inputTokens, outputTokens } : undefined;
}

function childEntries(lines: readonly string[], launch: Launch) {
  const entries = new Map<string, AcpSubagentTranscriptEntry>();
  for (const line of lines) {
    if (!line.includes('"context.append_loop_event"')) continue;
    const record = decodeChild(line);
    if (
      Option.isNone(record) ||
      record.value.agentId !== launch.agentId ||
      record.value.time < launch.time
    )
      continue;
    const { event } = record.value;
    if (event.type === "content.part") {
      entries.set(event.uuid, {
        kind: "assistant_message",
        itemId: event.uuid,
        text: event.part.text,
      });
    } else if (event.type === "tool.call") {
      const command = event.args?.command;
      entries.set(event.uuid, {
        kind: "tool",
        itemId: event.uuid,
        toolCall: {
          toolCallId: event.uuid,
          status: "inProgress",
          title: event.name,
          ...(event.name === "Bash" && typeof command === "string"
            ? { kind: "execute", command }
            : {}),
          data: { name: event.name, title: event.name, rawInput: event.args },
        },
      });
    } else {
      const call = entries.get(event.parentUuid);
      if (call?.kind !== "tool") continue;
      entries.set(event.parentUuid, {
        ...call,
        toolCall: {
          ...call.toolCall,
          status: event.result.isError ? "failed" : "completed",
          data: { ...call.toolCall.data, rawOutput: event.result.output?.slice(0, 16_384) },
        },
      });
    }
  }
  return [...entries.values()];
}

export const makeKimiSubagents = Effect.fn("KimiSubagents.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessions = new Map<
    string,
    {
      wire: string;
      offset: bigint;
      turnId?: number;
      launches: Map<string, Launch>;
      children: Map<string, ChildLog>;
    }
  >();

  function startPrompt(sessionId: string, wire: string, offset: bigint) {
    sessions.delete(sessionId);
    sessions.set(sessionId, { wire, offset, launches: new Map(), children: new Map() });
    if (sessions.size > 64) sessions.delete(sessions.keys().next().value!);
  }

  // The main wire identifies the caller, even for simultaneous children with identical prompts.
  const sync = Effect.fnUntraced(function* (sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session) return;
    const { lines, offset } = yield* readKimiWire(fs, session.wire, session.offset);
    if (offset <= session.offset) return session;
    for (const line of lines) {
      if (!line.includes('"subagent.') && !line.includes('"turn.prompt"')) continue;
      const decoded = decodeParent(line);
      if (Option.isNone(decoded)) continue;
      const event = decoded.value;
      if (event.type === "turn.prompt") {
        session.turnId = event.turnId;
      } else if (event.type === "subagent.spawned") {
        const id = `${sessionId}:${session.turnId}:${event.parentToolCallId}`;
        session.launches.set(id, {
          agentId: event.subagentId,
          time: event.time,
          model: event.model,
        });
      } else {
        for (const launch of session.launches.values()) {
          if (launch.agentId !== event.subagentId || launch.terminal) continue;
          launch.terminal = {
            status:
              event.type === "subagent.completed"
                ? "completed"
                : event.type === "subagent.cancelled"
                  ? "cancelled"
                  : "failed",
            result: (event.resultSummary ?? event.error)?.slice(0, 16_384) ?? null,
          };
        }
      }
    }
    session.offset = offset;
    return session;
  });

  const readSubagentTranscript: NonNullable<AcpAdapterFlavor["readSubagentTranscript"]> = Effect.fn(
    "KimiSubagents.read",
  )(
    function* ({ sessionId, nativeTaskId, finalize }) {
      const session = yield* sync(sessionId);
      const launch = session?.launches.get(nativeTaskId);
      if (!session || !launch) return { entries: [] };
      const wire = path.join(
        path.dirname(path.dirname(session.wire)),
        launch.agentId,
        "wire.jsonl",
      );
      let log = session.children.get(launch.agentId);
      if (!log) {
        log = { offset: 0n, requests: [], models: [] };
        session.children.set(launch.agentId, log);
      }
      let since = launch.time;
      let until = Infinity;
      for (const other of session.launches.values()) {
        if (other.agentId !== launch.agentId) continue;
        since = Math.min(since, other.time);
        if (other.time > launch.time) until = Math.min(until, other.time);
      }
      // A resumed child can start while the previous launch drains the same file.
      const offset = log.offset;
      const appended = yield* readKimiWire(fs, wire, offset);
      if (log.offset === offset) {
        appendChildLog(log, launch.agentId, since, appended.lines);
        log.offset = appended.offset;
      }
      const model = log.models.findLast(({ time }) => time >= launch.time && time < until)?.model;
      const { lines, size } = yield* readKimiWire(
        fs,
        wire,
        undefined,
        finalize ? undefined : launch.lastSize,
      );
      launch.lastSize = size;
      return {
        entries: childEntries(lines, launch),
        model: model ?? launch.model,
        tokenUsage: launchUsage(log, launch.time, until),
      };
    },
    Effect.orElseSucceed(() => ({ entries: [] })),
  );

  const subagentsOutlivingPrompt: NonNullable<AcpAdapterFlavor["subagentsOutlivingPrompt"]> =
    Effect.fn("KimiSubagents.background")(
      function* ({ sessionId, nativeTaskIds }) {
        const session = yield* sync(sessionId);
        const atWork: Array<string> = [];
        const outcomes = new Map<string, NonNullable<Launch["terminal"]>>();
        for (const nativeTaskId of nativeTaskIds) {
          const launch = session?.launches.get(nativeTaskId);
          if (!launch) continue;
          if (launch.terminal) outcomes.set(nativeTaskId, launch.terminal);
          else atWork.push(nativeTaskId);
        }
        // Kimi has no parked subagents: one is at work, ended with its outcome, or idle.
        return { atWork, parked: [], ended: [...outcomes.keys()], outcomes };
      },
      Effect.orElseSucceed(() => ({ atWork: [], parked: [], ended: [] })),
    );
  return { startPrompt, readSubagentTranscript, subagentsOutlivingPrompt };
});

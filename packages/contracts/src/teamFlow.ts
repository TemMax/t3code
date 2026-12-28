import * as Schema from "effect/Schema";

import { AgentTeam, AgentTeamId, AgentTeamStrategySkill, ThreadAgentTeamId } from "./agentTeam.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const MAX_TEAM_FLOWS = 100;
export const MAX_TEAM_FLOW_VERSIONS = 500;
const MAX_TEAM_FLOW_AGENTS = 32;
const MAX_TEAM_FLOW_NODES = 64;
const MAX_TEAM_FLOW_EDGES = 128;
const MAX_TEAM_FLOW_SUBFLOWS = 8;
const MAX_TEAM_FLOW_SUBFLOW_DEPTH = 3;
const MAX_TEAM_FLOW_EDGE_LIMIT = 10;
const MAX_TEAM_FLOW_PROGRESS_STEPS = 512;
/** Bytes of one encoded graph, so a file or a publish cannot grow the store without bound. */
export const MAX_TEAM_FLOW_JSON_BYTES = 512_000;

/** What the schema and `validateTeamFlow` allow, for editors that show the bounds. */
export const TEAM_FLOW_LIMITS = {
  agents: MAX_TEAM_FLOW_AGENTS,
  nodes: MAX_TEAM_FLOW_NODES,
  edges: MAX_TEAM_FLOW_EDGES,
  subflows: MAX_TEAM_FLOW_SUBFLOWS,
  subflowDepth: MAX_TEAM_FLOW_SUBFLOW_DEPTH,
  edgeLimit: MAX_TEAM_FLOW_EDGE_LIMIT,
  progressSteps: MAX_TEAM_FLOW_PROGRESS_STEPS,
} as const;

const NAME_MAX_CHARS = 80;
const TEXT_MAX_CHARS = 4_000;
const LABEL_MAX_CHARS = 40;
const SUMMARY_MAX_CHARS = 500;
const POSITION_LIMIT = 100_000;

/** A published team's id. The server makes it; it is one segment of a pick. */
export const TeamFlowId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,40}$/, {
    message: "Use 1 to 40 letters, digits, `_` or `-`.",
  }),
);
export type TeamFlowId = typeof TeamFlowId.Type;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

/** An agent's, step's or subflow's id inside one graph. */
export const TeamFlowKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/, {
    message: "Start with a letter, then use up to 39 letters, digits, `_` or `-`.",
  }),
  Schema.makeFilter((key: string) => (UNSAFE_KEYS.has(key) ? `"${key}" is reserved.` : true)),
);
export type TeamFlowKey = typeof TeamFlowKey.Type;

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(NAME_MAX_CHARS));
const Text = TrimmedString.check(Schema.isMaxLength(TEXT_MAX_CHARS));
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(LABEL_MAX_CHARS));
const Coordinate = Schema.Finite.check(
  Schema.isBetween({ minimum: -POSITION_LIMIT, maximum: POSITION_LIMIT }),
);
const EdgeLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_TEAM_FLOW_EDGE_LIMIT));

export const TeamFlowNodeKind = Schema.Literals([
  "start",
  "agent",
  "router",
  "approval",
  "output",
  "subflow",
  "script",
]);
export type TeamFlowNodeKind = typeof TeamFlowNodeKind.Type;

/**
 * What a step's agent sees. `continue` is its last session in this run, `conversation` also that
 * of earlier messages, `from-step` the session of its own step `sourceStepId`. `compact` is a
 * fresh session from a summary of that step, by any agent.
 */
export const TeamFlowContext = Schema.Literals([
  "thread",
  "fresh",
  "continue",
  "selected",
  "compact",
  "from-step",
  "conversation",
]);
export type TeamFlowContext = typeof TeamFlowContext.Type;

/**
 * `next` hands the result on: several from one step run in parallel, a step with several waits
 * for those that ran. `return` sends work back to an earlier step, `consult` asks a side agent or
 * subflow and `delegate` hands it a subtask; all three are bounded by `limit`.
 */
export const TeamFlowEdgeKind = Schema.Literals(["next", "consult", "delegate", "return"]);
export type TeamFlowEdgeKind = typeof TeamFlowEdgeKind.Type;

/** Where a step's agent works: in the parent thread's workspace, or in its own worktree. */
export const TeamFlowWorkspace = Schema.Literals(["thread", "isolated"]);
export type TeamFlowWorkspace = typeof TeamFlowWorkspace.Type;

export const TeamFlowTone = Schema.Literals(["blue", "green", "purple", "amber", "muted"]);
export type TeamFlowTone = typeof TeamFlowTone.Type;

/**
 * How an agent works: `full` is an agent session with the project, tools and skills; `text` only
 * answers from the data the step hands it, with no project, tools, skills or thread history.
 * Absent means `full`.
 */
export const TeamFlowAgentExecution = Schema.Literals(["full", "text"]);
export type TeamFlowAgentExecution = typeof TeamFlowAgentExecution.Type;

export const TeamFlowAgentLean = Schema.Literals(["tools", "project"]);
export type TeamFlowAgentLean = typeof TeamFlowAgentLean.Type;

const SCRIPT_PATH_MAX_CHARS = 240;
const SCRIPT_ARG_MAX_CHARS = 500;
const SCRIPT_MAX_ARGS = 16;
// Controls and invisible direction or width marks would let a shown command differ from the run one.
const HIDDEN_CHARACTER =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u;

/** Why `path` cannot name a project executable, or undefined when it can. */
function teamFlowScriptPathProblem(path: string): string | undefined {
  if (path.length === 0 || path.length > SCRIPT_PATH_MAX_CHARS)
    return `Use 1 to ${SCRIPT_PATH_MAX_CHARS} characters.`;
  if (HIDDEN_CHARACTER.test(path)) return "The path has a control or invisible character.";
  if (path.trim() !== path) return "The path starts or ends with a space.";
  if (path.includes("\\")) return "Separate folders with `/`.";
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path))
    return "Use a path inside the project, relative to its folder.";
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return "Use a plain relative path without `.`, `..` or empty parts.";
  return undefined;
}

const ScriptPath = Schema.String.check(
  Schema.makeFilter((path: string) => teamFlowScriptPathProblem(path) ?? true),
);
const ScriptArg = Schema.String.check(
  Schema.isMaxLength(SCRIPT_ARG_MAX_CHARS),
  Schema.makeFilter((arg: string) =>
    HIDDEN_CHARACTER.test(arg) ? "An argument has a control or invisible character." : true,
  ),
);

/**
 * A project executable a `script` step runs after a person approves it: a path inside the
 * project, never a command line, and arguments passed as they are, never expanded. `approval`
 * says what one approval covers: `each` attempt, the default, or every one in the same `run`.
 */
export const TeamFlowScript = Schema.Struct({
  path: ScriptPath,
  args: Schema.optionalKey(Schema.Array(ScriptArg).check(Schema.isMaxLength(SCRIPT_MAX_ARGS))),
  approval: Schema.optionalKey(Schema.Literals(["each", "run"])),
});
export type TeamFlowScript = typeof TeamFlowScript.Type;

/** The lowercase hex SHA-256 of a script's file, which a run pins before any of its steps work. */
export const TeamFlowScriptSha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/**
 * The question a script attempt's approval asks, built only from the pinned graph and file digest.
 * Each value is quoted as JSON, so spaces, quotes and empty arguments read as they will run.
 * `reads` names the steps whose results the script gets, which an approval for the whole run says
 * can differ. Simulations and questions saved by older servers omit the digest.
 */
export function teamFlowScriptApprovalQuestion(
  script: TeamFlowScript,
  sha256?: string | undefined,
  reads: ReadonlyArray<string> = [],
): string {
  const args = script.args ?? [];
  return [
    "Run this project script? It executes code from this project on the machine that runs T3 Code.",
    `Executable: ${JSON.stringify(script.path)}`,
    ...(sha256 === undefined ? [] : [`SHA-256: ${sha256}`]),
    `Arguments (${args.length}): ${JSON.stringify(args)}`,
    ...(script.approval === "run"
      ? [
          "This approval covers every later run of this step in this team run. They start without asking, with this file and these arguments.",
          reads.length === 0
            ? "Standard input: your message, the same in each run."
            : `Standard input: your message, and the results of these steps, which can differ in each run: ${JSON.stringify(reads)}`,
        ]
      : []),
  ].join("\n");
}

/** Where an agent came from: a detached copy keeps no tie, a link follows its source on update. */
export const TeamFlowAgentOrigin = Schema.Struct({
  kind: Schema.Literals(["copy", "link"]),
  flowId: Schema.optionalKey(TeamFlowId),
  version: Schema.optionalKey(PositiveInt),
  agentId: TeamFlowKey,
});
export type TeamFlowAgentOrigin = typeof TeamFlowAgentOrigin.Type;

export const TeamFlowAgent = Schema.Struct({
  id: TeamFlowKey,
  name: Name,
  modelSelection: ModelSelection,
  instructions: Schema.optionalKey(Text),
  /** Capped at the parent thread's mode when it runs. */
  runtimeMode: Schema.optionalKey(RuntimeMode),
  skills: Schema.optionalKey(Schema.Array(AgentTeamStrategySkill).check(Schema.isMaxLength(8))),
  workspace: Schema.optionalKey(TeamFlowWorkspace),
  origin: Schema.optionalKey(TeamFlowAgentOrigin),
  execution: Schema.optionalKey(TeamFlowAgentExecution),
  /** Its steps may start subagents and other threads, within the step thread's own mode. */
  subagents: Schema.optionalKey(Schema.Literal(true)),
  /** Its Claude sessions open without the user's skills list, outside MCP servers and subagent types; "project" also leaves out user-level settings. */
  lean: Schema.optionalKey(TeamFlowAgentLean),
});
export type TeamFlowAgent = typeof TeamFlowAgent.Type;

export const TeamFlowPosition = Schema.Struct({ x: Coordinate, y: Coordinate });
export type TeamFlowPosition = typeof TeamFlowPosition.Type;

export const MAX_TEAM_FLOW_FIELDS = 8;
/** The most a field without a list of `values` keeps. */
export const TEAM_FLOW_FIELD_VALUE_MAX_CHARS = 200;
const FieldValue = TrimmedNonEmptyString.check(Schema.isMaxLength(TEAM_FLOW_FIELD_VALUE_MAX_CHARS));

/** A short value a step's agent must submit with its result; `values` lists the allowed ones. */
export const TeamFlowField = Schema.Struct({
  name: TeamFlowKey,
  values: Schema.optionalKey(
    Schema.Array(Label).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  ),
  description: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(SUMMARY_MAX_CHARS))),
});
export type TeamFlowField = typeof TeamFlowField.Type;

export const TeamFlowNode = Schema.Struct({
  id: TeamFlowKey,
  name: Name,
  kind: TeamFlowNodeKind,
  /**
   * Required for `agent`, optional for `output`, absent elsewhere. A `router` without one takes
   * the first branch whose `match` holds.
   */
  agentId: Schema.optionalKey(TeamFlowKey),
  /** The step's job; for `approval`, the question put to the person. */
  task: Schema.optionalKey(Text),
  context: Schema.optionalKey(TeamFlowContext),
  /** With `selected` context, or for a `script`: the earlier steps whose results this one reads. */
  inputs: Schema.optionalKey(Schema.Array(TeamFlowKey).check(Schema.isMaxLength(16))),
  /** For `subflow`: the id of one of the graph's `subflows`. */
  subflowId: Schema.optionalKey(TeamFlowKey),
  /** With `compact` or `from-step` context: the earlier step whose work this one goes on from. */
  sourceStepId: Schema.optionalKey(TeamFlowKey),
  /** The earlier full agent's step in whose worktree this one's new session works. */
  workspaceFrom: Schema.optionalKey(TeamFlowKey),
  /** For `script`: the project executable it runs. */
  script: Schema.optionalKey(TeamFlowScript),
  /** For a full agent's step: the skills it loads in place of the agent's own. */
  skills: TeamFlowAgent.fields.skills,
  /** For `agent` and `router` steps with an agent: what it submits besides its result. */
  fields: Schema.optionalKey(
    Schema.Array(TeamFlowField).check(Schema.isMaxLength(MAX_TEAM_FLOW_FIELDS)),
  ),
  position: Schema.optionalKey(TeamFlowPosition),
  icon: Schema.optionalKey(Label),
  tone: Schema.optionalKey(TeamFlowTone),
});
export type TeamFlowNode = typeof TeamFlowNode.Type;

/**
 * When a connection is taken: a field of `step` (the edge's source when absent) has this value, or
 * the user's message does. Both compare trimmed and case-insensitively; `command` compares the
 * message's first word. A message that starts with `/` is a provider command and starts no team.
 */
export const TeamFlowMatch = Schema.Union([
  Schema.Struct({
    field: TeamFlowKey,
    equals: FieldValue,
    step: Schema.optionalKey(TeamFlowKey),
  }),
  Schema.Struct({
    request: Schema.Literals(["command", "starts-with", "contains"]),
    text: FieldValue,
  }),
]);
export type TeamFlowMatch = typeof TeamFlowMatch.Type;

export const TeamFlowEdge = Schema.Struct({
  from: TeamFlowKey,
  to: TeamFlowKey,
  kind: TeamFlowEdgeKind,
  /** A router's branch label, or the condition a `return` names. */
  when: Schema.optionalKey(Label),
  /** Required for `return`, `consult` and `delegate`: how often it may be taken in one run. */
  limit: Schema.optionalKey(EdgeLimit),
  /** The runtime takes a `next` or `return` with it only when it holds; no agent decides. */
  match: Schema.optionalKey(TeamFlowMatch),
});
export type TeamFlowEdge = typeof TeamFlowEdge.Type;

const Nodes = Schema.Array(TeamFlowNode).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_TEAM_FLOW_NODES),
);
const Edges = Schema.Array(TeamFlowEdge).check(Schema.isMaxLength(MAX_TEAM_FLOW_EDGES));

/** A reusable part of the graph that a `subflow` step runs. It uses the graph's agents. */
export const TeamFlowSubflow = Schema.Struct({
  id: TeamFlowKey,
  name: Name,
  entry: TeamFlowKey,
  nodes: Nodes,
  edges: Edges,
});
export type TeamFlowSubflow = typeof TeamFlowSubflow.Type;

export const TeamFlow = Schema.Struct({
  name: Name,
  description: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(SUMMARY_MAX_CHARS))),
  agents: Schema.Array(TeamFlowAgent).check(Schema.isMaxLength(MAX_TEAM_FLOW_AGENTS)),
  entry: TeamFlowKey,
  nodes: Nodes,
  edges: Edges,
  subflows: Schema.optionalKey(
    Schema.Array(TeamFlowSubflow).check(Schema.isMaxLength(MAX_TEAM_FLOW_SUBFLOWS)),
  ),
  /** A run pauses before more work once its steps used this many tokens, then per Resume. */
  budget: Schema.optionalKey(Schema.Struct({ tokens: PositiveInt })),
});
export type TeamFlow = typeof TeamFlow.Type;

export const TeamFlowVersion = Schema.Struct({
  id: TeamFlowId,
  migratedFrom: Schema.optionalKey(AgentTeamId),
  version: PositiveInt,
  publishedAt: IsoDateTime,
  graph: TeamFlow,
});
export type TeamFlowVersion = typeof TeamFlowVersion.Type;

/** A version as history lists it, without its graph. */
export const TeamFlowVersionInfo = Schema.Struct({
  version: PositiveInt,
  name: Name,
  publishedAt: IsoDateTime,
});
export type TeamFlowVersionInfo = typeof TeamFlowVersionInfo.Type;

/**
 * The model of the agent a run starts with, or undefined when the start leads to several steps
 * or to one no agent does. The composer shows it for a picked team.
 */
export function teamFlowLeadModel(graph: TeamFlow): ModelSelection | undefined {
  const first = graph.edges.filter((edge) => edge.from === graph.entry && edge.kind === "next");
  if (first.length !== 1) return undefined;
  const agentId = graph.nodes.find((node) => node.id === first[0]!.to)?.agentId;
  return graph.agents.find((agent) => agent.id === agentId)?.modelSelection;
}

/** What the catalog shows of a team: no instructions or steps, and only its lead's model. */
export const TeamFlowSummary = Schema.Struct({
  id: TeamFlowId,
  /** Existing threads keep this named team's settings. New threads use the graph. */
  migratedFrom: Schema.optionalKey(AgentTeamId),
  name: Name,
  /** The latest version. */
  version: PositiveInt,
  /** That version's `teamFlowLeadModel`. Older servers leave it out. */
  lead: Schema.optionalKey(ModelSelection),
  publishedAt: IsoDateTime,
  /** Archived teams take no new threads; their versions stay readable. */
  archivedAt: Schema.NullOr(IsoDateTime),
});
export type TeamFlowSummary = typeof TeamFlowSummary.Type;

const TEAM_FLOW_PICK_PREFIX = "flow:";
const PICK_PATTERN = /^flow:([A-Za-z0-9_-]{1,40})@([1-9][0-9]{0,8})$/;

/** `flow:<id>@<version>`, at most 56 characters, so it fits `ThreadAgentTeamId`. */
export function teamFlowPick(id: string, version: number): string {
  const pick = `${TEAM_FLOW_PICK_PREFIX}${id}@${version}`;
  if (!PICK_PATTERN.test(pick)) throw new Error(`Not a team flow pick: ${pick}`);
  return pick;
}

export function parseTeamFlowPick(
  pick: string | undefined,
): { readonly id: string; readonly version: number } | undefined {
  const match = pick === undefined ? null : PICK_PATTERN.exec(pick);
  if (match === null) return undefined;
  return { id: match[1]!, version: Number(match[2]) };
}

/** New named teams may not take ids in the pick namespace; teams saved before keep theirs. */
export const isReservedAgentTeamId = (id: string): boolean => id.startsWith(TEAM_FLOW_PICK_PREFIX);

export type ThreadAgentTeamChoice =
  | { readonly type: "auto" }
  | { readonly type: "solo" }
  | { readonly type: "team"; readonly team: AgentTeam }
  | { readonly type: "flow"; readonly id: string; readonly version: number }
  | { readonly type: "missing"; readonly id: string };

/**
 * What a thread's `agentTeamId` names. A named team with that exact id wins over a pick, so an
 * id saved before picks existed keeps its meaning.
 */
export function resolveThreadAgentTeamChoice(
  agentTeamId: string | undefined,
  teams: ReadonlyArray<AgentTeam>,
): ThreadAgentTeamChoice {
  if (agentTeamId === undefined || agentTeamId === "auto") return { type: "auto" };
  if (agentTeamId === "solo") return { type: "solo" };
  const team = teams.find((candidate) => candidate.id === agentTeamId);
  if (team !== undefined) return { type: "team", team };
  const pick = parseTeamFlowPick(agentTeamId);
  return pick === undefined ? { type: "missing", id: agentTeamId } : { type: "flow", ...pick };
}

export const TeamFlowPickId = ThreadAgentTeamId.check(
  Schema.makeFilter((pick: string) =>
    parseTeamFlowPick(pick) === undefined ? "Not a team flow pick." : true,
  ),
);

export const TeamFlowIssueCode = Schema.Literals([
  "too-large",
  "duplicate-id",
  "missing-reference",
  "entry",
  "unreachable",
  "cycle",
  "route",
  "edge",
  "limit",
  "context",
  "agent",
  "output",
  "subflow",
]);
export type TeamFlowIssueCode = typeof TeamFlowIssueCode.Type;

export const TeamFlowIssue = Schema.Struct({
  code: TeamFlowIssueCode,
  /** Where: `nodes.build`, `edges.3`, `subflows.checks.nodes.test`. */
  path: Schema.String,
  message: Schema.String,
});
export type TeamFlowIssue = typeof TeamFlowIssue.Type;

interface GraphScope {
  readonly path: string;
  readonly entry: string;
  readonly nodes: ReadonlyArray<TeamFlowNode>;
  readonly edges: ReadonlyArray<TeamFlowEdge>;
}

/**
 * The earlier steps that have completed whenever `nodeId` starts: what `selected` context may
 * read. A step runs once any step before it hands it a result, and a router hands its result to
 * one branch, so this is neither every earlier step nor only those on every path. Sound but not
 * complete: memoized set unions and intersections, never an enumeration of paths.
 */
export function teamFlowReliableInputs(
  scope: Pick<GraphScope, "nodes" | "edges">,
  nodeId: string,
): ReadonlySet<string> {
  return teamFlowRoutes(scope, nodeId).earlier;
}

/** Whether two steps may be under way at once: neither comes before the other, and both can run. */
function teamFlowMayRunTogether(
  scope: Pick<GraphScope, "nodes" | "edges">,
  ancestors: ReadonlyMap<string, ReadonlySet<string>>,
  a: string,
  b: string,
): boolean {
  if (ancestors.get(a)?.has(b) === true || ancestors.get(b)?.has(a) === true) return false;
  return (
    teamFlowRoutes(scope, a, "may").together.has(b) ||
    teamFlowRoutes(scope, b, "may").together.has(a)
  );
}

/** `conditional` says whether a `next` with a `match` counts: as one that `must` run, or `may`. */
function teamFlowRoutes(
  scope: Pick<GraphScope, "nodes" | "edges">,
  nodeId: string,
  conditional: "must" | "may" = "must",
) {
  const kinds = new Map(scope.nodes.map((node) => [node.id, node.kind]));
  const sure = new Map<string, string[]>();
  const before = new Map<string, string[]>();
  for (const edge of scope.edges) {
    if (edge.kind !== "next" || edge.from === edge.to) continue;
    if (!kinds.has(edge.from) || !kinds.has(edge.to)) continue;
    before.set(edge.to, [...(before.get(edge.to) ?? []), edge.from]);
    if (conditional === "may" || edge.match === undefined || kinds.get(edge.from) === "router")
      sure.set(edge.from, [...(sure.get(edge.from) ?? []), edge.to]);
  }
  const intersect = (sets: ReadonlyArray<ReadonlySet<string>>): Set<string> =>
    sets.length === 0
      ? new Set()
      : new Set([...sets[0]!].filter((id) => sets.every((set) => set.has(id))));

  // What runs once `id` has run: every next step, or what every branch of a router leads to.
  const forward = new Map<string, ReadonlySet<string>>();
  const runsAfter = (id: string): ReadonlySet<string> => {
    const known = forward.get(id);
    if (known !== undefined) return known;
    // A loop in a draft: assume nothing more until the walk returns.
    forward.set(id, new Set([id]));
    const targets = (sure.get(id) ?? []).map(runsAfter);
    const result = new Set([id]);
    const implied =
      kinds.get(id) === "router" ? intersect(targets) : targets.flatMap((s) => [...s]);
    for (const step of implied) result.add(step);
    forward.set(id, result);
    return result;
  };
  // What has run whenever `id` runs: what every step before it implies, then what that implies.
  const backward = new Map<string, ReadonlySet<string>>();
  const ranWith = (id: string): ReadonlySet<string> => {
    const known = backward.get(id);
    if (known !== undefined) return known;
    backward.set(id, new Set());
    const result = new Set<string>();
    for (const step of [id, ...intersect((before.get(id) ?? []).map(ranWith))])
      for (const implied of runsAfter(step)) result.add(implied);
    backward.set(id, result);
    return result;
  };

  const earlier = new Set<string>();
  const stack = [...(before.get(nodeId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (earlier.has(id) || id === nodeId) continue;
    earlier.add(id);
    stack.push(...(before.get(id) ?? []));
  }
  const together = ranWith(nodeId);
  return { earlier: new Set([...earlier].filter((id) => together.has(id))), together };
}

const AGENT_KINDS: ReadonlySet<TeamFlowNodeKind> = new Set(["agent", "router"]);
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const hasRepeats = (texts: ReadonlyArray<string>) =>
  texts.some((text, index) => texts.slice(0, index).some((other) => sameText(text, other)));
const BOUNDED_KINDS: ReadonlySet<TeamFlowEdgeKind> = new Set(["return", "consult", "delegate"]);

/** Whether `agent` runs only as a tool-free text answer. */
export const isTextOnlyTeamFlowAgent = (agent: Pick<TeamFlowAgent, "execution"> | undefined) =>
  agent?.execution === "text";

export const ThreadLeanSession = Schema.Struct({
  level: TeamFlowAgentLean,
  skills: Schema.Array(Schema.String),
  /** A group reviewer: it reads code, runs commands and hands in one result, nothing else. */
  reviewer: Schema.optionalKey(Schema.Literal(true)),
});
export type ThreadLeanSession = typeof ThreadLeanSession.Type;

export const teamFlowAgentLeanSession = (
  graph: TeamFlow,
  agent: TeamFlowAgent,
): ThreadLeanSession | undefined => {
  if (agent.lean === undefined || isTextOnlyTeamFlowAgent(agent)) return undefined;
  const skills = new Set(agent.skills);
  for (const scope of [graph, ...(graph.subflows ?? [])])
    for (const node of scope.nodes)
      if (node.agentId === agent.id) for (const skill of node.skills ?? []) skills.add(skill);
  return { level: agent.lean, skills: [...skills].sort() };
};

/** Contexts that read a session or the parent thread, which a text-only agent does not have. */
const SESSION_CONTEXTS: ReadonlySet<TeamFlowContext> = new Set([
  "thread",
  "continue",
  "from-step",
  "conversation",
]);
/** Contexts whose step goes on in a session that already has its workspace. */
const RESUMING_CONTEXTS: ReadonlySet<TeamFlowContext> = new Set([
  "continue",
  "from-step",
  "conversation",
]);
const SOURCE_CONTEXTS: ReadonlySet<TeamFlowContext> = new Set(["compact", "from-step"]);

function validateScope(
  scope: GraphScope,
  agents: ReadonlyMap<string, TeamFlowAgent>,
  subflowIds: ReadonlySet<string>,
  conversing: (node: TeamFlowNode) => ReadonlySet<string>,
  issues: TeamFlowIssue[],
): void {
  const at = (suffix: string) => (scope.path === "" ? suffix : `${scope.path}.${suffix}`);
  const issue = (code: TeamFlowIssueCode, path: string, message: string) =>
    issues.push({ code, path: at(path), message });

  const nodes = new Map<string, TeamFlowNode>();
  for (const node of scope.nodes) {
    if (nodes.has(node.id))
      issue("duplicate-id", `nodes.${node.id}`, "Every step needs its own id.");
    nodes.set(node.id, node);
  }

  const entry = nodes.get(scope.entry);
  if (entry === undefined) issue("entry", "entry", `No step "${scope.entry}" to start from.`);
  else if (entry.kind !== "start") issue("entry", "entry", "The entry must be a start step.");
  const starts = scope.nodes.filter((node) => node.kind === "start");
  if (starts.length > 1) issue("entry", "nodes", "A graph has one start step.");
  if (!scope.nodes.some((node) => node.kind === "output"))
    issue("output", "nodes", "A graph needs an output step.");

  for (const node of scope.nodes) {
    const path = `nodes.${node.id}`;
    if (node.kind === "agent" && node.agentId === undefined)
      issue("agent", path, "This step needs an agent.");
    const fields = node.fields ?? [];
    if (fields.length > 0 && (!AGENT_KINDS.has(node.kind) || node.agentId === undefined))
      issue("agent", path, "Only an agent or router step with an agent submits fields.");
    if (hasRepeats(fields.map((field) => field.name)))
      issue("duplicate-id", path, "Give each field of this step its own name.");
    for (const field of fields)
      if (hasRepeats(field.values ?? []))
        issue("duplicate-id", path, `Field "${field.name}" lists a value twice.`);
    if (node.agentId !== undefined && node.kind !== "output" && !AGENT_KINDS.has(node.kind))
      issue("agent", path, `A ${node.kind} step has no agent.`);
    if (node.agentId !== undefined && !agents.has(node.agentId))
      issue("missing-reference", path, `No agent "${node.agentId}".`);
    if (node.kind === "script") {
      if (node.script === undefined)
        issue("agent", `${path}.script`, "Choose the project file this script step runs.");
    } else if (node.script !== undefined) {
      issue("agent", path, "Only a script step runs a script.");
    }
    const textOnly = isTextOnlyTeamFlowAgent(
      node.agentId === undefined ? undefined : agents.get(node.agentId),
    );
    if (textOnly && node.context !== undefined && SESSION_CONTEXTS.has(node.context))
      issue(
        "context",
        path,
        "A text-only agent has no session or thread to go on in; use fresh, selected or compact context.",
      );
    if (node.context !== undefined && SOURCE_CONTEXTS.has(node.context)) {
      if (node.sourceStepId === undefined)
        issue("context", path, "Choose the earlier step this one goes on from.");
    } else if (node.sourceStepId !== undefined) {
      issue("context", path, "Only compact or from-step context names a source step.");
    }
    if (node.skills !== undefined && (node.agentId === undefined || textOnly))
      issue("agent", path, "Only a step with a full agent uses skills.");
    if (node.workspaceFrom !== undefined) {
      if (node.agentId === undefined || textOnly)
        issue("context", path, "Only a step with a full agent works in another step's worktree.");
      else if (node.context !== undefined && RESUMING_CONTEXTS.has(node.context))
        issue(
          "context",
          path,
          "A step that goes on in an earlier session keeps its workspace. Use thread, fresh, selected or compact context.",
        );
    }
    if (node.kind === "subflow") {
      if (node.subflowId === undefined) issue("subflow", path, "Choose the subflow to run.");
      else if (!subflowIds.has(node.subflowId))
        issue("missing-reference", path, `No subflow "${node.subflowId}".`);
    } else if (node.subflowId !== undefined) {
      issue("subflow", path, "Only a subflow step names a subflow.");
    }
    if (node.context !== undefined && node.agentId === undefined)
      issue("context", path, "Only a step with an agent has context.");
    if (node.context === "selected" && (node.inputs?.length ?? 0) === 0)
      issue("context", path, "Name the steps whose results this step reads.");
    if (
      node.inputs !== undefined &&
      node.inputs.length > 0 &&
      node.context !== "selected" &&
      node.kind !== "script"
    )
      issue("context", path, "Inputs are read only with selected context.");
  }

  const next = new Map<string, string[]>();
  const incomingNext = new Map<string, number>();
  const sideTargets = new Set<string>();
  const sideSources = new Set<string>();
  const seenEdges = new Set<string>();
  scope.edges.forEach((edge, index) => {
    const path = `edges.${index}`;
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (from === undefined) issue("missing-reference", path, `No step "${edge.from}".`);
    if (to === undefined) issue("missing-reference", path, `No step "${edge.to}".`);
    const key = `${edge.kind}:${edge.from}>${edge.to}`;
    if (seenEdges.has(key)) issue("duplicate-id", path, "This connection is there twice.");
    seenEdges.add(key);
    if (edge.from === edge.to) issue("cycle", path, "A step cannot connect to itself.");
    if (BOUNDED_KINDS.has(edge.kind) && edge.limit === undefined)
      issue("limit", path, `A ${edge.kind} connection needs a limit.`);
    if (edge.kind === "next" && edge.limit !== undefined)
      issue("limit", path, "Only return, consult and delegate connections have a limit.");
    if (from === undefined || to === undefined) return;
    if (to.kind === "start") issue("edge", path, "Nothing leads into the start step.");
    const match = edge.match;
    if (match !== undefined) {
      if (edge.kind !== "next" && edge.kind !== "return")
        issue("edge", path, `A ${edge.kind} connection has no condition: its agent decides.`);
      else if (edge.kind === "next" && from.kind === "router" && from.agentId !== undefined)
        issue(
          "route",
          path,
          "This router's agent chooses the branch. Remove the condition, or the agent.",
        );
      if ("field" in match) {
        const source = match.step === undefined ? from : nodes.get(match.step);
        const field = source?.fields?.find((candidate) => candidate.name === match.field);
        if (source === undefined)
          issue("missing-reference", path, `No step "${match.step}" whose field this reads.`);
        else if (field === undefined)
          issue(
            "missing-reference",
            path,
            `"${source.name}" has no field "${match.field}".${match.step === undefined && from.kind === "router" ? " Name the step that has it." : ""}`,
          );
        else if (
          field.values !== undefined &&
          !field.values.some((value) => sameText(value, match.equals))
        )
          issue(
            "route",
            path,
            `"${match.equals}" is not one of the values of "${match.field}": ${field.values.join(", ")}.`,
          );
        if (
          source !== undefined &&
          source.id !== from.id &&
          !teamFlowReliableInputs(scope, from.id).has(source.id)
        )
          issue(
            "context",
            path,
            `"${source.name}" does not finish on every route before "${from.name}", so its field may be missing.`,
          );
      } else if (match.request !== "contains" && match.text.trim().startsWith("/")) {
        issue(
          "route",
          `nodes.${from.id}.match`,
          `The condition on "${to.name}" looks for "${match.text}", but a message that starts with "/" is a provider command and never starts a team. Use a plain first word, such as "ship".`,
        );
      }
    }
    if (from.kind === "output" && edge.kind !== "consult" && edge.kind !== "delegate")
      issue("edge", path, "An output step ends the graph.");
    if (edge.kind === "next") {
      next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
      incomingNext.set(edge.to, (incomingNext.get(edge.to) ?? 0) + 1);
      if (edge.when !== undefined && from.kind !== "router")
        issue("route", path, "Only a router's branches have labels.");
      if (from.kind === "router" && edge.when === undefined)
        issue("route", path, "Label each of the router's branches.");
    }
    if (edge.kind === "return" && from.kind === "script")
      issue("edge", path, "A script hands its output on; it cannot send work back.");
    if (edge.kind === "return" && from.kind === "router" && from.agentId === undefined)
      issue(
        "edge",
        path,
        "A router without an agent only chooses a branch; it cannot send work back.",
      );
    if (edge.kind === "return" && match !== undefined && !AGENT_KINDS.has(from.kind))
      issue("edge", path, `A ${from.kind} step's return has no condition.`);
    if (edge.kind === "consult" || edge.kind === "delegate") {
      if (from.agentId === undefined)
        issue("edge", path, `Only a step with an agent can ${edge.kind}.`);
      else if (isTextOnlyTeamFlowAgent(agents.get(from.agentId)))
        issue(
          "edge",
          path,
          `A text-only agent has no session to wait in, so it cannot ${edge.kind}.`,
        );
      if (to.kind !== "agent" && to.kind !== "subflow")
        issue("edge", path, `A ${edge.kind} target is an agent or subflow step.`);
      sideSources.add(edge.from);
      sideTargets.add(edge.to);
    }
  });

  for (const node of scope.nodes) {
    const from = (kind: TeamFlowEdgeKind) =>
      scope.edges.filter((edge) => edge.kind === kind && edge.from === node.id);
    const conditional = (edges: ReadonlyArray<TeamFlowEdge>) =>
      edges.filter((edge) => edge.match !== undefined).length;
    const returns = from("return");
    if (conditional(returns) > 0 && conditional(returns) < returns.length)
      issue(
        "edge",
        `nodes.${node.id}`,
        "Give every return of this step a condition, or none, so it is clear who decides.",
      );
    const branches = from("next");
    if (node.kind !== "router") {
      if (branches.length > 0 && conditional(branches) === branches.length)
        issue(
          "route",
          `nodes.${node.id}`,
          "Give this step one next connection without a condition, so the work always goes on.",
        );
      continue;
    }
    if (node.agentId === undefined && conditional(branches) !== branches.length - 1)
      issue(
        "agent",
        `nodes.${node.id}.agentId`,
        "A router without an agent needs a condition on every branch but exactly one. Add the conditions, or choose an agent.",
      );
    if (branches.length < 2)
      issue("route", `nodes.${node.id}`, "A router chooses between at least two branches.");
    const labels = branches.flatMap((edge) => (edge.when === undefined ? [] : [edge.when]));
    if (new Set(labels.map((label) => label.toLowerCase())).size !== labels.length)
      issue("route", `nodes.${node.id}`, "Each branch needs a different label.");
  }

  for (const target of sideTargets) {
    if ((nodes.get(target)?.fields?.length ?? 0) > 0)
      issue("agent", `nodes.${target}`, "A consulted step only answers; it submits no fields.");
    if (next.has(target) || incomingNext.has(target))
      issue(
        "edge",
        `nodes.${target}`,
        "A step that is consulted or delegated to is not part of the main path.",
      );
    if (sideSources.has(target))
      issue("edge", `nodes.${target}`, "A consulted step cannot consult in turn.");
  }

  // `next` must be acyclic; an order also tells which steps come before which.
  const order: string[] = [];
  const state = new Map<string, "open" | "done">();
  const visit = (id: string, trail: string[]): void => {
    const mark = state.get(id);
    if (mark === "done") return;
    if (mark === "open") {
      issue("cycle", `nodes.${id}`, `Steps loop without a limit: ${[...trail, id].join(" → ")}.`);
      return;
    }
    state.set(id, "open");
    for (const to of next.get(id) ?? []) visit(to, [...trail, id]);
    state.set(id, "done");
    order.push(id);
  };
  for (const node of scope.nodes) visit(node.id, []);

  const ancestors = new Map<string, Set<string>>();
  for (const id of [...order].reverse()) ancestors.set(id, ancestors.get(id) ?? new Set());
  for (const id of [...order].reverse()) {
    for (const to of next.get(id) ?? []) {
      const set = ancestors.get(to) ?? new Set<string>();
      set.add(id);
      for (const before of ancestors.get(id) ?? []) set.add(before);
      ancestors.set(to, set);
    }
  }

  scope.edges.forEach((edge, index) => {
    if (edge.kind !== "return") return;
    if (!(ancestors.get(edge.from)?.has(edge.to) ?? false))
      issue("edge", `edges.${index}`, "A return goes back to a step that came before.");
  });

  for (const node of scope.nodes) {
    const routes =
      (node.inputs?.length ?? 0) > 0 ||
      node.sourceStepId !== undefined ||
      node.workspaceFrom !== undefined
        ? teamFlowRoutes(scope, node.id)
        : undefined;
    const reliable = routes?.earlier;
    const sourceId = node.sourceStepId;
    if (sourceId !== undefined && node.context !== undefined && SOURCE_CONTEXTS.has(node.context)) {
      const source = nodes.get(sourceId);
      const path = `nodes.${node.id}`;
      if (source === undefined)
        issue("missing-reference", path, `No step "${sourceId}" to go on from.`);
      else if (source.agentId === undefined)
        issue(
          "context",
          path,
          `"${source.name}" has no agent whose work this step could go on from.`,
        );
      else if (!(reliable?.has(sourceId) ?? false))
        issue(
          "context",
          path,
          `"${source.name}" does not finish on every route before this step; a router can skip it.`,
        );
      else if (node.context === "from-step") {
        if (source.agentId !== node.agentId)
          issue("context", path, `Only "${source.name}"'s own agent can go on in its session.`);
        else if (isTextOnlyTeamFlowAgent(agents.get(source.agentId)))
          issue("context", path, "A text-only agent has no session to go on in.");
        else {
          // A turn can be continued only once. Mutually exclusive router branches never compete.
          const other = scope.nodes.find(
            (step) =>
              step.id !== node.id &&
              step.context === "from-step" &&
              step.sourceStepId === sourceId &&
              teamFlowRoutes(scope, node.id, "may").together.has(step.id),
          );
          if (other)
            issue(
              "context",
              `${path}.sourceStepId`,
              `"${other.name}" also continues "${source.name}". Choose a different source or start a fresh session.`,
            );
        }
      }
    }
    if (node.workspaceFrom !== undefined) {
      const owner = nodes.get(node.workspaceFrom);
      const path = `nodes.${node.id}`;
      if (owner === undefined)
        issue("missing-reference", path, `No step "${node.workspaceFrom}" whose worktree to use.`);
      else if (owner.agentId === undefined || isTextOnlyTeamFlowAgent(agents.get(owner.agentId)))
        issue("context", path, `"${owner.name}" has no full agent, so it has no worktree.`);
      else if (!(reliable?.has(owner.id) ?? false))
        issue(
          "context",
          path,
          `"${owner.name}" does not finish on every route before this step, so its worktree may not exist.`,
        );
    }
    for (const input of node.inputs ?? []) {
      if (!nodes.has(input))
        issue("missing-reference", `nodes.${node.id}`, `No step "${input}" to read.`);
      else if (!(ancestors.get(node.id)?.has(input) ?? false))
        issue("context", `nodes.${node.id}`, `"${input}" does not finish before this step.`);
      else if (!(reliable?.has(input) ?? false))
        issue(
          "context",
          `nodes.${node.id}`,
          `"${input}" does not run on every route to this step; a router can skip it.`,
        );
    }
  }

  // An agent has one session to go on in, and it does one turn at a time.
  scope.nodes.forEach((node, index) => {
    const own = conversing(node);
    if (own.size === 0) return;
    const other = scope.nodes
      .slice(0, index)
      .find(
        (step) =>
          [...conversing(step)].some((agentId) => own.has(agentId)) &&
          teamFlowMayRunTogether(scope, ancestors, step.id, node.id),
      );
    if (other === undefined) return;
    const shared = [...conversing(other)].find((agentId) => own.has(agentId))!;
    issue(
      "context",
      `nodes.${node.id}`,
      `"${other.name}" may run at the same time and goes on in the same session of "${agents.get(shared)?.name ?? shared}". Give one of them another context or agent.`,
    );
  });

  const reachable = new Set<string>();
  const queue = entry === undefined ? [] : [entry.id];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const edge of scope.edges)
      if (edge.from === id && edge.kind !== "return" && nodes.has(edge.to)) queue.push(edge.to);
  }
  for (const node of scope.nodes) {
    if (!reachable.has(node.id))
      issue("unreachable", `nodes.${node.id}`, "Nothing leads to this step.");
    if (
      node.kind !== "output" &&
      !sideTargets.has(node.id) &&
      reachable.has(node.id) &&
      !next.has(node.id)
    )
      issue("output", `nodes.${node.id}`, "This step leads nowhere; end the path with an output.");
  }
}

/** Every reason the graph cannot be published, empty when it can. */
export function validateTeamFlow(graph: TeamFlow): ReadonlyArray<TeamFlowIssue> {
  const issues: TeamFlowIssue[] = [];
  const agents = new Map<string, TeamFlowAgent>();
  for (const agent of graph.agents) {
    if (agents.has(agent.id))
      issues.push({
        code: "duplicate-id",
        path: `agents.${agent.id}`,
        message: "Every agent needs its own id.",
      });
    agents.set(agent.id, agent);
    if (isTextOnlyTeamFlowAgent(agent)) {
      if ((agent.skills?.length ?? 0) > 0)
        issues.push({
          code: "agent",
          path: `agents.${agent.id}`,
          message: "A text-only agent uses no skills.",
        });
      if (agent.workspace === "isolated")
        issues.push({
          code: "agent",
          path: `agents.${agent.id}`,
          message: "A text-only agent works in no workspace, so it cannot have its own worktree.",
        });
      if (agent.subagents === true)
        issues.push({
          code: "agent",
          path: `agents.${agent.id}`,
          message: "A text-only agent has no tools, so it cannot start subagents.",
        });
    }
    if (agent.lean !== undefined && agent.subagents === true)
      issues.push({
        code: "agent",
        path: `agents.${agent.id}`,
        message: "A lean session cannot start subagents.",
      });
    if (agent.lean !== undefined && agent.execution === "text")
      issues.push({
        code: "agent",
        path: `agents.${agent.id}`,
        message: "A text-only agent has no session to make lean.",
      });
  }
  const subflows = graph.subflows ?? [];
  const subflowIds = new Set<string>();
  for (const subflow of subflows) {
    if (subflowIds.has(subflow.id))
      issues.push({
        code: "duplicate-id",
        path: `subflows.${subflow.id}`,
        message: "Every subflow needs its own id.",
      });
    subflowIds.add(subflow.id);
  }
  const totalNodes = graph.nodes.length + subflows.reduce((sum, sub) => sum + sub.nodes.length, 0);
  if (totalNodes > MAX_TEAM_FLOW_NODES * 2)
    issues.push({ code: "too-large", path: "nodes", message: "The graph has too many steps." });

  // The agents a step goes on in the conversation of, every step inside a subflow included.
  const inSubflow = new Map<string, ReadonlySet<string>>();
  const conversing = (node: TeamFlowNode): ReadonlySet<string> => {
    if (node.kind !== "subflow" || node.subflowId === undefined)
      return new Set(
        node.context === "conversation" && node.agentId !== undefined ? [node.agentId] : [],
      );
    const known = inSubflow.get(node.subflowId);
    if (known !== undefined) return known;
    // A subflow that runs itself is an issue of its own; here it only must not loop.
    inSubflow.set(node.subflowId, new Set());
    const inner = subflows.find((subflow) => subflow.id === node.subflowId)?.nodes ?? [];
    const found = new Set(inner.flatMap((step) => [...conversing(step)]));
    inSubflow.set(node.subflowId, found);
    return found;
  };
  validateScope(
    { path: "", entry: graph.entry, nodes: graph.nodes, edges: graph.edges },
    agents,
    subflowIds,
    conversing,
    issues,
  );
  for (const subflow of subflows)
    validateScope(
      { path: `subflows.${subflow.id}`, ...subflow },
      agents,
      subflowIds,
      conversing,
      issues,
    );

  // Subflows may nest, but not into themselves and not deeper than the bound.
  const calls = new Map(
    subflows.map((subflow) => [
      subflow.id,
      subflow.nodes.flatMap((node) =>
        node.kind === "subflow" && node.subflowId !== undefined ? [node.subflowId] : [],
      ),
    ]),
  );
  const depths = new Map<string, number>();
  const depth = (id: string): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    // Re-entering an unfinished subflow means a cycle. Shared callees are evaluated once.
    depths.set(id, Number.POSITIVE_INFINITY);
    const levels = 1 + Math.max(0, ...(calls.get(id) ?? []).map(depth));
    depths.set(id, levels);
    return levels;
  };
  for (const subflow of subflows) {
    const levels = depth(subflow.id);
    if (levels === Number.POSITIVE_INFINITY)
      issues.push({
        code: "subflow",
        path: `subflows.${subflow.id}`,
        message: "A subflow cannot run itself.",
      });
    else if (levels > MAX_TEAM_FLOW_SUBFLOW_DEPTH)
      issues.push({
        code: "subflow",
        path: `subflows.${subflow.id}`,
        message: `Subflows nest at most ${MAX_TEAM_FLOW_SUBFLOW_DEPTH} deep.`,
      });
  }
  if (new TextEncoder().encode(JSON.stringify(graph)).byteLength > MAX_TEAM_FLOW_JSON_BYTES)
    issues.push({ code: "too-large", path: "", message: "The graph is too large." });
  return issues;
}

export const TEAM_FLOW_FILE_FORMAT = "t3code.team-flow";
/** The version of a file whose graph uses nothing the first format lacks. */
export const TEAM_FLOW_FILE_FORMAT_VERSION = 1;
/**
 * The version of a file with text-only agents, scripts or source steps. Importers of version 1
 * refuse it instead of dropping those fields, which would turn a text-only agent into a full one.
 */
export const TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION = 2;
/** The version of a file that uses any field added since: an older reader would drop it. */
export const TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION = 3;
/** The version of a file with a lean agent. Readers of version 3 would drop `lean` and run the agent full. */
export const TEAM_FLOW_FILE_LEAN_FORMAT_VERSION = 4;

const PortableOptionValue = Schema.Union([
  Schema.Boolean,
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,40}$/)),
]);

/** A model as a file names it: a hint, never applied without the importer choosing. */
export const TeamFlowPortableModel = Schema.Struct({
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,40}$/)),
        value: PortableOptionValue,
      }),
    ).check(Schema.isMaxLength(16)),
  ),
});
export type TeamFlowPortableModel = typeof TeamFlowPortableModel.Type;

export const TeamFlowPortableAgent = Schema.Struct({
  id: TeamFlowKey,
  name: Name,
  model: TeamFlowPortableModel,
  instructions: Schema.optionalKey(Text),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  skills: TeamFlowAgent.fields.skills,
  workspace: Schema.optionalKey(TeamFlowWorkspace),
  execution: Schema.optionalKey(TeamFlowAgentExecution),
  subagents: TeamFlowAgent.fields.subagents,
  lean: TeamFlowAgent.fields.lean,
});
export type TeamFlowPortableAgent = typeof TeamFlowPortableAgent.Type;

export const TeamFlowFile = Schema.Struct({
  format: Schema.Literal(TEAM_FLOW_FILE_FORMAT),
  formatVersion: Schema.Literals([
    TEAM_FLOW_FILE_FORMAT_VERSION,
    TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
    TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION,
    TEAM_FLOW_FILE_LEAN_FORMAT_VERSION,
  ]),
  flow: Schema.Struct({
    ...TeamFlow.fields,
    agents: Schema.Array(TeamFlowPortableAgent).check(Schema.isMaxLength(MAX_TEAM_FLOW_AGENTS)),
  }),
});
export type TeamFlowFile = typeof TeamFlowFile.Type;

const pickNode = (node: TeamFlowNode): TeamFlowNode => ({
  id: node.id,
  name: node.name,
  kind: node.kind,
  ...(node.agentId === undefined ? {} : { agentId: node.agentId }),
  ...(node.task === undefined ? {} : { task: node.task }),
  ...(node.context === undefined ? {} : { context: node.context }),
  ...(node.inputs === undefined ? {} : { inputs: [...node.inputs] }),
  ...(node.subflowId === undefined ? {} : { subflowId: node.subflowId }),
  ...(node.sourceStepId === undefined ? {} : { sourceStepId: node.sourceStepId }),
  ...(node.workspaceFrom === undefined ? {} : { workspaceFrom: node.workspaceFrom }),
  ...(node.script === undefined
    ? {}
    : {
        script: {
          path: node.script.path,
          ...(node.script.args === undefined ? {} : { args: [...node.script.args] }),
          ...(node.script.approval === undefined ? {} : { approval: node.script.approval }),
        },
      }),
  ...(node.skills === undefined ? {} : { skills: [...node.skills] }),
  ...(node.fields === undefined
    ? {}
    : {
        fields: node.fields.map((field) => ({
          name: field.name,
          ...(field.values === undefined ? {} : { values: [...field.values] }),
          ...(field.description === undefined ? {} : { description: field.description }),
        })),
      }),
  ...(node.position === undefined ? {} : { position: { x: node.position.x, y: node.position.y } }),
  ...(node.icon === undefined ? {} : { icon: node.icon }),
  ...(node.tone === undefined ? {} : { tone: node.tone }),
});

const pickEdge = (edge: TeamFlowEdge): TeamFlowEdge => ({
  from: edge.from,
  to: edge.to,
  kind: edge.kind,
  ...(edge.when === undefined ? {} : { when: edge.when }),
  ...(edge.limit === undefined ? {} : { limit: edge.limit }),
  ...(edge.match === undefined ? {} : { match: { ...edge.match } }),
});

const pickSteps = (graph: Pick<TeamFlow, "entry" | "nodes" | "edges" | "subflows" | "budget">) => ({
  entry: graph.entry,
  nodes: graph.nodes.map(pickNode),
  edges: graph.edges.map(pickEdge),
  ...(graph.subflows === undefined
    ? {}
    : {
        subflows: graph.subflows.map((subflow) => ({
          id: subflow.id,
          name: subflow.name,
          entry: subflow.entry,
          nodes: subflow.nodes.map(pickNode),
          edges: subflow.edges.map(pickEdge),
        })),
      }),
  ...(graph.budget === undefined ? {} : { budget: { tokens: graph.budget.tokens } }),
});

/**
 * Whether a graph uses what only the execution format carries: text-only agents, scripts or
 * source steps. A client checks it against the server's `teamFlowExecution` before saving one.
 */
export function teamFlowUsesExecution(
  graph: Pick<TeamFlow, "nodes" | "subflows"> & {
    readonly agents: ReadonlyArray<Pick<TeamFlowAgent, "execution">>;
  },
): boolean {
  if (graph.agents.some((agent) => agent.execution !== undefined)) return true;
  return [graph.nodes, ...(graph.subflows ?? []).map((subflow) => subflow.nodes)].some((nodes) =>
    nodes.some(
      (node) =>
        node.kind === "script" ||
        node.script !== undefined ||
        node.sourceStepId !== undefined ||
        node.context === "compact" ||
        node.context === "from-step",
    ),
  );
}

type FormatGraph = Pick<TeamFlow, "nodes" | "edges" | "subflows" | "budget"> & {
  readonly agents: ReadonlyArray<Pick<TeamFlowAgent, "execution" | "subagents" | "lean">>;
};

/** Whether a graph uses a field of the control format, which `teamFlowControl` servers keep. */
function teamFlowUsesControl(graph: FormatGraph): boolean {
  if (graph.budget !== undefined || graph.agents.some((agent) => agent.subagents !== undefined))
    return true;
  return [graph, ...(graph.subflows ?? [])].some(
    ({ nodes, edges }) =>
      edges.some(
        (edge) =>
          edge.match !== undefined ||
          ((edge.kind === "consult" || edge.kind === "delegate") &&
            nodes.some((node) => node.id === edge.to && node.kind === "subflow")),
      ) ||
      nodes.some(
        (node) =>
          node.context === "conversation" ||
          node.fields !== undefined ||
          node.skills !== undefined ||
          node.workspaceFrom !== undefined ||
          node.script?.approval !== undefined ||
          (node.kind === "router" && node.agentId === undefined),
      ),
  );
}

/** The oldest format that carries everything the graph uses. */
export function teamFlowFormatVersion(graph: FormatGraph): TeamFlowFile["formatVersion"] {
  if (graph.agents.some((agent) => agent.lean !== undefined))
    return TEAM_FLOW_FILE_LEAN_FORMAT_VERSION;
  if (teamFlowUsesControl(graph)) return TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION;
  return teamFlowUsesExecution(graph)
    ? TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION
    : TEAM_FLOW_FILE_FORMAT_VERSION;
}

/**
 * Whether a client that keeps team formats up to `formatVersion` keeps all of `graph`. A client
 * that names none predates the execution format: decoding would drop a text-only agent's
 * `execution` and the next publication would give it full tools.
 */
export function teamFlowReadableAt(graph: FormatGraph, formatVersion: number | undefined): boolean {
  return teamFlowFormatVersion(graph) <= (formatVersion ?? TEAM_FLOW_FILE_FORMAT_VERSION);
}

// Provider-specific options can name accounts, machines or credentials even in a short identifier.
const portableEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const portableModelName = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._+-]*)?$/;

/**
 * The file for a graph. Fields are copied by name, so a field added later stays out until it is
 * listed here. Provider instances and option values that could name a path or a host are left
 * out; the importer chooses each agent's model again.
 */
export function exportTeamFlowFile(graph: TeamFlow): TeamFlowFile {
  return {
    format: TEAM_FLOW_FILE_FORMAT,
    formatVersion: teamFlowFormatVersion(graph),
    flow: {
      name: graph.name,
      ...(graph.description === undefined ? {} : { description: graph.description }),
      agents: graph.agents.map((agent) => {
        const { model, options: selections } = agent.modelSelection;
        const options: Array<{ id: string; value: boolean | string }> = [];
        for (const { id, value } of selections ?? []) {
          if (id === "fastMode" && typeof value === "boolean") options.push({ id, value });
          if (
            (id === "effort" || id === "reasoningEffort") &&
            typeof value === "string" &&
            portableEfforts.has(value)
          )
            options.push({ id, value });
          if (options.length === 16) break;
        }
        return {
          id: agent.id,
          name: agent.name,
          model: {
            model: model.length <= 120 && portableModelName.test(model) ? model : "custom",
            ...(options.length === 0 ? {} : { options }),
          },
          ...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
          ...(agent.runtimeMode === undefined ? {} : { runtimeMode: agent.runtimeMode }),
          ...(agent.skills === undefined ? {} : { skills: [...agent.skills] }),
          ...(agent.workspace === undefined ? {} : { workspace: agent.workspace }),
          ...(agent.execution === undefined ? {} : { execution: agent.execution }),
          ...(agent.subagents === undefined ? {} : { subagents: agent.subagents }),
          ...(agent.lean === undefined ? {} : { lean: agent.lean }),
        };
      }),
      ...pickSteps(graph),
    },
  };
}

export type TeamFlowImportResult =
  | { readonly ok: true; readonly graph: TeamFlow; readonly issues: ReadonlyArray<TeamFlowIssue> }
  | { readonly ok: false; readonly missingAgentIds: ReadonlyArray<string> };

/**
 * A file's graph with the models the importer chose, keyed by agent id. Every agent needs one;
 * nothing in the file is run or loaded, scripts included. An agent keeps the execution the file
 * names, so a text-only agent never comes in as a full one. `issues` is what `validateTeamFlow`
 * finds.
 */
export function importTeamFlowFile(
  file: TeamFlowFile,
  models: Readonly<Record<string, ModelSelection>>,
): TeamFlowImportResult {
  const missingAgentIds = file.flow.agents
    .filter((agent) => !Object.hasOwn(models, agent.id))
    .map((agent) => agent.id);
  if (missingAgentIds.length > 0) return { ok: false, missingAgentIds };
  const graph: TeamFlow = {
    name: file.flow.name,
    ...(file.flow.description === undefined ? {} : { description: file.flow.description }),
    ...pickSteps(file.flow),
    agents: file.flow.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      modelSelection: models[agent.id]!,
      ...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
      ...(agent.runtimeMode === undefined ? {} : { runtimeMode: agent.runtimeMode }),
      ...(agent.skills === undefined ? {} : { skills: [...agent.skills] }),
      ...(agent.workspace === undefined ? {} : { workspace: agent.workspace }),
      ...(agent.execution === undefined ? {} : { execution: agent.execution }),
      ...(agent.subagents === undefined ? {} : { subagents: agent.subagents }),
      ...(agent.lean === undefined ? {} : { lean: agent.lean }),
    })),
  };
  return { ok: true, graph, issues: validateTeamFlow(graph) };
}

export const TeamFlowRunStatus = Schema.Literals([
  "running",
  "paused",
  "waiting-approval",
  "completed",
  "failed",
  "cancelled",
]);
export type TeamFlowRunStatus = typeof TeamFlowRunStatus.Type;

export const TeamFlowStepStatus = Schema.Literals([
  "pending",
  "running",
  "waiting-approval",
  "completed",
  "failed",
  "skipped",
  "cancelled",
  "exhausted",
]);
export type TeamFlowStepStatus = typeof TeamFlowStepStatus.Type;

/**
 * What a step attempt's model work used, as its provider reported it. A missing counter is
 * unknown, never zero. Cached and cache-creation tokens are part of `inputTokens`, not added to
 * it. `partial` marks a total that is missing some turn's or provider's counts.
 */
export const TeamFlowUsage = Schema.Struct({
  inputTokens: Schema.optionalKey(NonNegativeInt),
  outputTokens: Schema.optionalKey(NonNegativeInt),
  cachedInputTokens: Schema.optionalKey(NonNegativeInt),
  cacheCreationTokens: Schema.optionalKey(NonNegativeInt),
  /** Model requests the provider made, when it says; a T3 turn is not one request. */
  requests: Schema.optionalKey(NonNegativeInt),
  partial: Schema.optionalKey(Schema.Boolean),
});
export type TeamFlowUsage = typeof TeamFlowUsage.Type;

const USAGE_COUNTERS = [
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "requests",
] as const;

/**
 * Two usages of separate turns added up. A counter one of them lacks stays the other's and the
 * total is marked partial; unknown stays unknown when both lack it. Neither input is changed.
 */
export function addTeamFlowUsage(
  total: TeamFlowUsage | undefined,
  more: TeamFlowUsage | undefined,
): TeamFlowUsage | undefined {
  if (total === undefined) return more === undefined ? undefined : { ...more };
  if (more === undefined) return { ...total, partial: true };
  const sum: { -readonly [K in keyof TeamFlowUsage]: TeamFlowUsage[K] } = {};
  let partial = total.partial === true || more.partial === true;
  for (const counter of USAGE_COUNTERS) {
    const a = total[counter];
    const b = more[counter];
    if (a === undefined && b === undefined) continue;
    if (a === undefined || b === undefined) partial = true;
    sum[counter] = Math.min(Number.MAX_SAFE_INTEGER, (a ?? 0) + (b ?? 0));
  }
  if (partial) sum.partial = true;
  return sum;
}

export const TeamFlowStepProgress = Schema.Struct({
  /** Stable across restarts and retries of delivery: names the step and its attempt. */
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  nodeId: TeamFlowKey,
  /** Subflow step ids from the top graph down, when the step runs inside one. */
  subflowPath: Schema.optionalKey(
    Schema.Array(TeamFlowKey).check(Schema.isMaxLength(MAX_TEAM_FLOW_SUBFLOW_DEPTH)),
  ),
  attempt: PositiveInt,
  status: TeamFlowStepStatus,
  /** Set while the step waits for the agent it asked; that attempt's key. */
  waitingOn: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /** The branch a router chose. */
  branch: Schema.optionalKey(Label),
  threadId: Schema.optionalKey(ThreadId),
  runtimeRequestId: Schema.optionalKey(RuntimeRequestId),
  startedAt: Schema.optionalKey(IsoDateTime),
  completedAt: Schema.optionalKey(IsoDateTime),
  tokens: Schema.optionalKey(NonNegativeInt),
  /** Every turn of this attempt, failed ones and those around a consultation included. */
  usage: Schema.optionalKey(TeamFlowUsage),
  summary: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(SUMMARY_MAX_CHARS))),
  error: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(SUMMARY_MAX_CHARS))),
});
export type TeamFlowStepProgress = typeof TeamFlowStepProgress.Type;

/** How often a bounded connection was taken, against its `limit`. */
export const TeamFlowEdgeUse = Schema.Struct({
  from: TeamFlowKey,
  to: TeamFlowKey,
  kind: TeamFlowEdgeKind,
  subflowPath: TeamFlowStepProgress.fields.subflowPath,
  used: NonNegativeInt,
});
export type TeamFlowEdgeUse = typeof TeamFlowEdgeUse.Type;

export const TeamFlowProgress = Schema.Struct({
  flowId: TeamFlowId,
  version: PositiveInt,
  status: TeamFlowRunStatus,
  steps: Schema.Array(TeamFlowStepProgress).check(Schema.isMaxLength(MAX_TEAM_FLOW_PROGRESS_STEPS)),
  edges: Schema.Array(TeamFlowEdgeUse).check(Schema.isMaxLength(MAX_TEAM_FLOW_EDGES)),
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type TeamFlowProgress = typeof TeamFlowProgress.Type;

export const TeamFlowSubscribeInput = Schema.Struct({});
export type TeamFlowSubscribeInput = typeof TeamFlowSubscribeInput.Type;

/** A snapshot first, then each team whose latest version or archive state changed. */
export const TeamFlowCatalogEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), flows: Schema.Array(TeamFlowSummary) }),
  Schema.Struct({ type: Schema.Literal("upserted"), flow: TeamFlowSummary }),
]);
export type TeamFlowCatalogEvent = typeof TeamFlowCatalogEvent.Type;

export const TeamFlowHistoryInput = Schema.Struct({ id: TeamFlowId });
export type TeamFlowHistoryInput = typeof TeamFlowHistoryInput.Type;

export const TeamFlowHistoryResult = Schema.Struct({
  summary: TeamFlowSummary,
  /** Newest first. */
  versions: Schema.Array(TeamFlowVersionInfo),
});
export type TeamFlowHistoryResult = typeof TeamFlowHistoryResult.Type;

/**
 * The newest team format the client keeps whole (`TEAM_FLOW_FILE_LEAN_FORMAT_VERSION` for one
 * that knows every field here). Older clients send none, so the
 * server refuses them a team that needs a later format (`forbidden`) instead of letting them drop
 * fields; servers that predate this field ignore it.
 */
export const TeamFlowReaderFormatVersion = Schema.optionalKey(PositiveInt);

export const TeamFlowGetInput = Schema.Struct({
  id: TeamFlowId,
  version: PositiveInt,
  formatVersion: TeamFlowReaderFormatVersion,
});
export type TeamFlowGetInput = typeof TeamFlowGetInput.Type;

/**
 * Without `id`, creates a team at version 1. With `id`, publishes the next version only while
 * `expectedVersion` is still the latest; otherwise fails with `conflict`. A client whose
 * `formatVersion` does not keep the latest version whole cannot publish over it (`forbidden`).
 */
export const TeamFlowPublishInput = Schema.Struct({
  graph: TeamFlow,
  /** Only on the first publish. Reject a draft based on a changed or removed team. */
  migrateFrom: Schema.optionalKey(AgentTeam),
  id: Schema.optionalKey(TeamFlowId),
  expectedVersion: Schema.optionalKey(PositiveInt),
  formatVersion: TeamFlowReaderFormatVersion,
});
export type TeamFlowPublishInput = typeof TeamFlowPublishInput.Type;

export const TeamFlowPublishResult = Schema.Struct({
  summary: TeamFlowSummary,
  version: TeamFlowVersion,
});
export type TeamFlowPublishResult = typeof TeamFlowPublishResult.Type;

export const TeamFlowArchiveInput = Schema.Struct({ id: TeamFlowId });
export type TeamFlowArchiveInput = typeof TeamFlowArchiveInput.Type;

export const TeamFlowErrorReason = Schema.Literals([
  "not-found",
  "conflict",
  "invalid",
  "archived",
  "forbidden",
  "full",
  "storage",
]);
export type TeamFlowErrorReason = typeof TeamFlowErrorReason.Type;

export class TeamFlowError extends Schema.TaggedError<TeamFlowError>()("TeamFlowError", {
  reason: TeamFlowErrorReason,
  detail: Schema.String,
  /** With `conflict`: the version that is latest now. */
  currentVersion: Schema.optional(PositiveInt),
  /** With `invalid`. */
  issues: Schema.optional(Schema.Array(TeamFlowIssue)),
}) {
  override get message(): string {
    return `Team flow failed (${this.reason}): ${this.detail}`;
  }
}

import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  addTeamFlowUsage,
  parseTeamFlowPick,
  teamFlowPick,
  teamFlowScriptApprovalQuestion,
  type TeamFlowProgress,
  type TeamFlowScript,
  type TeamFlowStepProgress,
  type TeamFlowStepStatus,
  type TeamFlowUsage,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowCatalogEvent,
  type TeamFlowEdge,
  type TeamFlowNode,
  type TeamFlowSummary,
} from "@t3tools/contracts/teamFlow";
import { msg, type Msg } from "gt-i18n";

const newestFirst = (a: TeamFlowSummary, b: TeamFlowSummary) =>
  a.publishedAt === b.publishedAt
    ? a.id.localeCompare(b.id)
    : a.publishedAt < b.publishedAt
      ? 1
      : -1;

/** The catalog after one event of `teamFlows.subscribe`; a snapshot replaces it. */
export function applyTeamFlowCatalogEvent(
  catalog: ReadonlyArray<TeamFlowSummary> | undefined,
  event: TeamFlowCatalogEvent,
): ReadonlyArray<TeamFlowSummary> {
  if (event.type === "snapshot") return [...event.flows].sort(newestFirst);
  return [...(catalog ?? []).filter((flow) => flow.id !== event.flow.id), event.flow].sort(
    newestFirst,
  );
}

/** Teams a new thread may pick: archived ones keep their versions but take no new threads. */
export const pickableTeamFlows = (catalog: ReadonlyArray<TeamFlowSummary>) =>
  catalog.filter((flow) => flow.archivedAt === null);

/** Archiving a graph must not bring its old settings back into the picker. */
export function unmigratedAgentTeams(
  teams: ReadonlyArray<AgentTeam>,
  catalog: ReadonlyArray<TeamFlowSummary> | undefined,
) {
  const migrated = new Set(catalog?.map((flow) => flow.migratedFrom));
  return teams.filter((team) => !migrated.has(team.id));
}

export interface TeamFlowPickStatus {
  readonly id: string;
  readonly pinnedVersion: number;
  /** Undefined while the catalog does not list the team, as after a different environment. */
  readonly summary: TeamFlowSummary | undefined;
  /** A newer version exists. The pick stays on `pinnedVersion` until the person updates it. */
  readonly updateAvailable: boolean;
  readonly archived: boolean;
}

/**
 * Where a thread's pick stands against the catalog. Undefined when `agentTeamId` is not a pick
 * or a named team holds that exact id, which wins.
 */
export function teamFlowPickStatus(
  agentTeamId: string | undefined,
  catalog: ReadonlyArray<TeamFlowSummary>,
  namedTeamIds: ReadonlyArray<string> = [],
): TeamFlowPickStatus | undefined {
  if (agentTeamId === undefined || namedTeamIds.includes(agentTeamId)) return undefined;
  const pick = parseTeamFlowPick(agentTeamId);
  if (pick === undefined) return undefined;
  const summary = catalog.find((flow) => flow.id === pick.id);
  return {
    id: pick.id,
    pinnedVersion: pick.version,
    summary,
    updateAvailable: summary !== undefined && summary.version > pick.version,
    archived: summary?.archivedAt !== null && summary !== undefined,
  };
}

/** The pick for a team's latest version, for an explicit update. */
export const latestTeamFlowPick = (summary: TeamFlowSummary) =>
  teamFlowPick(summary.id, summary.version);

export interface TeamFlowStarterInput {
  readonly name: string;
  /** Chosen by the person; the starter never picks a model itself. */
  readonly models: {
    readonly lead: ModelSelection;
    readonly developer: ModelSelection;
    readonly reviewer: ModelSelection;
    /** Without one there is no test step. */
    readonly tester?: ModelSelection;
    /** Without one the developer consults nobody. */
    readonly advisor?: ModelSelection;
  };
  /** Localized names; the graph stores them as written. */
  readonly labels: {
    readonly lead: string;
    readonly developer: string;
    readonly reviewer: string;
    readonly tester: string;
    readonly advisor: string;
    readonly start: string;
    readonly route: string;
    readonly answer: string;
    readonly build: string;
    readonly consult: string;
    readonly test: string;
    readonly review: string;
    readonly approve: string;
    readonly output: string;
    readonly questionBranch: string;
    readonly taskBranch: string;
    readonly reworkBranch: string;
  };
  readonly tasks?: Partial<
    Record<
      "route" | "answer" | "build" | "consult" | "test" | "review" | "approve" | "output",
      string
    >
  >;
  /** Ask the person before the result goes out. */
  readonly approval?: boolean;
  /** How often review may send work back; 0 for never. */
  readonly reworkLimit?: number;
  readonly consultLimit?: number;
}

/**
 * The approved starter: the lead routes a question to an answer or a task to the developer, who
 * may consult an advisor; tests and review run in parallel, review may send work back, and the
 * lead reports the result.
 */
export function buildStarterTeamFlow(input: TeamFlowStarterInput): TeamFlow {
  const { models, labels } = input;
  const task = (key: keyof NonNullable<TeamFlowStarterInput["tasks"]>) => {
    const text = input.tasks?.[key]?.trim();
    return text === undefined || text.length === 0 ? {} : { task: text };
  };
  const agents: TeamFlowAgent[] = [
    { id: "lead", name: labels.lead, modelSelection: models.lead },
    { id: "developer", name: labels.developer, modelSelection: models.developer },
    { id: "reviewer", name: labels.reviewer, modelSelection: models.reviewer },
    ...(models.tester === undefined
      ? []
      : [{ id: "tester", name: labels.tester, modelSelection: models.tester }]),
    ...(models.advisor === undefined
      ? []
      : [{ id: "advisor", name: labels.advisor, modelSelection: models.advisor }]),
  ];
  const checks: TeamFlowNode[] = [
    ...(models.tester === undefined
      ? []
      : [
          {
            id: "test",
            name: labels.test,
            kind: "agent" as const,
            agentId: "tester",
            context: "fresh" as const,
            icon: "flask-conical",
            tone: "green" as const,
            ...task("test"),
          },
        ]),
    {
      id: "review",
      name: labels.review,
      kind: "agent",
      agentId: "reviewer",
      context: "fresh",
      icon: "scan-eye",
      tone: "purple",
      ...task("review"),
    },
  ];
  const last = input.approval === true ? "approve" : "output";
  const nodes: TeamFlowNode[] = [
    { id: "start", name: labels.start, kind: "start" },
    {
      id: "route",
      name: labels.route,
      kind: "router",
      agentId: "lead",
      context: "thread",
      icon: "split",
      tone: "blue",
      ...task("route"),
    },
    {
      id: "answer",
      name: labels.answer,
      kind: "output",
      agentId: "lead",
      context: "thread",
      icon: "message-square",
      tone: "muted",
      ...task("answer"),
    },
    {
      id: "build",
      name: labels.build,
      kind: "agent",
      agentId: "developer",
      context: "continue",
      icon: "code-xml",
      tone: "blue",
      ...task("build"),
    },
    ...(models.advisor === undefined
      ? []
      : [
          {
            id: "consult",
            name: labels.consult,
            kind: "agent" as const,
            agentId: "advisor",
            context: "continue" as const,
            icon: "messages-square",
            tone: "purple" as const,
            ...task("consult"),
          },
        ]),
    ...checks,
    ...(input.approval === true
      ? [
          {
            id: "approve",
            name: labels.approve,
            kind: "approval" as const,
            icon: "hand",
            tone: "amber" as const,
            ...task("approve"),
          },
        ]
      : []),
    {
      id: "output",
      name: labels.output,
      kind: "output",
      agentId: "lead",
      context: "thread",
      icon: "check-check",
      tone: "green",
      ...task("output"),
    },
  ];
  const reworkLimit = input.reworkLimit ?? 2;
  const edges: TeamFlowEdge[] = [
    { from: "start", to: "route", kind: "next" },
    { from: "route", to: "answer", kind: "next", when: labels.questionBranch },
    { from: "route", to: "build", kind: "next", when: labels.taskBranch },
    ...(models.advisor === undefined
      ? []
      : [
          {
            from: "build",
            to: "consult",
            kind: "consult" as const,
            limit: input.consultLimit ?? 2,
          },
        ]),
    ...checks.flatMap((check): TeamFlowEdge[] => [
      { from: "build", to: check.id, kind: "next" },
      { from: check.id, to: last, kind: "next" },
    ]),
    ...(input.approval === true ? [{ from: "approve", to: "output", kind: "next" as const }] : []),
    ...(reworkLimit > 0
      ? [
          {
            from: "review",
            to: "build",
            kind: "return" as const,
            when: labels.reworkBranch,
            limit: reworkLimit,
          },
        ]
      : []),
  ];
  return { name: input.name, agents, entry: "start", nodes, edges };
}

export type TeamFlowControlAction = "pause" | "resume" | "retry" | "stop";

interface TeamFlowStepRow {
  /** The latest attempt's key, which `retry` names. */
  readonly key: string;
  readonly nodeId: string;
  readonly subflowPath: ReadonlyArray<string>;
  readonly attempt: number;
  readonly status: TeamFlowStepStatus;
  readonly threadId?: ThreadId;
  readonly branch?: string;
  readonly summary?: string;
  readonly error?: string;
  readonly retryable: boolean;
  /** Every attempt of this step in the order they ran, the latest last. */
  readonly attempts: ReadonlyArray<TeamFlowStepProgress>;
}

export interface TeamFlowRunView {
  readonly runId: RunId;
  readonly progress: TeamFlowProgress;
  /** One row per step, at its latest attempt, in the order the steps first ran. */
  readonly steps: ReadonlyArray<TeamFlowStepRow>;
  readonly finished: number;
  readonly ended: boolean;
  readonly actions: ReadonlyArray<Exclude<TeamFlowControlAction, "retry">>;
}

const ENDED_RUNS = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const ENDED_FLOWS = new Set<TeamFlowProgress["status"]>(["completed", "failed", "cancelled"]);
/** The runtime retries only these; `resume` runs them all again. */
const HELD_STEPS = new Set<TeamFlowStepStatus>(["failed", "exhausted"]);
const FINISHED_STEPS = new Set<TeamFlowStepStatus>(["completed", "skipped"]);
const NOT_STARTED_RUNS = new Set<OrchestrationV2Run["status"]>(["preparing", "queued"]);

type RunFields = Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "teamFlow">;

/**
 * The thread's newest team flow run, while no later turn has started; a queued message does not
 * hide it.
 */
export function currentTeamFlowRun(runs: ReadonlyArray<RunFields>): TeamFlowRunView | null {
  let flowRun: RunFields | undefined;
  for (const run of runs) {
    if (run.teamFlow !== undefined && (flowRun === undefined || run.ordinal > flowRun.ordinal)) {
      flowRun = run;
    }
  }
  if (flowRun?.teamFlow === undefined) return null;
  const { ordinal } = flowRun;
  if (runs.some((run) => run.ordinal > ordinal && !NOT_STARTED_RUNS.has(run.status))) return null;
  return teamFlowRunView(flowRun.id, flowRun.teamFlow, flowRun.status);
}

function teamFlowRunView(
  runId: RunId,
  progress: TeamFlowProgress,
  runStatus: OrchestrationV2Run["status"],
): TeamFlowRunView {
  const ended = ENDED_FLOWS.has(progress.status) || ENDED_RUNS.has(runStatus);
  const latest = new Map<string, TeamFlowStepProgress>();
  const attempts = new Map<string, Map<string, TeamFlowStepProgress>>();
  for (const step of progress.steps) {
    const id = [...(step.subflowPath ?? []), step.nodeId].join("/");
    const byKey = attempts.get(id) ?? new Map<string, TeamFlowStepProgress>();
    // Number the row across subflow retries. The original key still identifies the actual turn.
    const ordinal = byKey.get(step.key)?.attempt ?? Math.max(step.attempt, byKey.size + 1);
    const row = ordinal === step.attempt ? step : { ...step, attempt: ordinal };
    latest.set(id, row);
    byKey.set(step.key, row);
    attempts.set(id, byKey);
  }
  const steps = [...latest].map(([id, step]): TeamFlowStepRow => ({
    key: step.key,
    nodeId: step.nodeId,
    subflowPath: step.subflowPath ?? [],
    attempt: step.attempt,
    status: step.status,
    ...(step.threadId === undefined ? {} : { threadId: step.threadId }),
    ...(step.branch === undefined ? {} : { branch: step.branch }),
    ...(step.summary === undefined ? {} : { summary: step.summary }),
    ...(step.error === undefined ? {} : { error: step.error }),
    retryable: !ended && HELD_STEPS.has(step.status),
    attempts: [...(attempts.get(id)?.values() ?? [])],
  }));
  return {
    runId,
    progress,
    steps,
    finished: steps.filter((step) => FINISHED_STEPS.has(step.status)).length,
    ended,
    actions: ended ? [] : progress.status === "paused" ? ["resume", "stop"] : ["pause", "stop"],
  };
}

/** The step a row stands for in the pinned graph, inside the subflows its path names. */
export function teamFlowStepNode(
  graph: TeamFlow,
  step: Pick<TeamFlowStepRow, "nodeId" | "subflowPath">,
): TeamFlowNode | undefined {
  let nodes: ReadonlyArray<TeamFlowNode> = graph.nodes;
  for (const nodeId of step.subflowPath) {
    const subflowId = nodes.find(
      (node) => node.id === nodeId && node.kind === "subflow",
    )?.subflowId;
    const subflow = graph.subflows?.find((candidate) => candidate.id === subflowId);
    if (subflow === undefined) return undefined;
    nodes = subflow.nodes;
  }
  return nodes.find((node) => node.id === step.nodeId);
}

/** What the chat's status row needs beyond the run's progress; all of it is optional. */
export interface TeamFlowStatusContext {
  /** The run's pinned graph, for step and agent names; step ids stand in until it loads. */
  readonly graph?: TeamFlow | null;
  /** What the agent of `teamFlowReportThreadId`'s thread says it is doing. */
  readonly report?: string | null;
}

// A step that asked another agent stays `running` while it only waits for the answer.
function workingSteps(progress: Pick<TeamFlowProgress, "steps">) {
  const active = progress.steps.filter(
    (step) =>
      step.waitingOn === undefined && (step.status === "running" || step.status === "pending"),
  );
  const running = active.filter((step) => step.status === "running");
  return running.length > 0 ? running : active;
}

/** The thread whose agent alone is working for the run, so its own report can be shown. */
function teamFlowReportThreadId(
  progress: Pick<TeamFlowProgress, "status" | "steps">,
): ThreadId | null {
  if (progress.status !== "running") return null;
  const steps = workingSteps(progress);
  return steps.length === 1 ? (steps[0]?.threadId ?? null) : null;
}

/** What a client reads to describe the thread's live team flow run; null when it has none. */
export function teamFlowStatusSource(runs: ReadonlyArray<RunFields>): {
  readonly flowId: string;
  readonly version: number;
  readonly reportThreadId: ThreadId | null;
} | null {
  let live: TeamFlowProgress | undefined;
  let ordinal = -1;
  for (const run of runs) {
    if (run.teamFlow === undefined || run.ordinal < ordinal) continue;
    if (ENDED_RUNS.has(run.status) || ENDED_FLOWS.has(run.teamFlow.status)) continue;
    live = run.teamFlow;
    ordinal = run.ordinal;
  }
  return live === undefined
    ? null
    : {
        flowId: live.flowId,
        version: live.version,
        reportThreadId: teamFlowReportThreadId(live),
      };
}

// The agent and its step, by the names the pinned graph gives them.
function stepName(step: TeamFlowStepProgress, graph: TeamFlow | null): string {
  const node =
    graph === null
      ? undefined
      : teamFlowStepNode(graph, { nodeId: step.nodeId, subflowPath: step.subflowPath ?? [] });
  const name = node?.name ?? step.nodeId;
  const agent = graph?.agents.find((candidate) => candidate.id === node?.agentId)?.name;
  return agent === undefined || agent === name ? name : `${agent} · ${name}`;
}

/** Who asks from a step's thread, named as the status row names it; undefined for another thread. */
export function teamFlowStepThreadName(
  runs: ReadonlyArray<RunFields>,
  threadId: ThreadId,
  graph: TeamFlow | null | undefined,
): string | undefined {
  let latest: { readonly ordinal: number; readonly step: TeamFlowStepProgress } | undefined;
  for (const run of runs) {
    const step = run.teamFlow?.steps.findLast((candidate) => candidate.threadId === threadId);
    if (step !== undefined && (latest === undefined || run.ordinal > latest.ordinal)) {
      latest = { ordinal: run.ordinal, step };
    }
  }
  return latest === undefined ? undefined : stepName(latest.step, graph ?? null);
}

/**
 * What a team flow run is doing, for the chat's status row: who works on which step, with that
 * agent's own report when one step works alone. Null once the run ended.
 */
export function teamFlowStatusLabel(
  progress: Pick<TeamFlowProgress, "status" | "steps">,
  context: TeamFlowStatusContext = {},
): string | Msg | null {
  if (ENDED_FLOWS.has(progress.status)) return null;
  const graph = context.graph ?? null;
  const name = (step: TeamFlowStepProgress) => stepName(step, graph);
  if (progress.status === "waiting-approval") {
    const step = progress.steps.findLast((candidate) => candidate.status === "waiting-approval");
    return step === undefined
      ? msg({ context: "team flow run status" })`Waiting for your approval`
      : msg({
          context: "team flow run status",
        })`Waiting for your approval: ${{ step: name(step) }}`;
  }
  if (progress.status === "paused") return msg({ context: "team flow run status" })`Team paused`;
  const steps = workingSteps(progress);
  const [only] = steps;
  if (only === undefined) return msg({ context: "team flow run status" })`Team is working`;
  if (steps.length > 1) return steps.map(name).join(", ");
  const report = context.report?.trim();
  return report === undefined || report === "" ? name(only) : `${name(only)}: ${report}`;
}

/** A team flow approval's step name, which its request item carries as the title. */
export function teamFlowApprovalStepName(
  turnItems: ReadonlyArray<{
    readonly type: string;
    readonly title?: string | null;
    readonly requestId?: unknown;
  }>,
  requestId: string,
): string | undefined {
  const item = turnItems.findLast(
    (candidate) => candidate.type === "approval_request" && candidate.requestId === requestId,
  );
  const title = item?.title?.trim();
  return title === undefined || title === "" ? undefined : title;
}

/** What a step does with models: an agent's turns, a script's none, or a gate's nothing to count. */
export type TeamFlowStepWork = "model" | "script" | "none";

function teamFlowStepWork(node: TeamFlowNode): TeamFlowStepWork {
  if (node.kind === "script") return "script";
  if (node.kind === "agent" || node.kind === "router" || node.kind === "output") {
    // An output without an agent only joins results.
    return node.agentId === undefined ? "none" : "model";
  }
  return "none";
}

/** Usage counted for one or more attempts. A metric absent from `usage` is unknown, never zero. */
export interface TeamFlowUsageTally {
  /** Counters as providers reported them; script attempts add a real zero. */
  readonly usage: Omit<TeamFlowUsage, "partial">;
  /** An older server's single token count, for attempts that report no `usage`. */
  readonly legacyTokens?: number;
  /** Some attempt or counter reported nothing, so the numbers shown are a lower bound. */
  readonly partial: boolean;
}

const SCRIPT_USAGE: Omit<TeamFlowUsage, "partial"> = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  requests: 0,
};

const withoutPartial = ({ partial: _partial, ...counters }: TeamFlowUsage) => counters;

/**
 * One attempt's usage, or undefined when there is none to show: a gate, a step not started yet,
 * or, without the graph, a step with no counts and no thread of its own.
 */
export function teamFlowAttemptUsage(
  attempt: Pick<TeamFlowStepProgress, "usage" | "tokens" | "startedAt" | "threadId">,
  work?: TeamFlowStepWork,
): TeamFlowUsageTally | undefined {
  if (work === "none") return undefined;
  // A script calls no model, whatever it reports.
  if (work === "script") return { usage: SCRIPT_USAGE, partial: false };
  // `usage` covers every turn of the attempt, so `tokens` beside it would count them twice.
  if (attempt.usage !== undefined) {
    const usage = withoutPartial(attempt.usage);
    if (Object.keys(usage).length > 0) return { usage, partial: attempt.usage.partial === true };
    if (attempt.tokens === undefined) return { usage, partial: true };
  }
  if (attempt.tokens !== undefined) {
    return { usage: {}, legacyTokens: attempt.tokens, partial: false };
  }
  const modelWork = work === "model" || (work === undefined && attempt.threadId !== undefined);
  return modelWork && attempt.startedAt !== undefined ? { usage: {}, partial: true } : undefined;
}

/** Every attempt of the run added up, retries and subflow runs included. */
export function teamFlowRunUsage(
  progress: Pick<TeamFlowProgress, "steps">,
  graph: TeamFlow | null,
): TeamFlowUsageTally | undefined {
  const attempts = new Map<string, TeamFlowStepProgress>();
  for (const step of progress.steps) attempts.set(step.key, step);
  let usage: TeamFlowUsage | undefined;
  let script: TeamFlowUsageTally | undefined;
  let legacyTokens: number | undefined;
  let partial = false;
  let any = false;
  for (const attempt of attempts.values()) {
    const work = teamFlowAttemptWork(graph, attempt);
    const tally = teamFlowAttemptUsage(attempt, work);
    if (tally === undefined) continue;
    // Script zeros never fill in unreported model counters. A model's own zeros still count.
    if (work === "script") {
      script = tally;
      continue;
    }
    any = true;
    if (tally.partial) partial = true;
    if (tally.legacyTokens !== undefined) {
      legacyTokens = Math.min(Number.MAX_SAFE_INTEGER, (legacyTokens ?? 0) + tally.legacyTokens);
    }
    if (Object.keys(tally.usage).length === 0) continue;
    usage = usage === undefined ? { ...tally.usage } : addTeamFlowUsage(usage, tally.usage);
  }
  if (!any) return script;
  if (usage?.partial === true) partial = true;
  // Old single counts cannot be split into input and output, so the counters miss them.
  if (legacyTokens !== undefined && usage !== undefined) partial = true;
  return {
    usage: usage === undefined ? {} : withoutPartial(usage),
    ...(legacyTokens === undefined ? {} : { legacyTokens }),
    partial,
  };
}

/** How an attempt's step works in the pinned graph; undefined while the graph is not loaded. */
export function teamFlowAttemptWork(
  graph: TeamFlow | null,
  attempt: Pick<TeamFlowStepProgress, "nodeId" | "subflowPath">,
): TeamFlowStepWork | undefined {
  if (graph === null) return undefined;
  const node = teamFlowStepNode(graph, {
    nodeId: attempt.nodeId,
    subflowPath: attempt.subflowPath ?? [],
  });
  return node === undefined ? undefined : teamFlowStepWork(node);
}

export type TeamFlowUsageMetric =
  | "inputTokens"
  | "cachedInputTokens"
  | "cacheCreationTokens"
  | "outputTokens"
  | "requests"
  | "legacyTokens";

/**
 * The known metrics in reading order, zeros included. Cached and cache-creation tokens are part
 * of input tokens: show them as its detail, never add them to it.
 */
export function teamFlowUsageMetrics(
  tally: TeamFlowUsageTally,
): ReadonlyArray<{ readonly metric: TeamFlowUsageMetric; readonly value: number }> {
  const metrics: Array<{ metric: TeamFlowUsageMetric; value: number }> = [];
  for (const metric of [
    "inputTokens",
    "cachedInputTokens",
    "cacheCreationTokens",
    "outputTokens",
    "requests",
  ] as const) {
    const value = tally.usage[metric];
    if (value !== undefined) metrics.push({ metric, value });
  }
  if (tally.legacyTokens !== undefined) {
    metrics.push({ metric: "legacyTokens", value: tally.legacyTokens });
  }
  return metrics;
}

/** A script step's approval: what runs, and the digest its run pinned, absent on older runs. */
export type TeamFlowScriptApproval = TeamFlowScript & {
  readonly sha256?: string;
  /** With `approval: "run"`: the steps whose results the script reads, which can differ. */
  readonly reads?: ReadonlyArray<string>;
};

const STANDARD_INPUT =
  /^Standard input: your message, (?:the same in each run\.|and the results of these steps, which can differ in each run: (.*))$/;

/**
 * The path, file digest and arguments of a script step's approval, when `question` is exactly
 * what `teamFlowScriptApprovalQuestion` builds; any other text, however close, is not one.
 */
export function teamFlowScriptApproval(question: string): TeamFlowScriptApproval | undefined {
  const lines = question.split("\n");
  const path = lines[1]?.match(/^Executable: (.*)$/)?.[1];
  const pinned = lines[2]?.match(/^SHA-256: ([0-9a-f]{64})$/)?.[1];
  const after = pinned === undefined ? 2 : 3;
  const args = lines[after]?.match(/^Arguments \(\d+\): (.*)$/)?.[1];
  if (path === undefined || args === undefined) return undefined;
  const input = lines[after + 2]?.match(STANDARD_INPUT);
  try {
    const parsedPath: unknown = JSON.parse(path);
    const parsedArgs: unknown = JSON.parse(args);
    const reads: unknown = JSON.parse(input?.[1] ?? "[]");
    if (
      typeof parsedPath !== "string" ||
      !Array.isArray(parsedArgs) ||
      !parsedArgs.every((arg) => typeof arg === "string") ||
      !Array.isArray(reads) ||
      !reads.every((name) => typeof name === "string")
    ) {
      return undefined;
    }
    const script: TeamFlowScript = {
      path: parsedPath,
      ...(parsedArgs.length === 0 ? {} : { args: parsedArgs }),
      ...(input ? { approval: "run" as const } : {}),
    };
    if (teamFlowScriptApprovalQuestion(script, pinned, reads) !== question) return undefined;
    return {
      ...script,
      ...(pinned === undefined ? {} : { sha256: pinned }),
      ...(input ? { reads } : {}),
    };
  } catch {
    return undefined;
  }
}

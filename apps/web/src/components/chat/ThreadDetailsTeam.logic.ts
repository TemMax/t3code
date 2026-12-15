import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type RunId,
  type TeamFlow,
  type TeamFlowNode,
  type TeamFlowProgress,
  type TeamFlowStepProgress,
  type TeamFlowStepStatus,
} from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { copySorted } from "@t3tools/shared/Array";
import * as DateTime from "effect/DateTime";

import { AUTO_AGENT_TEAM_ID, SOLO_AGENT_TEAM_ID } from "../../agentTeams";

/** One delegated task: a fresh child, or a later message to a child that already worked. */
export interface TeamStepIteration {
  readonly task: OrchestrationV2Subagent;
  /** Null for a follow-up: the lead repeated nothing, it only wrote to the same child again. */
  readonly attempt: number | null;
}

export interface TeamStep {
  readonly id: string;
  readonly key: string | null;
  readonly iterations: ReadonlyArray<TeamStepIteration>;
  /** The iteration that tells where the step stands now. */
  readonly current: TeamStepIteration;
}

export interface TeamAssignment {
  readonly taskRunId: RunId;
  readonly teamId: string;
  readonly strategy: string | null;
  readonly leadActive: boolean;
  /** Steps the lead gave no wave come last, under `null`. */
  readonly waves: ReadonlyArray<{
    readonly wave: number | null;
    readonly steps: ReadonlyArray<TeamStep>;
  }>;
  readonly steps: ReadonlyArray<TeamStep>;
}

// A team flow run has its own view, built from its progress instead of delegated tasks.
const namedTeamId = (run: OrchestrationV2Run) =>
  run.agentTeamId === AUTO_AGENT_TEAM_ID ||
  run.agentTeamId === SOLO_AGENT_TEAM_ID ||
  run.teamFlow !== undefined
    ? undefined
    : run.agentTeamId;

export const isTeamStepActive = (step: TeamStep) =>
  isOrchestrationV2WorkActive(step.current.task.status);

const startedAt = (task: OrchestrationV2Subagent) =>
  DateTime.toEpochMillis(task.startedAt ?? task.updatedAt);

function groupSteps(
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  followUpIds: ReadonlySet<string>,
): TeamAssignment["waves"] {
  const groups: Array<{
    id: string;
    wave: number | null;
    key: string | null;
    iterations: TeamStepIteration[];
  }> = [];
  const attemptsByKey = new Map<string, number>();
  for (const task of tasks) {
    const followUp = followUpIds.has(task.id);
    const step = task.teamStep;
    const recorded = step === undefined ? 1 : (attemptsByKey.get(step.key) ?? 0) + 1;
    if (step !== undefined) attemptsByKey.set(step.key, recorded);
    const iteration = { task, attempt: followUp ? null : (step?.attempt ?? recorded) };
    const group = groups.find((candidate) =>
      step === undefined
        ? followUp &&
          candidate.iterations.some((earlier) => earlier.task.childThreadId === task.childThreadId)
        : candidate.key === step.key && candidate.wave === step.wave,
    );
    if (group) group.iterations.push(iteration);
    else {
      groups.push({
        id: task.id,
        wave: step?.wave ?? null,
        key: step?.key ?? null,
        iterations: [iteration],
      });
    }
  }
  const waves = new Map<number | null, TeamStep[]>();
  for (const group of groups) {
    const current =
      group.iterations.findLast(({ task }) => isOrchestrationV2WorkActive(task.status)) ??
      group.iterations.at(-1)!;
    const steps = waves.get(group.wave) ?? [];
    steps.push({ id: group.id, key: group.key, iterations: group.iterations, current });
    waves.set(group.wave, steps);
  }
  return copySorted(
    [...waves].map(([wave, steps]) => ({ wave, steps })),
    (left, right) => (left.wave ?? Infinity) - (right.wave ?? Infinity),
  );
}

/**
 * The agent team's work for the thread's latest task, plus any earlier task whose agents still run.
 * A task spans the run that took it and that run's automatic follow-ups, so each is listed once.
 */
export function deriveTeamActivity(
  projection: Pick<ThreadStructure, "runs" | "subagents">,
): ReadonlyArray<TeamAssignment> {
  const runs = copySorted(
    projection.runs.filter((run) => run.startedAt !== null && run.status !== "rolled_back"),
    (left, right) => right.ordinal - left.ordinal,
  );
  const runsByTask = new Map<RunId, OrchestrationV2Run[]>();
  for (const run of runs) {
    if (namedTeamId(run) === undefined) continue;
    const taskRunId = run.agentTeamTaskRunId ?? run.id;
    runsByTask.set(taskRunId, [...(runsByTask.get(taskRunId) ?? []), run]);
  }
  if (runsByTask.size === 0) return [];

  const subagents = copySorted(
    projection.subagents,
    (left, right) => startedAt(left) - startedAt(right) || left.id.localeCompare(right.id),
  );
  const knownChildren = new Set<string>();
  const followUpIds = new Set<string>();
  for (const { id, childThreadId } of subagents) {
    if (childThreadId === null) continue;
    if (knownChildren.has(childThreadId)) followUpIds.add(id);
    knownChildren.add(childThreadId);
  }

  return [...runsByTask].flatMap(([taskRunId, taskRuns]) => {
    const teamId = namedTeamId(taskRuns[0]!)!;
    const runIds = new Set<string>(taskRuns.map((run) => run.id));
    const tasks = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.agentTeamId === teamId &&
        task.runId !== null &&
        runIds.has(task.runId),
    );
    const strategy = taskRuns.find((run) => run.agentTeamStrategy)?.agentTeamStrategy ?? null;
    const shown = runIds.has(runs[0]!.id)
      ? tasks.length > 0 || strategy !== null
      : tasks.some((task) => isOrchestrationV2WorkActive(task.status));
    if (!shown) return [];
    const waves = groupSteps(tasks, followUpIds);
    return [
      {
        taskRunId,
        teamId,
        strategy,
        leadActive: taskRuns.some((run) =>
          ["preparing", "starting", "running", "waiting"].includes(run.status),
        ),
        waves,
        steps: waves.flatMap((wave) => wave.steps),
      },
    ];
  });
}

export type TeamFlowControlAction = "pause" | "resume" | "retry" | "stop";

/** One step of a team flow run, with every attempt it made. */
export interface TeamFlowStepRow {
  /** The step's place in the graph: subflow step ids, then its own. */
  readonly id: string;
  readonly nodeId: string;
  readonly subflowPath: ReadonlyArray<string>;
  /** Oldest first; the last is where the step stands now. */
  readonly attempts: ReadonlyArray<TeamFlowStepProgress>;
  readonly latest: TeamFlowStepProgress;
  /** The runtime retries a failed or exhausted step; `resume` runs every held one again. */
  readonly retryable: boolean;
}

export interface TeamFlowRunView {
  readonly runId: RunId;
  readonly progress: TeamFlowProgress;
  /** In the order the steps first ran. */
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
const HELD_STEPS = new Set<TeamFlowStepStatus>(["failed", "exhausted"]);
const FINISHED_STEPS = new Set<TeamFlowStepStatus>(["completed", "skipped"]);
const NOT_STARTED_RUNS = new Set<OrchestrationV2Run["status"]>(["preparing", "queued"]);

type FlowRunFields = Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "teamFlow">;

/** The thread's newest team flow run while no later turn has started; a queued one doesn't hide it. */
export function currentTeamFlowRun(runs: ReadonlyArray<FlowRunFields>): TeamFlowRunView | null {
  let flowRun: FlowRunFields | undefined;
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
  const byStep = new Map<string, TeamFlowStepProgress[]>();
  for (const step of progress.steps) {
    const id = [...(step.subflowPath ?? []), step.nodeId].join("/");
    byStep.set(id, [...(byStep.get(id) ?? []), step]);
  }
  const steps = [...byStep].map(([id, found]): TeamFlowStepRow => {
    const attempts = copySorted(found, (a, b) => a.attempt - b.attempt);
    const latest = attempts.at(-1)!;
    return {
      id,
      nodeId: latest.nodeId,
      subflowPath: latest.subflowPath ?? [],
      attempts,
      latest,
      retryable: !ended && HELD_STEPS.has(latest.status),
    };
  });
  return {
    runId,
    progress,
    steps,
    finished: steps.filter((step) => FINISHED_STEPS.has(step.latest.status)).length,
    ended,
    actions: ended ? [] : progress.status === "paused" ? ["resume", "stop"] : ["pause", "stop"],
  };
}

/** The graph step a row stands for, inside the subflows its path names. */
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

import type {
  TeamFlow,
  TeamFlowEdge,
  TeamFlowProgress,
  TeamFlowRunStatus,
  TeamFlowStepStatus,
} from "@t3tools/contracts";

import { edgeKey } from "./teamFlowEditor.logic";

/**
 * A local walk through a graph with no model calls: the person picks each router's branch, how
 * often each return and side call is taken, and answers approvals as the walk reaches them. It
 * follows the graph's rules: `next` fans out in parallel, a step waits for every predecessor that
 * ran, a router takes one branch, and bounded connections stop at their limit.
 */
export interface SimulationScenario {
  /** Router step id → branch label. Unset takes the first branch. */
  readonly branches: Readonly<Record<string, string>>;
  /** Return edge key → times it is taken. More than its limit exhausts the loop. */
  readonly returns: Readonly<Record<string, number>>;
  /** Consult or delegate edge key → times it is used, capped at its limit. */
  readonly calls: Readonly<Record<string, number>>;
}

export const EMPTY_SCENARIO: SimulationScenario = { branches: {}, returns: {}, calls: {} };

export type SimulationDecision = "approve" | "reject";

type StepState =
  | "pending"
  | "running"
  | "completed"
  | "skipped"
  | "waiting"
  | "failed"
  | "exhausted";

export interface SimulationStep {
  readonly status: StepState;
  readonly attempt: number;
  readonly branch?: string;
}

export type SimulationEventKind =
  | "start"
  | "run"
  | "finish"
  | "call"
  | "return"
  | "exhausted"
  | "approval"
  | "approved"
  | "rejected"
  | "completed"
  | "stuck"
  | "limit";

export interface SimulationEvent {
  /** Position in the run, stable for a scenario and its decisions. */
  readonly seq: number;
  readonly kind: SimulationEventKind;
  readonly nodeIds: ReadonlyArray<string>;
  /** For `call` and `return`: the connection taken, and how often it was by then. */
  readonly edge?: TeamFlowEdge;
  readonly used?: number;
  readonly branch?: string;
  readonly steps: Readonly<Record<string, SimulationStep>>;
  readonly edgeUses: Readonly<Record<string, number>>;
  readonly status: TeamFlowRunStatus;
}

const MAX_EVENTS = 240;

export function simulateTeamFlow(
  graph: TeamFlow,
  scenario: SimulationScenario,
  decisions: Readonly<Record<string, SimulationDecision>>,
): ReadonlyArray<SimulationEvent> {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const steps: Record<string, SimulationStep> = {};
  for (const node of graph.nodes) steps[node.id] = { status: "pending", attempt: 0 };
  const edgeUses: Record<string, number> = {};
  const events: SimulationEvent[] = [];
  let status: TeamFlowRunStatus = "running";
  const emit = (
    kind: SimulationEventKind,
    nodeIds: ReadonlyArray<string>,
    extra: Partial<Pick<SimulationEvent, "edge" | "used" | "branch">> = {},
  ) => {
    events.push({
      seq: events.length,
      kind,
      nodeIds,
      ...extra,
      steps: structuredClone(steps),
      edgeUses: { ...edgeUses },
      status,
    });
  };
  const set = (id: string, patch: Partial<SimulationStep>) => {
    steps[id] = { ...steps[id]!, ...patch };
  };

  const incoming = new Map<string, TeamFlowEdge[]>();
  const outgoing = new Map<string, TeamFlowEdge[]>();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    if (edge.kind === "next") incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  }
  const sideTargets = new Set(
    graph.edges
      .filter((edge) => edge.kind === "consult" || edge.kind === "delegate")
      .map((edge) => edge.to),
  );
  const fired = (edge: TeamFlowEdge) => {
    const from = steps[edge.from]!;
    if (from.status !== "completed") return false;
    return nodes.get(edge.from)?.kind !== "router" || from.branch === edge.when;
  };
  const settled = (id: string) => {
    const state = steps[id]!.status;
    return state === "completed" || state === "skipped";
  };

  const entry = nodes.get(graph.entry);
  if (entry === undefined) {
    status = "failed";
    emit("stuck", []);
    return events;
  }
  set(entry.id, { status: "completed", attempt: 1 });
  emit("start", [entry.id]);

  const descendants = (from: string): ReadonlySet<string> => {
    const found = new Set<string>([from]);
    const stack = [from];
    while (stack.length > 0) {
      const id = stack.pop()!;
      for (const edge of outgoing.get(id) ?? [])
        if (edge.kind === "next" && !found.has(edge.to)) {
          found.add(edge.to);
          stack.push(edge.to);
        }
    }
    return found;
  };

  while (events.length < MAX_EVENTS) {
    // Steps every predecessor of which has settled: those reached run, the others are skipped.
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of graph.nodes) {
        if (steps[node.id]!.status !== "pending" || node.id === entry.id) continue;
        if (sideTargets.has(node.id)) continue;
        const into = incoming.get(node.id) ?? [];
        if (into.length === 0 || !into.every((edge) => settled(edge.from))) continue;
        if (!into.some(fired)) {
          set(node.id, { status: "skipped" });
          changed = true;
        }
      }
    }
    const wave = graph.nodes.filter((node) => {
      if (steps[node.id]!.status !== "pending" || node.id === entry.id) return false;
      if (sideTargets.has(node.id)) return false;
      const into = incoming.get(node.id) ?? [];
      return into.length > 0 && into.every((edge) => settled(edge.from)) && into.some(fired);
    });
    if (wave.length === 0) break;
    for (const node of wave)
      set(node.id, { status: "running", attempt: steps[node.id]!.attempt + 1 });
    emit(
      "run",
      wave.map((node) => node.id),
    );

    for (const node of wave) {
      for (const edge of outgoing.get(node.id) ?? []) {
        if (edge.kind !== "consult" && edge.kind !== "delegate") continue;
        const key = edgeKey(edge);
        const wanted = scenario.calls[key] ?? 0;
        const limit = edge.limit ?? 1;
        while ((edgeUses[key] ?? 0) < Math.min(wanted, limit)) {
          edgeUses[key] = (edgeUses[key] ?? 0) + 1;
          set(edge.to, { status: "completed", attempt: steps[edge.to]!.attempt + 1 });
          emit("call", [node.id, edge.to], { edge, used: edgeUses[key] });
        }
        if (wanted > limit && (edgeUses[key] ?? 0) >= limit)
          emit("limit", [node.id], { edge, used: limit });
      }
    }

    for (const node of wave) {
      if (node.kind === "approval") {
        const decision = decisions[node.id];
        if (decision === undefined) {
          set(node.id, { status: "waiting" });
          status = "waiting-approval";
          emit("approval", [node.id]);
          return events;
        }
        if (decision === "reject") {
          set(node.id, { status: "failed" });
          status = "cancelled";
          emit("rejected", [node.id]);
          return events;
        }
        set(node.id, { status: "completed" });
        emit("approved", [node.id]);
        continue;
      }
      if (node.kind === "router") {
        const branches = (outgoing.get(node.id) ?? []).filter((edge) => edge.kind === "next");
        const chosen = scenario.branches[node.id] ?? branches[0]?.when;
        set(node.id, { status: "completed", ...(chosen === undefined ? {} : { branch: chosen }) });
        continue;
      }
      set(node.id, { status: "completed" });
    }
    const finished = wave.filter((node) => node.kind !== "approval");
    if (finished.length > 0) {
      const router = finished.find((node) => node.kind === "router");
      const branch = router === undefined ? undefined : steps[router.id]?.branch;
      emit(
        "finish",
        finished.map((node) => node.id),
        branch === undefined ? {} : { branch },
      );
    }

    if (wave.some((node) => node.kind === "output")) {
      status = "completed";
      emit(
        "completed",
        wave.filter((node) => node.kind === "output").map((node) => node.id),
      );
      return events;
    }

    let returned = false;
    for (const node of wave) {
      for (const edge of outgoing.get(node.id) ?? []) {
        if (edge.kind !== "return" || returned) continue;
        const key = edgeKey(edge);
        const wanted = scenario.returns[key] ?? 0;
        const used = edgeUses[key] ?? 0;
        if (used >= wanted) continue;
        const limit = edge.limit ?? 1;
        if (used >= limit) {
          set(node.id, { status: "exhausted" });
          status = "failed";
          emit("exhausted", [node.id], { edge, used });
          return events;
        }
        edgeUses[key] = used + 1;
        // Everything downstream of the step worked on is stale; it runs again on the new attempt.
        for (const id of descendants(edge.to))
          if (steps[id]!.status !== "pending") set(id, { status: "pending" });
        set(edge.to, { status: "pending" });
        emit("return", [node.id, edge.to], { edge, used: used + 1 });
        returned = true;
      }
    }
  }
  status = "failed";
  emit("stuck", []);
  return events;
}

const STATUS: Readonly<Record<StepState, TeamFlowStepStatus>> = {
  pending: "pending",
  running: "running",
  completed: "completed",
  skipped: "skipped",
  waiting: "waiting-approval",
  failed: "failed",
  exhausted: "exhausted",
};

/** One moment of a walk in the shape a real run reports, so the canvas draws both alike. */
export function simulationProgress(
  event: SimulationEvent,
  graph: TeamFlow,
  at: { readonly flowId: string; readonly version: number; readonly startedAt: string },
): TeamFlowProgress {
  return {
    flowId: at.flowId,
    version: at.version,
    status: event.status,
    startedAt: at.startedAt,
    updatedAt: at.startedAt,
    steps: graph.nodes.flatMap((node) => {
      const step = event.steps[node.id];
      if (step === undefined) return [];
      return [
        {
          key: `${node.id}#${Math.max(1, step.attempt)}`,
          nodeId: node.id,
          attempt: Math.max(1, step.attempt),
          status: STATUS[step.status],
          ...(step.branch === undefined ? {} : { branch: step.branch }),
        },
      ];
    }),
    edges: graph.edges.flatMap((edge) => {
      const used = event.edgeUses[edgeKey(edge)];
      return used === undefined ? [] : [{ from: edge.from, to: edge.to, kind: edge.kind, used }];
    }),
  };
}

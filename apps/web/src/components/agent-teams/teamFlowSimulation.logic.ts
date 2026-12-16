import {
  RunId,
  ThreadId,
  type OrchestrationV2TeamFlowInput,
  type OrchestrationV2TeamFlowStep,
  type TeamFlow,
  type TeamFlowEdge,
  type TeamFlowProgress,
} from "@t3tools/contracts";
import {
  applyTeamFlowInput,
  teamFlowAccepted,
  teamFlowProgress,
  teamFlowScope,
  teamFlowStepExecution,
  teamFlowStepsExecuting,
  teamFlowStepsRunning,
  teamFlowStepsToLaunch,
} from "@t3tools/shared/teamFlowRuntime";

import { edgeKey } from "./teamFlowEditor.logic";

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
  readonly decisionKey?: string;
  readonly progress: TeamFlowProgress;
}

function localId(scope: string | undefined, id: string) {
  return scope === undefined ? id : `${scope}/${id}`;
}

function localEdge(scope: string | undefined, edge: TeamFlowEdge) {
  return { ...edge, from: localId(scope, edge.from), to: localId(scope, edge.to) };
}

// Pick a scenario once per subflow definition. Each invocation still gets independent decisions.
export function simulationChoices(graph: TeamFlow) {
  const nodes = [...graph.nodes];
  const edges = [...graph.edges];
  for (const subflow of graph.subflows ?? []) {
    for (const node of subflow.nodes)
      nodes.push({
        ...node,
        id: localId(subflow.id, node.id),
        name: `${subflow.name} › ${node.name}`,
      });
    for (const edge of subflow.edges) edges.push(localEdge(subflow.id, edge));
  }
  return { nodes, edges };
}

function edgeUses(
  edge: TeamFlowEdge,
  step: OrchestrationV2TeamFlowStep,
  progress: Pick<TeamFlowProgress, "edges">,
) {
  const path = step.scope.map((part) => part.split("#")[0]).join("/");
  return (
    progress.edges.find(
      (use) =>
        use.from === edge.from &&
        use.to === edge.to &&
        use.kind === edge.kind &&
        (use.subflowPath ?? []).join("/") === path,
    )?.used ?? 0
  );
}

/**
 * Replace just the provider turns with choices. All scheduling, joins and limits stay in the
 * runtime. Nothing runs: a script step waits for its decision like an approval and then returns
 * an empty result, and a text-only step starts no model.
 */
export function simulateTeamFlow(
  graph: TeamFlow,
  scenario: SimulationScenario,
  decisions: Readonly<Record<string, SimulationDecision>>,
  now: string,
): ReadonlyArray<SimulationEvent> {
  const events: SimulationEvent[] = [];
  let state = teamFlowAccepted({ flowId: "simulation", version: 1, now });
  const apply = (input: OrchestrationV2TeamFlowInput) => {
    const next = applyTeamFlowInput(state, input, now);
    if (!next.ok) return false;
    state = next.state;
    return true;
  };
  const emit = (
    kind: SimulationEventKind,
    nodeIds: ReadonlyArray<string>,
    detail: Pick<SimulationEvent, "edge" | "used" | "branch" | "decisionKey"> = {},
  ) => {
    events.push({
      seq: events.length,
      kind,
      nodeIds,
      ...detail,
      progress: teamFlowProgress(state, "simulation"),
    });
  };
  const idOf = (step: OrchestrationV2TeamFlowStep) =>
    localId(teamFlowScope(graph, step.scope)?.id, step.nodeId);
  const uses = (edge: TeamFlowEdge, step: OrchestrationV2TeamFlowStep) =>
    edgeUses(edge, step, state);
  const taken = (edge: TeamFlowEdge, step: OrchestrationV2TeamFlowStep) => {
    const scoped = localEdge(teamFlowScope(graph, step.scope)?.id, edge);
    const used = uses(edge, step);
    const current = state.steps.find((item) => item.key === step.key);
    if (current?.status === "exhausted") emit("exhausted", [scoped.from]);
    else if (current?.callsRefused && edge.kind !== "return")
      emit("limit", [scoped.from], { edge: scoped, used });
    else
      emit(edge.kind === "return" ? "return" : "call", [scoped.from, scoped.to], {
        edge: scoped,
        used,
      });
  };

  apply({ type: "begin", graph, request: "", agentThreads: [] });
  emit("start", [graph.entry]);
  while (state.status === "running") {
    const pending = teamFlowStepsToLaunch(state);
    if (pending.length > 0) {
      for (const step of pending) {
        const threadless = teamFlowStepExecution(graph, step) !== "thread";
        apply({
          type: "launched",
          key: step.key,
          ...(threadless ? {} : { threadId: ThreadId.make("simulation:" + step.key) }),
          turnId: RunId.make("simulation:" + step.key + ":" + events.length),
        });
      }
      const starting = pending.filter((step) => step.resume === undefined);
      if (starting.length > 0) emit("run", starting.map(idOf));
    }
    const running = [...teamFlowStepsRunning(state), ...teamFlowStepsExecuting(state)];
    if (running.length > 0) {
      for (const step of running) {
        const scope = teamFlowScope(graph, step.scope);
        const edges = scope?.edges.filter((edge) => edge.from === step.nodeId) ?? [];
        const id = idOf(step);
        const route =
          step.kind === "router"
            ? (scenario.branches[id] ?? edges.find((edge) => edge.kind === "next")?.when)
            : undefined;
        const chosen = edges.find((edge) => {
          if (edge.kind === "next" || step.callerKey !== undefined) return false;
          const key = edgeKey(localEdge(scope?.id, edge));
          const wanted =
            edge.kind === "return"
              ? scenario.returns[key]
              : step.callsRefused
                ? 0
                : scenario.calls[key];
          return (wanted ?? 0) > uses(edge, step);
        });
        // A parallel return can invalidate a turn before its reply arrives.
        if (
          !apply({
            type: "finished",
            key: step.key,
            turnId: step.turnId!,
            outcome: {
              ok: true,
              result: "",
              ...(route === undefined ? {} : { route }),
              ...(chosen === undefined
                ? {}
                : chosen.kind === "return"
                  ? { returnTo: chosen.to }
                  : { call: { to: chosen.to, question: "" } }),
            },
          })
        )
          continue;
        if (chosen) taken(chosen, step);
        else if (step.kind !== "output" || step.scope.length > 0)
          emit("finish", [id], route === undefined ? {} : { branch: route });
        if (state.status !== "running") break;
      }
      continue;
    }
    const gate = state.steps.find((step) => step.current && step.status === "waiting-approval");
    if (gate === undefined) break;
    const ids = [idOf(gate)];
    emit("approval", ids, { decisionKey: gate.key });
    const decision = decisions[gate.key];
    if (decision === undefined) return events;
    const edge = teamFlowScope(graph, gate.scope)?.edges.find(
      (candidate) => candidate.kind === "return" && candidate.from === gate.nodeId,
    );
    if (!apply({ type: "decision", key: gate.key, approve: decision === "approve" })) break;
    if (decision === "reject" && edge !== undefined) taken(edge, gate);
    else emit(decision === "approve" ? "approved" : "rejected", ids);
  }
  if (state.status === "completed")
    emit(
      "completed",
      state.steps
        .filter(
          (step) =>
            step.current &&
            step.scope.length === 0 &&
            step.kind === "output" &&
            step.status === "completed",
        )
        .map(idOf),
    );
  else if (events.at(-1)?.kind !== "exhausted" && state.status !== "cancelled") emit("stuck", []);
  return events;
}

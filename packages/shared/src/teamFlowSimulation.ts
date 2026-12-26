import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2TeamFlowInput,
  OrchestrationV2TeamFlowStep,
} from "@t3tools/contracts/orchestrationV2";
import {
  validateTeamFlow,
  type TeamFlow,
  type TeamFlowEdge,
  type TeamFlowIssue,
  type TeamFlowNode,
  type TeamFlowProgress,
} from "@t3tools/contracts/teamFlow";
import { opensWithSlashCommand } from "./composerTrigger.ts";
import {
  applyTeamFlowInput,
  teamFlowAccepted,
  teamFlowNodeOf,
  teamFlowProgress,
  teamFlowScope,
  teamFlowSourceStep,
  teamFlowStepExecution,
  teamFlowStepsExecuting,
  teamFlowStepsRunning,
  teamFlowStepsToLaunch,
} from "./teamFlowRuntime.ts";

/** Names a connection in a scenario and on the canvas. */
export const teamFlowEdgeKey = (edge: TeamFlowEdge) => `${edge.kind}:${edge.from}>${edge.to}`;
const edgeKey = teamFlowEdgeKey;

export interface SimulationScenario {
  /** The message the run starts from, for the conditions that read it. */
  readonly request: string;
  /** Step id → field name → the value it submits. Unset takes the first of its choices. */
  readonly fields: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Router step id → branch label. Unset takes the first branch. */
  readonly branches: Readonly<Record<string, string>>;
  /** Return edge key → times it is taken. More than its limit exhausts the loop. */
  readonly returns: Readonly<Record<string, number>>;
  /** Consult or delegate edge key → times it is used, capped at its limit. */
  readonly calls: Readonly<Record<string, number>>;
}

export const EMPTY_SCENARIO: SimulationScenario = {
  request: "",
  fields: {},
  branches: {},
  returns: {},
  calls: {},
};

/** Stands for any text no connection looks for, in a field without a list of values. */
export const OTHER_FIELD_VALUE = "…";

export type SimulationDecision = "approve" | "reject";

export type SimulationEventKind =
  | "start"
  | "ignored"
  | "invalid"
  | "run"
  | "finish"
  | "route"
  | "call"
  | "return"
  | "exhausted"
  | "approval"
  | "approved"
  | "rejected"
  | "completed"
  | "stuck"
  | "refused"
  | "limit";

export interface SimulationEvent {
  /** Position in the run, stable for a scenario and its decisions. */
  readonly seq: number;
  readonly kind: SimulationEventKind;
  readonly nodeIds: ReadonlyArray<string>;
  /**
   * For each of `nodeIds`, the subflow steps it runs under, outermost first. Two runs of one
   * subflow share its step ids and differ only here.
   */
  readonly paths?: ReadonlyArray<ReadonlyArray<string>>;
  /**
   * For `run`, for each of `nodeIds`: whether the step opens a session, goes on in one an earlier
   * step used, or has none (a step without tools, a script).
   */
  readonly sessions?: ReadonlyArray<"new" | "earlier" | "none">;
  /** For `refused`: why a real run would stop at this step. */
  readonly reason?: string;
  /** For `call` and `return`: the connection taken, and how often it was by then. */
  readonly edge?: TeamFlowEdge;
  readonly used?: number;
  readonly branch?: string;
  readonly decisionKey?: string;
  /** For `invalid`: the first problem that keeps the team from running. */
  readonly issue?: TeamFlowIssue;
  readonly progress: TeamFlowProgress;
}

function localId(scope: string | undefined, id: string) {
  return scope === undefined ? id : `${scope}/${id}`;
}

function localEdge(scope: string | undefined, edge: TeamFlowEdge) {
  const match =
    edge.match !== undefined && "field" in edge.match && edge.match.step !== undefined
      ? { match: { ...edge.match, step: localId(scope, edge.match.step) } }
      : {};
  return { ...edge, ...match, from: localId(scope, edge.from), to: localId(scope, edge.to) };
}

const sameValue = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The field of its own step that sends this step's work back, if one does. */
export function returningField(edge: TeamFlowEdge) {
  const match = edge.match;
  return edge.kind === "return" &&
    match !== undefined &&
    "field" in match &&
    (match.step ?? edge.from) === edge.from
    ? match
    : undefined;
}

/**
 * The values each step can submit. A value that sends its own work back is left out: how often
 * that happens is a choice of its own, or the loop would never end another way than its limit.
 */
export function simulationFields(
  nodes: ReadonlyArray<TeamFlowNode>,
  edges: ReadonlyArray<TeamFlowEdge>,
) {
  return nodes.flatMap((node) =>
    (node.fields ?? []).map(({ name, values }) => {
      const sendsBack = edges.flatMap((edge) => {
        const match = edge.from === node.id ? returningField(edge) : undefined;
        return match?.field === name ? [match.equals] : [];
      });
      const looked = edges.flatMap(({ from, match }) =>
        match !== undefined &&
        "field" in match &&
        match.field === name &&
        (match.step ?? from) === node.id
          ? [match.equals]
          : [],
      );
      const all = values ?? [...looked, OTHER_FIELD_VALUE];
      const left = all.filter(
        (value, index) =>
          !sendsBack.some((other) => sameValue(other, value)) &&
          all.findIndex((other) => sameValue(other, value)) === index,
      );
      return { node, name, values: left.length === 0 ? all : left };
    }),
  );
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
    detail: Pick<
      SimulationEvent,
      "edge" | "used" | "branch" | "decisionKey" | "issue" | "reason" | "sessions"
    > = {},
    steps: ReadonlyArray<OrchestrationV2TeamFlowStep> = [],
  ) => {
    const paths = steps.map((step) => step.scope.map((part) => part.split("#")[0]!));
    events.push({
      seq: events.length,
      kind,
      nodeIds,
      ...(paths.some((path) => path.length > 0) ? { paths } : {}),
      ...detail,
      progress: teamFlowProgress(state, "simulation"),
    });
  };
  const idOf = (step: OrchestrationV2TeamFlowStep) =>
    localId(teamFlowScope(graph, step.scope)?.id, step.nodeId);
  const choices = simulationChoices(graph);
  const fieldChoices = simulationFields(choices.nodes, choices.edges);
  // A router without an agent finishes as soon as it is reached, so no turn announces it.
  const announced = new Set<string>();
  const routed = () => {
    for (const step of state.steps) {
      if (step.kind !== "router" || step.turnId !== undefined || step.branch === undefined)
        continue;
      if (announced.has(step.key)) continue;
      announced.add(step.key);
      emit("route", [idOf(step)], { branch: step.branch }, [step]);
    }
  };
  const uses = (edge: TeamFlowEdge, step: OrchestrationV2TeamFlowStep) =>
    edgeUses(edge, step, state);
  const taken = (edge: TeamFlowEdge, step: OrchestrationV2TeamFlowStep) => {
    const scoped = localEdge(teamFlowScope(graph, step.scope)?.id, edge);
    const used = uses(edge, step);
    const current = state.steps.find((item) => item.key === step.key);
    if (current?.status === "exhausted") emit("exhausted", [scoped.from], {}, [step]);
    else if (current?.callsRefused && edge.kind !== "return")
      emit("limit", [scoped.from], { edge: scoped, used }, [step]);
    else
      emit(
        edge.kind === "return" ? "return" : "call",
        [scoped.from, scoped.to],
        { edge: scoped, used },
        [step, step],
      );
  };

  // The sessions of a real run: which thread each step goes on in, and the last turn sent to it.
  const lastTurn = new Map<string, string>();
  const sessionFor = (
    step: OrchestrationV2TeamFlowStep,
  ):
    | { readonly ok: true; readonly threadId: ThreadId | undefined }
    | { readonly ok: false; readonly reason: string } => {
    if (teamFlowStepExecution(graph, step) !== "thread") {
      const found = teamFlowSourceStep(state, step);
      return found.ok ? { ok: true, threadId: undefined } : found;
    }
    const node = teamFlowNodeOf(graph, step);
    const fresh = ThreadId.make("simulation:" + step.key);
    if (step.threadId !== undefined) return { ok: true, threadId: step.threadId };
    const agentThread = state.agentThreads.find(
      (entry) => entry.agentId === node?.agentId,
    )?.threadId;
    if (step.callerKey !== undefined || node?.context === "continue")
      return { ok: true, threadId: agentThread ?? fresh };
    if (node?.context === "compact" || node?.context === "from-step") {
      const found = teamFlowSourceStep(state, step);
      if (!found.ok) return found;
      if (node.context === "compact") return { ok: true, threadId: fresh };
      const source = found.source;
      const threadId = source?.threadId;
      if (source === undefined || threadId === undefined)
        return { ok: false, reason: `Step "${node.name}" has no session to go on in.` };
      const own = state.steps.some(
        (attempt) =>
          (attempt.key === source.key ||
            (attempt.nodeId === step.nodeId &&
              attempt.callerKey === undefined &&
              attempt.threadId === threadId &&
              attempt.scope.join("/") === step.scope.join("/"))) &&
          attempt.turnId === lastTurn.get(threadId),
      );
      const sourceName = teamFlowNodeOf(graph, source)?.name ?? source.nodeId;
      return own
        ? { ok: true, threadId }
        : {
            ok: false,
            reason: `Step "${node.name}" goes on in the session of "${sourceName}", which has done other work since, so it is not the session this step goes on from. Change the step's context, then send the message again.`,
          };
    }
    if (step.feedback !== undefined && node?.context !== "fresh") {
      const earlier = state.steps.findLast(
        (candidate) =>
          candidate.nodeId === step.nodeId &&
          candidate.callerKey === undefined &&
          candidate.key !== step.key &&
          candidate.threadId !== undefined &&
          candidate.scope.join("/") === step.scope.join("/"),
      )?.threadId;
      return { ok: true, threadId: earlier ?? fresh };
    }
    return {
      ok: true,
      threadId: (node?.context === "conversation" ? agentThread : undefined) ?? fresh,
    };
  };

  if (opensWithSlashCommand(scenario.request)) {
    emit("ignored", []);
    return events;
  }
  apply({ type: "begin", graph, request: scenario.request, agentThreads: [] });
  emit("start", [graph.entry]);
  routed();
  while (state.status === "running") {
    const pending = teamFlowStepsToLaunch(state);
    if (pending.length > 0) {
      let refusal:
        | { readonly step: OrchestrationV2TeamFlowStep; readonly reason: string }
        | undefined;
      const sessions = new Map<string, "new" | "earlier" | "none">();
      // A real run starts the batch from one snapshot: no step sees a session its sibling opens.
      const planned = pending.map((step) => ({ step, session: sessionFor(step) }));
      for (const { step, session } of planned) {
        if (!session.ok) {
          refusal = { step, reason: session.reason };
          break;
        }
        const turnId = RunId.make("simulation:" + step.key + ":" + events.length);
        if (session.threadId !== undefined) lastTurn.set(session.threadId, turnId);
        sessions.set(
          step.key,
          session.threadId === undefined
            ? "none"
            : session.threadId === "simulation:" + step.key
              ? "new"
              : "earlier",
        );
        apply({
          type: "launched",
          key: step.key,
          ...(session.threadId === undefined ? {} : { threadId: session.threadId }),
          turnId,
        });
      }
      const starting = pending.filter(
        (step) => step.resume === undefined && step.key !== refusal?.step.key,
      );
      if (refusal === undefined) {
        if (starting.length > 0)
          emit(
            "run",
            starting.map(idOf),
            { sessions: starting.map((step) => sessions.get(step.key) ?? "none") },
            starting,
          );
      } else {
        emit("refused", [idOf(refusal.step)], { reason: refusal.reason }, [refusal.step]);
        return events;
      }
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
          if (edge.match !== undefined && returningField(edge) === undefined) return false;
          const key = edgeKey(localEdge(scope?.id, edge));
          const wanted =
            edge.kind === "return"
              ? scenario.returns[key]
              : step.callsRefused
                ? 0
                : scenario.calls[key];
          return (wanted ?? 0) > uses(edge, step);
        });
        const submitted = chosen === undefined ? undefined : returningField(chosen);
        const fields = {
          ...Object.fromEntries(
            fieldChoices
              .filter((field) => field.node.id === id)
              .map(({ name, values }) => [name, scenario.fields[id]?.[name] ?? values[0]!]),
          ),
          ...(submitted === undefined ? {} : { [submitted.field]: submitted.equals }),
        };
        const before = edges.map((edge) => uses(edge, step));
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
              ...(Object.keys(fields).length === 0 ? {} : { fields }),
              ...(chosen === undefined || chosen.match !== undefined
                ? {}
                : chosen.kind === "return"
                  ? { returnTo: chosen.to }
                  : { call: { to: chosen.to, question: "" } }),
            },
          })
        )
          continue;
        // The run decides which connection is taken: the first return whose condition holds, not
        // necessarily the one the scenario asked for.
        const after = state.steps.find((item) => item.key === step.key);
        const stopped = after?.status === "exhausted" || after?.callsRefused === true;
        const sent =
          edges.find((edge, index) => edge.kind !== "next" && uses(edge, step) > before[index]!) ??
          (stopped
            ? (chosen ?? edges.find((edge) => edge.kind === "return" && edge.match !== undefined))
            : undefined);
        if (sent) taken(sent, step);
        else if (step.kind !== "output" || step.scope.length > 0)
          emit("finish", [id], route === undefined ? {} : { branch: route }, [step]);
        routed();
        if (state.status !== "running") break;
      }
      continue;
    }
    const gate = state.steps.find((step) => step.current && step.status === "waiting-approval");
    if (gate === undefined) break;
    const ids = [idOf(gate)];
    emit("approval", ids, { decisionKey: gate.key }, [gate]);
    const decision = decisions[gate.key];
    if (decision === undefined) return events;
    const edge = teamFlowScope(graph, gate.scope)?.edges.find(
      (candidate) => candidate.kind === "return" && candidate.from === gate.nodeId,
    );
    if (!apply({ type: "decision", key: gate.key, approve: decision === "approve" })) break;
    if (decision === "reject" && edge !== undefined) taken(edge, gate);
    else emit(decision === "approve" ? "approved" : "rejected", ids, {}, [gate]);
    routed();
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
  else if (
    events.at(-1)?.kind !== "exhausted" &&
    events.at(-1)?.kind !== "refused" &&
    state.status !== "cancelled"
  ) {
    const issue = validateTeamFlow(graph)[0];
    if (issue === undefined) emit("stuck", []);
    else emit("invalid", [], { issue });
  }
  return events;
}

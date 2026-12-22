import {
  isTextOnlyTeamFlowAgent,
  TeamFlow,
  type TeamFlowAgent,
  type TeamFlowContext,
  type TeamFlowEdge,
  type TeamFlowEdgeKind,
  type TeamFlowField,
  type TeamFlowIssue,
  type TeamFlowNode,
  type TeamFlowNodeKind,
  type TeamFlowPosition,
  type TeamFlowSubflow,
  teamFlowReliableInputs,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { teamFlowEdgeKey } from "@t3tools/shared/teamFlowSimulation";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The graph the canvas shows: the team's own steps, or one subflow's. */
export interface TeamFlowScope {
  readonly entry: string;
  readonly nodes: ReadonlyArray<TeamFlowNode>;
  readonly edges: ReadonlyArray<TeamFlowEdge>;
}

export function scopeOf(graph: TeamFlow, subflowId: string | null): TeamFlowScope | undefined {
  if (subflowId === null) return graph;
  return graph.subflows?.find((subflow) => subflow.id === subflowId);
}

function withScope(
  graph: TeamFlow,
  subflowId: string | null,
  update: (scope: TeamFlowScope) => TeamFlowScope,
): TeamFlow {
  if (subflowId === null) {
    const next = update(graph);
    return { ...graph, entry: next.entry, nodes: next.nodes, edges: next.edges };
  }
  return {
    ...graph,
    subflows: (graph.subflows ?? []).map((subflow) =>
      subflow.id === subflowId ? { ...subflow, ...update(subflow) } : subflow,
    ),
  };
}

const allScopes = (graph: TeamFlow): ReadonlyArray<TeamFlowScope> => [
  graph,
  ...(graph.subflows ?? []),
];

/** Every key used anywhere in the graph, so a new one never collides with a step, agent or subflow. */
function usedKeys(graph: TeamFlow): ReadonlySet<string> {
  return new Set([
    ...graph.agents.map((agent) => agent.id),
    ...(graph.subflows ?? []).map((subflow) => subflow.id),
    ...allScopes(graph).flatMap((scope) => scope.nodes.map((node) => node.id)),
  ]);
}

/** A key from `base` that the graph doesn't use yet: `review`, `review2`, `review3`… */
function freshKey(graph: TeamFlow, base: string): string {
  const cleaned = base
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_-]+/g, "")
    .replace(/^[^A-Za-z]+/, "")
    .slice(0, 32);
  const stem = cleaned === "" ? "step" : cleaned;
  const taken = usedKeys(graph);
  if (!taken.has(stem) && !RESERVED_KEYS.has(stem)) return stem;
  for (let index = 2; ; index++) {
    const candidate = `${stem}${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const RESERVED_KEYS = new Set(["constructor", "prototype", "toString", "valueOf"]);

export interface AgentUse {
  readonly subflowId: string | null;
  readonly nodeId: string;
  readonly name: string;
}

/** The steps that run an agent, across the graph and its subflows. */
export function agentUses(graph: TeamFlow, agentId: string): ReadonlyArray<AgentUse> {
  const uses: AgentUse[] = [];
  for (const node of graph.nodes)
    if (node.agentId === agentId) uses.push({ subflowId: null, nodeId: node.id, name: node.name });
  for (const subflow of graph.subflows ?? [])
    for (const node of subflow.nodes)
      if (node.agentId === agentId)
        uses.push({ subflowId: subflow.id, nodeId: node.id, name: node.name });
  return uses;
}

const NODE_WIDTH = 216;
const NODE_HEIGHT = 64;
const START_WIDTH = 148;
const START_HEIGHT = 40;
const LAYER_GAP = 132;
const COLUMN_GAP = 252;

export const nodeSize = (node: Pick<TeamFlowNode, "kind">) =>
  node.kind === "start"
    ? { width: START_WIDTH, height: START_HEIGHT }
    : { width: NODE_WIDTH, height: NODE_HEIGHT };

const sideKinds: ReadonlySet<TeamFlowEdgeKind> = new Set(["consult", "delegate"]);

/**
 * Centers for steps without a saved position: layers by the longest `next` path from the entry,
 * side agents beside the step that calls them. A saved position always wins.
 */
export function layoutScope(scope: TeamFlowScope): ReadonlyMap<string, TeamFlowPosition> {
  const ids = scope.nodes.map((node) => node.id);
  const known = new Set(ids);
  const next = new Map<string, string[]>();
  for (const edge of scope.edges)
    if (edge.kind === "next" && known.has(edge.from) && known.has(edge.to))
      next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
  const sideOf = new Map<string, string>();
  for (const edge of scope.edges)
    if (sideKinds.has(edge.kind) && known.has(edge.from) && known.has(edge.to))
      if (!sideOf.has(edge.to)) sideOf.set(edge.to, edge.from);

  const layer = new Map<string, number>();
  // Longest path, bounded so a cycle the validator reports can't spin.
  const queue: Array<[string, number]> = known.has(scope.entry) ? [[scope.entry, 0]] : [];
  let guard = 0;
  while (queue.length > 0 && guard++ < 4_000) {
    const [id, depth] = queue.shift()!;
    if ((layer.get(id) ?? -1) >= depth) continue;
    layer.set(id, depth);
    for (const to of next.get(id) ?? []) queue.push([to, depth + 1]);
  }
  const deepest = Math.max(0, ...layer.values());
  for (const id of ids) if (!layer.has(id) && !sideOf.has(id)) layer.set(id, deepest + 1);

  const rows = new Map<number, string[]>();
  for (const id of ids) {
    if (sideOf.has(id) && !layer.has(id)) continue;
    const depth = layer.get(id)!;
    rows.set(depth, [...(rows.get(depth) ?? []), id]);
  }
  const positions = new Map<string, TeamFlowPosition>();
  for (const [depth, row] of rows)
    row.forEach((id, index) =>
      positions.set(id, {
        x: Math.round((index - (row.length - 1) / 2) * COLUMN_GAP),
        y: depth * LAYER_GAP,
      }),
    );
  const groups = new Map<string, string[]>();
  for (const [id, source] of sideOf) {
    if (!positions.has(id)) groups.set(source, [...(groups.get(source) ?? []), id]);
  }
  for (const [source, targets] of groups) {
    const anchor = positions.get(source) ?? { x: 0, y: 0 };
    const gap = NODE_HEIGHT + 28;
    const top = anchor.y - ((targets.length - 1) * gap) / 2;
    // Leave room for the connection labels and keep a fan of helpers clear of parallel steps.
    let x = anchor.x + NODE_WIDTH + 128;
    for (const other of positions.values()) {
      if (other.y > top - gap && other.y < top + targets.length * gap)
        x = Math.max(x, other.x + COLUMN_GAP);
    }
    targets.forEach((id, index) => positions.set(id, { x, y: top + index * gap }));
  }
  const saved = new Map<string, TeamFlowPosition>();
  for (const node of scope.nodes)
    saved.set(node.id, node.position ?? positions.get(node.id) ?? { x: 0, y: 0 });
  return saved;
}

/** Forgets saved positions in a scope, so every step goes back to the automatic layout. */
export function arrangeScope(graph: TeamFlow, subflowId: string | null): TeamFlow {
  return withScope(graph, subflowId, (scope) => {
    const stripped = {
      ...scope,
      nodes: scope.nodes.map(({ position: _position, ...node }) => node),
    };
    const positions = layoutScope(stripped);
    return {
      ...stripped,
      nodes: stripped.nodes.map((node) => ({ ...node, position: positions.get(node.id)! })),
    };
  });
}

export function moveNode(
  graph: TeamFlow,
  subflowId: string | null,
  nodeId: string,
  position: TeamFlowPosition,
): TeamFlow {
  const rounded = { x: Math.round(position.x), y: Math.round(position.y) };
  return withScope(graph, subflowId, (scope) => ({
    ...scope,
    nodes: scope.nodes.map((node) => (node.id === nodeId ? { ...node, position: rounded } : node)),
  }));
}

/** `undefined` removes the key. */
export type Patch<T> = { readonly [K in keyof T]?: T[K] | undefined };

export function updateNode(
  graph: TeamFlow,
  subflowId: string | null,
  nodeId: string,
  patch: Patch<Omit<TeamFlowNode, "id">>,
): TeamFlow {
  return withScope(graph, subflowId, (scope) => ({
    ...scope,
    nodes: scope.nodes.map((node) => {
      if (node.id !== nodeId) return node;
      const merged: Record<string, unknown> = { ...node, ...patch };
      // `undefined` in a patch removes the field; optional keys never hold it.
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      return merged as TeamFlowNode;
    }),
  }));
}

export interface NewStep {
  readonly kind: TeamFlowNodeKind;
  readonly name: string;
  readonly agentId?: string;
  readonly task?: string;
  readonly subflowId?: string;
  readonly icon?: string;
  readonly tone?: TeamFlowNode["tone"];
}

export type StepPlacement =
  /** After `nodeId`, between it and whatever came next. */
  | { readonly type: "after"; readonly nodeId: string }
  /** Beside `nodeId`: the same steps lead into it and it leads to the same steps. */
  | { readonly type: "parallel"; readonly nodeId: string }
  /** A side agent `nodeId` may consult or delegate to. */
  | { readonly type: "side"; readonly nodeId: string; readonly edge: "consult" | "delegate" }
  | { readonly type: "free"; readonly position: TeamFlowPosition };

const DEFAULT_SIDE_LIMIT = 2;

/** Why a step can't be added there without breaking the graph. */
export type PlacementProblem = "router-branch" | "no-incoming" | "mid-path" | "side-step";

const isSideTarget = (scope: TeamFlowScope, nodeId: string) =>
  scope.edges.some((edge) => edge.to === nodeId && sideKinds.has(edge.kind));

export function placementProblem(
  scope: TeamFlowScope,
  kind: TeamFlowNodeKind,
  placement: StepPlacement,
): PlacementProblem | null {
  if (placement.type === "free") return null;
  const anchor = scope.nodes.find((node) => node.id === placement.nodeId);
  if (anchor === undefined) return null;
  if (isSideTarget(scope, anchor.id)) return "side-step";
  if (placement.type === "parallel") {
    const incoming = scope.edges.filter((edge) => edge.kind === "next" && edge.to === anchor.id);
    if (incoming.length === 0) return "no-incoming";
    // A router runs one branch, so a copy of its branch would be another choice, not a parallel.
    const routers = new Set(
      scope.nodes.filter((node) => node.kind === "router").map((node) => node.id),
    );
    if (incoming.some((edge) => routers.has(edge.from))) return "router-branch";
  }
  if (
    placement.type === "after" &&
    kind === "output" &&
    anchor.kind !== "router" &&
    scope.edges.some((edge) => edge.kind === "next" && edge.from === anchor.id)
  )
    return "mid-path";
  return null;
}

/** Why a step can't be removed: bridging it would give one router branch several targets. */
export function removalProblem(scope: TeamFlowScope, nodeId: string): "router-fork" | null {
  const incoming = scope.edges.filter((edge) => edge.to === nodeId && edge.kind === "next");
  const outgoing = scope.edges.filter((edge) => edge.from === nodeId && edge.kind === "next");
  if (outgoing.length < 2) return null;
  const routesHere = scope.nodes.some(
    (node) => node.kind === "router" && incoming.some((edge) => edge.from === node.id),
  );
  return routesHere ? "router-fork" : null;
}

/** `base`, or `base 2`, `base 3`… so each of a router's branches keeps its own label. */
function freeLabel(edges: ReadonlyArray<TeamFlowEdge>, routerId: string, base: string): string {
  const taken = new Set(
    edges.flatMap((edge) =>
      edge.kind === "next" && edge.from === routerId && edge.when !== undefined
        ? [edge.when.toLowerCase()]
        : [],
    ),
  );
  const stem = base.slice(0, 36);
  if (!taken.has(stem.toLowerCase())) return stem;
  for (let index = 2; ; index++) {
    const candidate = `${stem} ${index}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Adds a step where the person asked for it and connects it. Returns the new graph and key, or
 * the graph unchanged and no key where `placementProblem` refuses the placement.
 */
export function addStep(
  graph: TeamFlow,
  subflowId: string | null,
  step: NewStep,
  placement: StepPlacement,
): { readonly graph: TeamFlow; readonly nodeId: string | null } {
  const id = freshKey(graph, step.name);
  const scope = scopeOf(graph, subflowId);
  if (scope === undefined || placementProblem(scope, step.kind, placement) !== null)
    return { graph, nodeId: null };
  const positions = layoutScope(scope);
  const anchorId = placement.type === "free" ? undefined : placement.nodeId;
  const anchor = anchorId === undefined ? undefined : positions.get(anchorId);
  const position =
    placement.type === "free"
      ? placement.position
      : placement.type === "after"
        ? { x: anchor?.x ?? 0, y: (anchor?.y ?? 0) + LAYER_GAP }
        : placement.type === "parallel"
          ? { x: (anchor?.x ?? 0) + COLUMN_GAP, y: anchor?.y ?? 0 }
          : { x: (anchor?.x ?? 0) + COLUMN_GAP, y: anchor?.y ?? 0 };
  const node: TeamFlowNode = {
    id,
    name: step.name,
    kind: step.kind,
    ...(step.agentId === undefined ? {} : { agentId: step.agentId }),
    ...(step.task === undefined || step.task === "" ? {} : { task: step.task }),
    ...(step.subflowId === undefined ? {} : { subflowId: step.subflowId }),
    ...(step.kind === "agent" || step.kind === "router" ? { context: "fresh" as const } : {}),
    ...(step.icon === undefined ? {} : { icon: step.icon }),
    ...(step.tone === undefined ? {} : { tone: step.tone }),
    position: { x: Math.round(position.x), y: Math.round(position.y) },
  };
  const next = withScope(graph, subflowId, (current) => {
    let edges = [...current.edges];
    const branchTo = (to: string): TeamFlowEdge => {
      const edge = { from: id, to, kind: "next" } as const;
      if (step.kind !== "router") return edge;
      const label = current.nodes.find((candidate) => candidate.id === to)?.name ?? to;
      return { ...edge, when: freeLabel(edges, id, label) };
    };
    if (placement.type === "after") {
      // A connection with a condition keeps it, so the new step goes only on the others.
      const outgoing = edges.filter(
        (edge) =>
          edge.from === placement.nodeId && edge.kind === "next" && edge.match === undefined,
      );
      const source = current.nodes.find((candidate) => candidate.id === placement.nodeId);
      // A router's branches stay its own; the new step becomes one more labeled branch.
      if (source?.kind === "router") {
        edges.push({
          from: placement.nodeId,
          to: id,
          kind: "next",
          when: freeLabel(edges, placement.nodeId, step.name),
        });
      } else {
        edges = edges.filter((edge) => !outgoing.includes(edge));
        edges.push({ from: placement.nodeId, to: id, kind: "next" });
        for (const edge of outgoing) edges.push(branchTo(edge.to));
      }
    } else if (placement.type === "parallel") {
      for (const edge of current.edges) {
        if (edge.kind !== "next") continue;
        if (edge.to === placement.nodeId) edges.push({ ...edge, to: id });
        if (edge.from === placement.nodeId && edge.match === undefined)
          edges.push(branchTo(edge.to));
      }
    } else if (placement.type === "side") {
      edges.push({
        from: placement.nodeId,
        to: id,
        kind: placement.edge,
        limit: DEFAULT_SIDE_LIMIT,
      });
    }
    return { ...current, nodes: [...current.nodes, node], edges };
  });
  return { graph: next, nodeId: id };
}

/** Keep each incoming branch connected to the steps that follow the removed step. */
export function removeStep(graph: TeamFlow, subflowId: string | null, nodeId: string): TeamFlow {
  const found = scopeOf(graph, subflowId);
  if (found === undefined || removalProblem(found, nodeId) !== null) return graph;
  return withScope(graph, subflowId, (scope) => {
    const incoming = scope.edges.filter((edge) => edge.to === nodeId && edge.kind === "next");
    const outgoing = scope.edges.filter((edge) => edge.from === nodeId && edge.kind === "next");
    const edges = scope.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId);
    for (const into of incoming) {
      for (const out of outgoing) {
        const bridged: TeamFlowEdge = { ...into, to: out.to };
        if (
          !edges.some(
            (edge) => edge.kind === "next" && edge.from === bridged.from && edge.to === bridged.to,
          )
        )
          edges.push(bridged);
      }
    }
    return {
      ...scope,
      nodes: scope.nodes
        .filter((node) => node.id !== nodeId)
        .map((node) => {
          // A step that went on from the removed one keeps its context and asks for a new source.
          const { sourceStepId: _source, ...withoutSource } = node;
          const sourced = node.sourceStepId === nodeId ? withoutSource : node;
          const { workspaceFrom: _owner, ...withoutOwner } = sourced;
          const kept = sourced.workspaceFrom === nodeId ? withoutOwner : sourced;
          if (kept.inputs === undefined || !kept.inputs.includes(nodeId)) return kept;
          const inputs = kept.inputs.filter((input) => input !== nodeId);
          return { ...kept, inputs };
        }),
      edges,
    };
  });
}

const sameEdge = (a: TeamFlowEdge, b: TeamFlowEdge) =>
  a.from === b.from && a.to === b.to && a.kind === b.kind;

const BOUNDED: ReadonlySet<TeamFlowEdgeKind> = new Set(["return", "consult", "delegate"]);

/** Both creating a connection and changing its destination use the same available steps. */
export function connectionChoices(
  scope: TeamFlowScope,
  from: TeamFlowNode,
  agent: TeamFlowAgent | undefined,
  editing?: TeamFlowEdge,
) {
  const edges = scope.edges.filter((edge) => edge !== editing);
  const own = edges.filter((edge) => edge.from === from.id);
  const before = new Set([from.id]);
  for (const id of before) {
    for (const edge of edges) {
      if (edge.to === id && edge.kind === "next") before.add(edge.from);
    }
  }
  const cannotAssist = new Set<string>();
  const assistants = new Set<string>();
  for (const edge of edges) {
    if (edge.kind === "next") {
      cannotAssist.add(edge.from);
      cannotAssist.add(edge.to);
    } else if (edge.kind === "consult" || edge.kind === "delegate") {
      cannotAssist.add(edge.from);
      assistants.add(edge.to);
    }
  }
  const kinds: TeamFlowEdgeKind[] = [];
  if (from.kind !== "output" && !assistants.has(from.id)) kinds.push("next");
  if (from.kind === "approval" || from.kind === "agent" || (from.kind === "router" && agent))
    kinds.push("return");
  if (agent && !isTextOnlyTeamFlowAgent(agent) && !assistants.has(from.id)) {
    kinds.push("consult", "delegate");
  }
  if (editing && !kinds.includes(editing.kind)) kinds.push(editing.kind);
  return kinds
    .map((kind) => ({
      kind,
      targets: scope.nodes.filter((node) => {
        if (editing?.kind === kind && node.id === editing.to) return true;
        if (node.id === from.id || node.kind === "start") return false;
        if (own.some((edge) => edge.to === node.id && edge.kind === kind)) return false;
        if (kind === "next") return !before.has(node.id) && !assistants.has(node.id);
        if (kind === "return") return before.has(node.id);
        return (node.kind === "agent" || node.kind === "subflow") && !cannotAssist.has(node.id);
      }),
    }))
    .filter((choice) => choice.targets.length > 0 || choice.kind === editing?.kind);
}

/** Adds a connection with the fields its kind needs; an identical one is not added twice. */
export function connect(
  graph: TeamFlow,
  subflowId: string | null,
  from: string,
  to: string,
  kind: TeamFlowEdgeKind,
): TeamFlow {
  return withScope(graph, subflowId, (scope) => {
    const edge: TeamFlowEdge = {
      from,
      to,
      kind,
      ...(BOUNDED.has(kind) ? { limit: DEFAULT_SIDE_LIMIT } : {}),
    };
    const source = scope.nodes.find((node) => node.id === from);
    const labeled =
      kind === "next" && source?.kind === "router"
        ? {
            ...edge,
            when: (scope.nodes.find((node) => node.id === to)?.name ?? to).slice(0, 40),
          }
        : edge;
    if (scope.edges.some((existing) => sameEdge(existing, labeled))) return scope;
    return { ...scope, edges: [...scope.edges, labeled] };
  });
}

export function updateEdge(
  graph: TeamFlow,
  subflowId: string | null,
  index: number,
  patch: Patch<Pick<TeamFlowEdge, "kind" | "when" | "limit" | "to" | "match">>,
): TeamFlow {
  return withScope(graph, subflowId, (scope) => ({
    ...scope,
    edges: scope.edges.map((edge, position) => {
      if (position !== index) return edge;
      const kind = patch.kind ?? edge.kind;
      const when = "when" in patch ? patch.when?.trim() : edge.when;
      const limit = BOUNDED.has(kind)
        ? (patch.limit ?? edge.limit ?? DEFAULT_SIDE_LIMIT)
        : undefined;
      // Only the agent decides when to consult or delegate.
      const match = sideKinds.has(kind) ? undefined : "match" in patch ? patch.match : edge.match;
      return {
        from: edge.from,
        to: patch.to ?? edge.to,
        kind,
        ...(when === undefined || when === "" ? {} : { when }),
        ...(limit === undefined ? {} : { limit }),
        ...(match === undefined ? {} : { match }),
      };
    }),
  }));
}

/** Replaces one of a step's fields; the conditions that read it follow its new name. */
export function updateField(
  graph: TeamFlow,
  subflowId: string | null,
  nodeId: string,
  index: number,
  field: TeamFlowField,
): TeamFlow {
  const node = scopeOf(graph, subflowId)?.nodes.find((candidate) => candidate.id === nodeId);
  const old = node?.fields?.[index];
  if (node === undefined || old === undefined) return graph;
  const fields = node.fields!.map((candidate, at) => (at === index ? field : candidate));
  const updated = updateNode(graph, subflowId, nodeId, { fields });
  if (old.name === field.name) return updated;
  return withScope(updated, subflowId, (scope) => ({
    ...scope,
    edges: scope.edges.map((edge) =>
      edge.match !== undefined &&
      "field" in edge.match &&
      edge.match.field === old.name &&
      (edge.match.step ?? edge.from) === nodeId
        ? { ...edge, match: { ...edge.match, field: field.name } }
        : edge,
    ),
  }));
}

/** The steps whose fields a condition on a connection from `from` may read: its own come first. */
export function fieldSteps(scope: TeamFlowScope, from: TeamFlowNode): ReadonlyArray<TeamFlowNode> {
  return [from, ...stepsBefore(scope, from.id)].filter((node) => (node.fields?.length ?? 0) > 0);
}

export function removeEdge(graph: TeamFlow, subflowId: string | null, index: number): TeamFlow {
  return withScope(graph, subflowId, (scope) => ({
    ...scope,
    edges: scope.edges.filter((_, position) => position !== index),
  }));
}

/** Changes the shared agent: every step that uses it gets the change. */
export function updateAgent(
  graph: TeamFlow,
  agentId: string,
  patch: Patch<Omit<TeamFlowAgent, "id">>,
): TeamFlow {
  return {
    ...graph,
    agents: graph.agents.map((agent) => {
      if (agent.id !== agentId) return agent;
      const merged: Record<string, unknown> = { ...agent, ...patch };
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      return merged as TeamFlowAgent;
    }),
  };
}

export function addAgent(
  graph: TeamFlow,
  agent: Omit<TeamFlowAgent, "id">,
): {
  readonly graph: TeamFlow;
  readonly agentId: string;
} {
  const agentId = freshKey(graph, agent.name);
  return { graph: { ...graph, agents: [...graph.agents, { ...agent, id: agentId }] }, agentId };
}

/**
 * Gives one step its own copy of the agent it shares, so a change there leaves the other steps
 * alone. The copy keeps no tie to the original.
 */
export function detachAgent(
  graph: TeamFlow,
  subflowId: string | null,
  nodeId: string,
  copyName: string,
): { readonly graph: TeamFlow; readonly agentId: string } | undefined {
  const node = scopeOf(graph, subflowId)?.nodes.find((candidate) => candidate.id === nodeId);
  const agent = graph.agents.find((candidate) => candidate.id === node?.agentId);
  if (node === undefined || agent === undefined) return undefined;
  const { id: _id, origin: _origin, ...rest } = agent;
  const added = addAgent(graph, { ...rest, name: copyName.slice(0, 80) });
  return {
    graph: updateNode(added.graph, subflowId, nodeId, { agentId: added.agentId }),
    agentId: added.agentId,
  };
}

export function removeAgent(graph: TeamFlow, agentId: string): TeamFlow {
  if (agentUses(graph, agentId).length > 0) return graph;
  return { ...graph, agents: graph.agents.filter((agent) => agent.id !== agentId) };
}

/**
 * An agent from another team. A copy keeps no tie; a link remembers where it came from so an
 * update can be pulled in later, and only when the person asks.
 */
export function importAgent(
  graph: TeamFlow,
  source: TeamFlowAgent,
  from: { readonly flowId: string; readonly version: number },
  kind: "copy" | "link",
): { readonly graph: TeamFlow; readonly agentId: string } {
  const { id, origin: _origin, ...rest } = source;
  return addAgent(graph, {
    ...rest,
    origin: { kind, flowId: from.flowId, version: from.version, agentId: id },
  });
}

/** Pulls a linked agent's newer settings in, keeping its id, so the steps that use it stay. */
export function applyLinkedAgentUpdate(
  graph: TeamFlow,
  agentId: string,
  source: TeamFlowAgent,
  version: number,
): TeamFlow {
  const current = graph.agents.find((agent) => agent.id === agentId);
  if (current?.origin === undefined) return graph;
  const { id: _id, origin: _origin, ...rest } = source;
  return {
    ...graph,
    agents: graph.agents.map((agent) =>
      agent.id === agentId
        ? { ...rest, id: agentId, origin: { ...current.origin!, version } }
        : agent,
    ),
  };
}

export function linkedAgentDiffers(local: TeamFlowAgent, source: TeamFlowAgent): boolean {
  const strip = ({ id: _id, origin: _origin, ...rest }: TeamFlowAgent) => rest;
  return JSON.stringify(strip(local)) !== JSON.stringify(strip(source));
}

export function addSubflow(
  graph: TeamFlow,
  names: { readonly subflow: string; readonly start: string; readonly output: string },
): { readonly graph: TeamFlow; readonly subflowId: string } {
  const subflowId = freshKey(graph, names.subflow);
  const subflow: TeamFlowSubflow = {
    id: subflowId,
    name: names.subflow,
    entry: "start",
    nodes: [
      { id: "start", name: names.start, kind: "start", position: { x: 0, y: 0 } },
      { id: "done", name: names.output, kind: "output", position: { x: 0, y: LAYER_GAP } },
    ],
    edges: [{ from: "start", to: "done", kind: "next" }],
  };
  return { graph: { ...graph, subflows: [...(graph.subflows ?? []), subflow] }, subflowId };
}

/** The earlier steps that have completed whenever `nodeId` runs: what `selected` context may read. */
export function stepsBefore(scope: TeamFlowScope, nodeId: string): ReadonlyArray<TeamFlowNode> {
  const reliable = teamFlowReliableInputs(scope, nodeId);
  return scope.nodes.filter((node) => reliable.has(node.id) && node.kind !== "start");
}

/** Contexts that need a session or the parent thread, which a text-only agent does not have. */
export const SESSION_CONTEXTS: ReadonlySet<TeamFlowContext> = new Set([
  "thread",
  "continue",
  "from-step",
  "conversation",
]);

/** Contexts that go on in a session, which already has its workspace. */
export const RESUMING_CONTEXTS: ReadonlySet<TeamFlowContext> = new Set([
  "continue",
  "from-step",
  "conversation",
]);

/** The earlier steps in whose worktree `node` may work: those a full agent runs. */
export function workspaceSteps(
  graph: TeamFlow,
  scope: TeamFlowScope,
  node: TeamFlowNode,
): ReadonlyArray<TeamFlowNode> {
  return stepsBefore(scope, node.id).filter((candidate) => {
    if (candidate.agentId === undefined) return false;
    return !isTextOnlyTeamFlowAgent(graph.agents.find((agent) => agent.id === candidate.agentId));
  });
}

/**
 * Earlier steps of this scope that `compact` or `from-step` context may go on from: steps with an
 * agent that finish on every route first; for `from-step`, only the same full agent's own.
 */
export function sourceSteps(
  graph: TeamFlow,
  scope: TeamFlowScope,
  node: TeamFlowNode,
  context: "compact" | "from-step",
): ReadonlyArray<TeamFlowNode> {
  return stepsBefore(scope, node.id).filter((candidate) => {
    if (candidate.agentId === undefined) return false;
    if (context === "compact") return true;
    const agent = graph.agents.find((entry) => entry.id === candidate.agentId);
    return candidate.agentId === node.agentId && !isTextOnlyTeamFlowAgent(agent);
  });
}

export interface TextOnlyEffects {
  /** Steps whose context needs a session, which then start fresh. */
  readonly sessionSteps: ReadonlyArray<AgentUse & { readonly context: TeamFlowContext }>;
  /** Consult and delegate connections from its steps, which the person removes first. */
  readonly sideCalls: ReadonlyArray<{
    readonly subflowId: string | null;
    readonly edge: TeamFlowEdge;
    readonly from: string;
    readonly to: string;
  }>;
  readonly dropsSkills: boolean;
  readonly leavesWorktree: boolean;
  readonly dropsSubagents: boolean;
}

/** What making `agentId` text-only changes on every step it runs, before anything changes. */
export function textOnlyEffects(graph: TeamFlow, agentId: string): TextOnlyEffects {
  const agent = graph.agents.find((candidate) => candidate.id === agentId);
  const sessionSteps: Array<AgentUse & { readonly context: TeamFlowContext }> = [];
  const sideCalls: Array<TextOnlyEffects["sideCalls"][number]> = [];
  let dropsSkills = (agent?.skills?.length ?? 0) > 0;
  let leavesWorktree = agent?.workspace === "isolated";
  const scopes: ReadonlyArray<readonly [string | null, TeamFlowScope]> = [
    [null, graph],
    ...(graph.subflows ?? []).map((subflow) => [subflow.id, subflow] as const),
  ];
  for (const [subflowId, scope] of scopes) {
    const name = (id: string) => scope.nodes.find((node) => node.id === id)?.name ?? id;
    for (const node of scope.nodes) {
      if (node.agentId !== agentId) continue;
      dropsSkills ||= node.skills !== undefined;
      leavesWorktree ||= node.workspaceFrom !== undefined;
      if (node.context !== undefined && SESSION_CONTEXTS.has(node.context))
        sessionSteps.push({ subflowId, nodeId: node.id, name: node.name, context: node.context });
      for (const edge of scope.edges)
        if (edge.from === node.id && sideKinds.has(edge.kind))
          sideCalls.push({ subflowId, edge, from: name(edge.from), to: name(edge.to) });
    }
  }
  return {
    sessionSteps,
    sideCalls,
    dropsSkills,
    leavesWorktree,
    dropsSubagents: agent?.subagents === true,
  };
}

export const hasTextOnlyEffects = (effects: TextOnlyEffects) =>
  effects.sessionSteps.length > 0 ||
  effects.sideCalls.length > 0 ||
  effects.dropsSkills ||
  effects.leavesWorktree ||
  effects.dropsSubagents;

/**
 * Makes an agent text-only, as one edit: the steps `textOnlyEffects` lists start fresh, and its
 * skills and own worktree go. Its model and permissions stay. Refused, unchanged, while one of
 * its steps still consults or delegates.
 */
export function makeAgentTextOnly(graph: TeamFlow, agentId: string): TeamFlow {
  const effects = textOnlyEffects(graph, agentId);
  if (effects.sideCalls.length > 0) return graph;
  let next = updateAgent(graph, agentId, {
    execution: "text",
    skills: undefined,
    subagents: undefined,
    lean: undefined,
    ...(effects.leavesWorktree ? { workspace: undefined } : {}),
  });
  for (const use of agentUses(next, agentId))
    next = updateNode(next, use.subflowId, use.nodeId, {
      skills: undefined,
      workspaceFrom: undefined,
    });
  for (const step of effects.sessionSteps)
    next = updateNode(next, step.subflowId, step.nodeId, {
      context: "fresh",
      sourceStepId: undefined,
    });
  return next;
}

/** Gives an agent its project, tools and skills back. Only a person does this. */
export const makeAgentFull = (graph: TeamFlow, agentId: string): TeamFlow =>
  updateAgent(graph, agentId, { execution: undefined });

export const sameTeamFlow = (a: TeamFlow, b: TeamFlow) => JSON.stringify(a) === JSON.stringify(b);

const readTeamFlow = Schema.decodeUnknownOption(TeamFlow);

function inKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inKeyOrder);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, inKeyOrder(entry)]),
  );
}

/**
 * Whether `received` is the draft as the server read it. The server trims texts and orders keys
 * its own way, so the copy it sends back seldom matches the draft letter for letter.
 */
export function isTeamFlowAsSent(draft: TeamFlow, received: TeamFlow): boolean {
  const sent = Option.getOrElse(readTeamFlow(draft), () => draft);
  return JSON.stringify(inKeyOrder(sent)) === JSON.stringify(inKeyOrder(received));
}

export type TeamFlowChangeKind = "added" | "removed" | "changed";

export type NodeField =
  | "name"
  | "task"
  | "agent"
  | "context"
  | "inputs"
  | "kind"
  | "subflow"
  | "source"
  | "script"
  | "fields"
  | "skills"
  | "workspace";
export type AgentField =
  | "name"
  | "model"
  | "instructions"
  | "runtimeMode"
  | "skills"
  | "workspace"
  | "origin"
  | "execution"
  | "subagents"
  | "lean";
export type EdgeField = "kind" | "when" | "limit" | "match";

export type TeamFlowChange =
  | { readonly type: "team"; readonly field: "name" | "description" | "entry" | "budget" }
  | {
      readonly type: "node";
      readonly change: TeamFlowChangeKind;
      readonly subflowId: string | null;
      readonly nodeId: string;
      readonly name: string;
      readonly fields: ReadonlyArray<NodeField>;
      readonly before?: TeamFlowNode;
      readonly after?: TeamFlowNode;
    }
  | {
      readonly type: "agent";
      readonly change: TeamFlowChangeKind;
      readonly agentId: string;
      readonly name: string;
      readonly fields: ReadonlyArray<AgentField>;
      readonly before?: TeamFlowAgent;
      readonly after?: TeamFlowAgent;
      /** The steps, in the newer graph, that the change reaches. */
      readonly uses: ReadonlyArray<AgentUse>;
    }
  | {
      readonly type: "edge";
      readonly change: TeamFlowChangeKind;
      readonly subflowId: string | null;
      readonly edge: TeamFlowEdge;
      readonly fields: ReadonlyArray<EdgeField>;
      readonly before?: TeamFlowEdge;
    }
  | {
      readonly type: "subflow";
      readonly change: "added" | "removed" | "renamed";
      readonly subflowId: string;
      readonly name: string;
    };

const same = (a: unknown, b: unknown) => Equal.equals(a ?? null, b ?? null);

function nodeFields(before: TeamFlowNode, after: TeamFlowNode): NodeField[] {
  const fields: NodeField[] = [];
  if (before.name !== after.name) fields.push("name");
  if (before.kind !== after.kind) fields.push("kind");
  if (!same(before.task, after.task)) fields.push("task");
  if (before.agentId !== after.agentId) fields.push("agent");
  if (!same(before.context, after.context)) fields.push("context");
  if (!same(before.inputs ?? [], after.inputs ?? [])) fields.push("inputs");
  if (before.subflowId !== after.subflowId) fields.push("subflow");
  if (before.sourceStepId !== after.sourceStepId) fields.push("source");
  if (!same(before.script, after.script)) fields.push("script");
  if (!same(before.fields ?? [], after.fields ?? [])) fields.push("fields");
  // An empty list is the step's own choice of no skills, which differs from the agent's.
  if (!same(before.skills, after.skills)) fields.push("skills");
  if (before.workspaceFrom !== after.workspaceFrom) fields.push("workspace");
  return fields;
}

function agentFields(before: TeamFlowAgent, after: TeamFlowAgent): AgentField[] {
  const fields: AgentField[] = [];
  if (before.name !== after.name) fields.push("name");
  if (!modelSelectionsEqual(before.modelSelection, after.modelSelection)) fields.push("model");
  if (!same(before.instructions, after.instructions)) fields.push("instructions");
  if (!same(before.runtimeMode, after.runtimeMode)) fields.push("runtimeMode");
  if (!same(before.skills ?? [], after.skills ?? [])) fields.push("skills");
  if ((before.workspace ?? "thread") !== (after.workspace ?? "thread")) fields.push("workspace");
  if (!same(before.origin, after.origin)) fields.push("origin");
  // Absent and "full" both run a full agent, so only a real change of mode is one.
  if (isTextOnlyTeamFlowAgent(before) !== isTextOnlyTeamFlowAgent(after)) fields.push("execution");
  if (before.subagents !== after.subagents) fields.push("subagents");
  if (before.lean !== after.lean) fields.push("lean");
  return fields;
}

const edgeKey = teamFlowEdgeKey;
const endpoints = (edge: TeamFlowEdge) => `${edge.from}>${edge.to}`;

// Different connection types can share endpoints. Pair a type change only when unambiguous.
function unmatchedEdges(edges: Map<string, TeamFlowEdge>, other: Map<string, TeamFlowEdge>) {
  const unique = new Map<string, TeamFlowEdge | null>();
  for (const [key, edge] of edges) {
    if (other.has(key)) continue;
    const pair = endpoints(edge);
    unique.set(pair, unique.has(pair) ? null : edge);
  }
  return unique;
}

export function changeEdge(
  change: Extract<TeamFlowChange, { type: "edge" }>,
  side: "before" | "after",
) {
  if (side === "before") return change.change === "removed" ? change.edge : change.before;
  return change.change === "removed" ? undefined : change.edge;
}

function scopeChanges(
  subflowId: string | null,
  before: TeamFlowScope | undefined,
  after: TeamFlowScope | undefined,
  changes: TeamFlowChange[],
): void {
  const beforeNodes = new Map((before?.nodes ?? []).map((node) => [node.id, node]));
  const afterNodes = new Map((after?.nodes ?? []).map((node) => [node.id, node]));
  for (const [id, node] of afterNodes) {
    const old = beforeNodes.get(id);
    if (old === undefined)
      changes.push({
        type: "node",
        change: "added",
        subflowId,
        nodeId: id,
        name: node.name,
        fields: [],
        after: node,
      });
    else {
      const fields = nodeFields(old, node);
      if (fields.length > 0)
        changes.push({
          type: "node",
          change: "changed",
          subflowId,
          nodeId: id,
          name: node.name,
          fields,
          before: old,
          after: node,
        });
    }
  }
  for (const [id, node] of beforeNodes)
    if (!afterNodes.has(id))
      changes.push({
        type: "node",
        change: "removed",
        subflowId,
        nodeId: id,
        name: node.name,
        fields: [],
        before: node,
      });
  const beforeEdges = new Map((before?.edges ?? []).map((edge) => [edgeKey(edge), edge]));
  const afterEdges = new Map((after?.edges ?? []).map((edge) => [edgeKey(edge), edge]));
  const removed = unmatchedEdges(beforeEdges, afterEdges);
  const added = unmatchedEdges(afterEdges, beforeEdges);
  for (const [key, edge] of afterEdges) {
    const pair = endpoints(edge);
    const old = beforeEdges.get(key) ?? (added.get(pair) && removed.get(pair));
    if (!old) changes.push({ type: "edge", change: "added", subflowId, edge, fields: [] });
    else {
      const fields: EdgeField[] = [];
      if (old.kind !== edge.kind) {
        fields.push("kind");
        beforeEdges.delete(edgeKey(old));
      }
      if (!same(old.when, edge.when)) fields.push("when");
      if (!same(old.limit, edge.limit)) fields.push("limit");
      if (!same(old.match, edge.match)) fields.push("match");
      if (fields.length > 0)
        changes.push({ type: "edge", change: "changed", subflowId, edge, fields, before: old });
    }
  }
  for (const [key, edge] of beforeEdges)
    if (!afterEdges.has(key))
      changes.push({ type: "edge", change: "removed", subflowId, edge, fields: [] });
}

/** Everything a proposal changes, positions aside. */
export function teamFlowChangeKey(change: TeamFlowChange): string {
  switch (change.type) {
    case "team":
      return `team:${change.field}`;
    case "node":
      return `node:${change.subflowId ?? ""}:${change.nodeId}`;
    case "agent":
      return `agent:${change.agentId}`;
    case "edge":
      return `edge:${change.subflowId ?? ""}:${edgeKey(change.edge)}`;
    case "subflow":
      return `subflow:${change.subflowId}`;
  }
}

export function diffTeamFlows(before: TeamFlow, after: TeamFlow): ReadonlyArray<TeamFlowChange> {
  const changes: TeamFlowChange[] = [];
  if (before.name !== after.name) changes.push({ type: "team", field: "name" });
  if (!same(before.description, after.description))
    changes.push({ type: "team", field: "description" });
  if (before.entry !== after.entry) changes.push({ type: "team", field: "entry" });
  if (before.budget?.tokens !== after.budget?.tokens)
    changes.push({ type: "team", field: "budget" });
  const beforeAgents = new Map(before.agents.map((agent) => [agent.id, agent]));
  const afterAgents = new Map(after.agents.map((agent) => [agent.id, agent]));
  for (const [id, agent] of afterAgents) {
    const old = beforeAgents.get(id);
    const uses = agentUses(after, id);
    if (old === undefined)
      changes.push({
        type: "agent",
        change: "added",
        agentId: id,
        name: agent.name,
        fields: [],
        after: agent,
        uses,
      });
    else {
      const fields = agentFields(old, agent);
      if (fields.length > 0)
        changes.push({
          type: "agent",
          change: "changed",
          agentId: id,
          name: agent.name,
          fields,
          before: old,
          after: agent,
          uses,
        });
    }
  }
  for (const [id, agent] of beforeAgents)
    if (!afterAgents.has(id))
      changes.push({
        type: "agent",
        change: "removed",
        agentId: id,
        name: agent.name,
        fields: [],
        before: agent,
        uses: [],
      });
  scopeChanges(null, before, after, changes);
  const beforeSubflows = new Map((before.subflows ?? []).map((subflow) => [subflow.id, subflow]));
  const afterSubflows = new Map((after.subflows ?? []).map((subflow) => [subflow.id, subflow]));
  for (const [id, subflow] of afterSubflows) {
    const old = beforeSubflows.get(id);
    if (old === undefined)
      changes.push({ type: "subflow", change: "added", subflowId: id, name: subflow.name });
    else if (old.name !== subflow.name)
      changes.push({ type: "subflow", change: "renamed", subflowId: id, name: subflow.name });
    scopeChanges(id, old, subflow, changes);
  }
  for (const [id, subflow] of beforeSubflows)
    if (!afterSubflows.has(id))
      changes.push({ type: "subflow", change: "removed", subflowId: id, name: subflow.name });
  return changes;
}

export type NodeMark = "added" | "removed" | "changed";

/** How each step of a scope looks on the canvas while a proposal is compared. */
export function nodeMarks(
  changes: ReadonlyArray<TeamFlowChange>,
  subflowId: string | null,
  graph: TeamFlow,
): ReadonlyMap<string, NodeMark> {
  const marks = new Map<string, NodeMark>();
  for (const change of changes) {
    if (change.type === "node" && change.subflowId === subflowId)
      marks.set(change.nodeId, change.change);
    if (change.type === "agent")
      for (const use of agentUses(graph, change.agentId))
        if (use.subflowId === subflowId && !marks.has(use.nodeId)) marks.set(use.nodeId, "changed");
    if (change.type === "edge" && change.subflowId === subflowId && change.change === "changed")
      if (!marks.has(change.edge.from)) marks.set(change.edge.from, "changed");
  }
  return marks;
}

export function edgeMarks(
  changes: ReadonlyArray<TeamFlowChange>,
  subflowId: string | null,
  side: "before" | "after",
): ReadonlyMap<string, NodeMark> {
  const marks = new Map<string, NodeMark>();
  for (const change of changes) {
    if (change.type !== "edge" || change.subflowId !== subflowId) continue;
    const edge = changeEdge(change, side);
    if (edge) marks.set(edgeKey(edge), change.change);
  }
  return marks;
}

export { edgeKey };

/** Where a validation problem sits, from its path: `nodes.build` or `subflows.checks.nodes.test`. */
export function issueTarget(
  issue: Pick<TeamFlowIssue, "path">,
): { readonly subflowId: string | null; readonly nodeId: string } | undefined {
  const parts = issue.path.split(".");
  if (parts[0] === "subflows" && parts[2] === "nodes" && parts[3] !== undefined)
    return { subflowId: parts[1]!, nodeId: parts[3] };
  if (parts[0] === "nodes" && parts[1] !== undefined) return { subflowId: null, nodeId: parts[1] };
  return undefined;
}

/** Where a change sits on the canvas, for jumping to it from the proposal's list. */
export function changeTarget(
  change: TeamFlowChange,
  graph: TeamFlow,
): { readonly subflowId: string | null; readonly nodeId: string } | undefined {
  switch (change.type) {
    case "node":
      return { subflowId: change.subflowId, nodeId: change.nodeId };
    case "edge":
      return { subflowId: change.subflowId, nodeId: change.edge.from };
    case "agent": {
      const use = agentUses(graph, change.agentId)[0] ?? change.uses[0];
      return use === undefined ? undefined : { subflowId: use.subflowId, nodeId: use.nodeId };
    }
    case "subflow":
      return undefined;
    case "team":
      return change.field === "entry" ? { subflowId: null, nodeId: graph.entry } : undefined;
  }
}

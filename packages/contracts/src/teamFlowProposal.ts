import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  isTextOnlyTeamFlowAgent,
  TeamFlow,
  TeamFlowEdgeUse,
  TeamFlowIssue,
  TeamFlowKey,
  TeamFlowRunStatus,
  TeamFlowStepProgress,
  TeamFlowStepStatus,
  TeamFlowUsage,
  type TeamFlowAgent,
  type TeamFlowEdge,
  type TeamFlowNode,
  type TeamFlowProgress,
} from "./teamFlow.ts";

const MODEL_CHOICES_MAX = 32;
const EVIDENCE_NOTE_MAX_CHARS = 4_000;
const EVIDENCE_STEPS_MAX = 128;

/** What an editor chat's draft and a proposal for it may carry, so both stay bounded. */
export const TEAM_FLOW_PROPOSAL_LIMITS = {
  modelChoices: MODEL_CHOICES_MAX,
  evidenceSteps: EVIDENCE_STEPS_MAX,
  /** Bytes of each graph the editor sends, well below what a publish allows. */
  graphBytes: 120_000,
  explanationChars: 4_000,
} as const;

/** A model the person can pick in the editor; a proposal may give an agent only these. */
export const TeamFlowProposalModelChoice = Schema.Struct({
  label: TrimmedString.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  modelSelection: ModelSelection,
});
export type TeamFlowProposalModelChoice = typeof TeamFlowProposalModelChoice.Type;

/**
 * One step of a finished run: how it ended, how long it took and what it used. Never what it
 * said: no summary, script output or error, which can hold code, secrets or instructions.
 * Older clients also sent `summary` and `error`; decoding and the server both drop them.
 */
export const TeamFlowRunEvidenceStep = Schema.Struct({
  nodeId: TeamFlowKey,
  subflowPath: TeamFlowStepProgress.fields.subflowPath,
  attempt: PositiveInt,
  status: TeamFlowStepStatus,
  branch: TeamFlowStepProgress.fields.branch,
  tokens: Schema.optionalKey(NonNegativeInt),
  usage: Schema.optionalKey(TeamFlowUsage),
  durationMs: Schema.optionalKey(NonNegativeInt),
});
export type TeamFlowRunEvidenceStep = typeof TeamFlowRunEvidenceStep.Type;

/** What a review after a run may see of it. The server scrubs paths and secrets again. */
export const TeamFlowRunEvidence = Schema.Struct({
  version: PositiveInt,
  status: TeamFlowRunStatus,
  steps: Schema.Array(TeamFlowRunEvidenceStep).check(Schema.isMaxLength(EVIDENCE_STEPS_MAX)),
  edges: Schema.Array(TeamFlowEdgeUse).check(Schema.isMaxLength(128)),
  /** What the person adds, such as what went wrong. */
  note: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(EVIDENCE_NOTE_MAX_CHARS))),
});
export type TeamFlowRunEvidence = typeof TeamFlowRunEvidence.Type;

/** What a proposal comes to: always an explanation, a whole graph only when it changes one. */
export const TeamFlowProposal = Schema.Struct({
  explanation: TrimmedString.check(Schema.isMinLength(1)),
  graph: Schema.optionalKey(TeamFlow),
  /** The proposed graph equals the draft or the pending preview. */
  unchanged: Schema.optionalKey(Schema.Literal(true)),
});
export type TeamFlowProposal = typeof TeamFlowProposal.Type;

export const TeamFlowProposalErrorReason = Schema.Literals([
  /** Agent teams are off or managed by the organization, or the caller is not a person. */
  "forbidden",
  /** The proposal needs a team format the client did not say it keeps. */
  "unsupported",
  /** The chosen provider or model is off, signed out, missing or out of usage. */
  "unavailable",
  "invalid-input",
  /** The reply was not a valid team; asking again may help. */
  "invalid-reply",
  /** The reply would raise an agent's permissions, workspace or model beyond what it had. */
  "unsafe",
  "failed",
]);
export type TeamFlowProposalErrorReason = typeof TeamFlowProposalErrorReason.Type;

export class TeamFlowProposalError extends Schema.TaggedError<TeamFlowProposalError>()(
  "TeamFlowProposalError",
  {
    reason: TeamFlowProposalErrorReason,
    detail: Schema.String,
    /** With `invalid-reply` or `invalid-input`: what the graph got wrong. */
    issues: Schema.optional(Schema.Array(TeamFlowIssue)),
  },
) {
  override get message(): string {
    return `Team proposal failed (${this.reason}): ${this.detail}`;
  }
}

/** The evidence of a run: ids, summaries, script output and errors left out. */
export function teamFlowRunEvidence(
  progress: TeamFlowProgress,
  note?: string,
): TeamFlowRunEvidence {
  const steps = progress.steps.slice(-EVIDENCE_STEPS_MAX).map((step) => {
    const started = step.startedAt === undefined ? Number.NaN : Date.parse(step.startedAt);
    const completed = step.completedAt === undefined ? Number.NaN : Date.parse(step.completedAt);
    const durationMs = completed - started;
    return {
      nodeId: step.nodeId,
      ...(step.subflowPath === undefined ? {} : { subflowPath: [...step.subflowPath] }),
      attempt: step.attempt,
      status: step.status,
      ...(step.branch === undefined ? {} : { branch: step.branch }),
      ...(step.tokens === undefined ? {} : { tokens: step.tokens }),
      ...(step.usage === undefined ? {} : { usage: { ...step.usage } }),
      ...(Number.isFinite(durationMs) && durationMs >= 0
        ? { durationMs: Math.round(durationMs) }
        : {}),
    };
  });
  const trimmedNote = note?.trim().slice(0, EVIDENCE_NOTE_MAX_CHARS);
  return {
    version: progress.version,
    status: progress.status,
    steps,
    edges: progress.edges.map((edge) => ({ ...edge })),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

interface ExecutionScope {
  readonly id: string | null;
  readonly nodes: ReadonlyArray<TeamFlowNode>;
  readonly edges: ReadonlyArray<TeamFlowEdge>;
}

const executionScopes = (graph: TeamFlow): ReadonlyArray<ExecutionScope> => [
  { id: null, nodes: graph.nodes, edges: graph.edges },
  ...(graph.subflows ?? []).map((subflow) => ({
    id: subflow.id,
    nodes: subflow.nodes,
    edges: subflow.edges,
  })),
];

const placeKey = (scope: string | null, nodeId: string) => `${scope ?? ""}/${nodeId}`;

function inKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inKeyOrder);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, inKeyOrder(entry)]),
  );
}

/**
 * JSON that is the same for the same values whatever order their keys were set in. An editor adds
 * keys at the end, and a graph read through the schema has them in the schema's order.
 */
export const teamFlowJson = (value: unknown) => JSON.stringify(inKeyOrder(value));

/** What a script step is beyond its looks: its name, icon, tone and place on the canvas aside. */
const scriptAuthority = ({
  position: _position,
  name: _name,
  icon: _icon,
  tone: _tone,
  ...rest
}: TeamFlowNode) => teamFlowJson(rest);

const edgeText = (edge: TeamFlowEdge) =>
  teamFlowJson([
    edge.kind,
    edge.from,
    edge.to,
    edge.when ?? null,
    edge.limit ?? null,
    edge.match ?? null,
  ]);

const scriptEdges = (scope: ExecutionScope, nodeId: string) =>
  scope.edges
    .filter((edge) => edge.from === nodeId || edge.to === nodeId)
    .map(edgeText)
    .sort()
    .join("\n");

/** Subflows that run a script themselves or through a subflow they run. */
function scriptSubflows(graph: TeamFlow): ReadonlySet<string> {
  const found = new Set<string>();
  const subflows = graph.subflows ?? [];
  for (let changed = true; changed;) {
    changed = false;
    for (const subflow of subflows) {
      if (found.has(subflow.id)) continue;
      if (
        subflow.nodes.some(
          (node) =>
            node.kind === "script" ||
            (node.kind === "subflow" && node.subflowId !== undefined && found.has(node.subflowId)),
        )
      ) {
        found.add(subflow.id);
        changed = true;
      }
    }
  }
  return found;
}

/**
 * Why `proposed` adds, changes, rewires or newly calls a script `base` lacks, or widens a
 * text-only agent or step to a full one under any id; empty when it does neither. Without
 * `base`, any script counts. Only a person's own edit adds or widens these.
 */
export function teamFlowExecutionEscalations(
  base: TeamFlow | undefined,
  proposed: TeamFlow,
): ReadonlyArray<string> {
  const problems: string[] = [];
  const baseScopes = new Map(
    (base === undefined ? [] : executionScopes(base)).map((scope) => [scope.id, scope]),
  );
  const baseNodes = new Map<string, TeamFlowNode>();
  for (const scope of baseScopes.values())
    for (const node of scope.nodes) baseNodes.set(placeKey(scope.id, node.id), node);
  const baseScriptSubflows = base === undefined ? new Set<string>() : scriptSubflows(base);
  const proposedScriptSubflows = scriptSubflows(proposed);

  for (const scope of executionScopes(proposed)) {
    const before = baseScopes.get(scope.id);
    for (const node of scope.nodes) {
      const old = baseNodes.get(placeKey(scope.id, node.id));
      if (node.kind === "script" || node.script !== undefined) {
        if (old === undefined || old.kind !== "script")
          problems.push(`Step "${node.name}" would be a new script. Add scripts yourself.`);
        else if (scriptAuthority(node) !== scriptAuthority(old))
          problems.push(`Script step "${node.name}" would change. Change scripts yourself.`);
        else if (
          before === undefined ||
          scriptEdges(scope, node.id) !== scriptEdges(before, node.id)
        )
          problems.push(
            `Script step "${node.name}" would be connected differently. Reconnect scripts yourself.`,
          );
      }
      if (
        node.kind === "subflow" &&
        node.subflowId !== undefined &&
        proposedScriptSubflows.has(node.subflowId) &&
        !(
          old?.kind === "subflow" &&
          old.subflowId === node.subflowId &&
          baseScriptSubflows.has(node.subflowId)
        )
      )
        problems.push(`Step "${node.name}" would run a subflow with a script in it.`);
    }
  }

  const baseAgents = new Map((base?.agents ?? []).map((agent) => [agent.id, agent]));
  const proposedAgents = new Map(proposed.agents.map((agent) => [agent.id, agent]));
  for (const agent of proposed.agents) {
    const previous =
      baseAgents.get(agent.id) ??
      (agent.origin?.kind === "copy" ? baseAgents.get(agent.origin.agentId) : undefined);
    if (isTextOnlyTeamFlowAgent(previous) && !isTextOnlyTeamFlowAgent(agent))
      problems.push(`Agent "${agent.name}" would become a full agent. Only you can make it one.`);
  }
  const agentOf = (agents: ReadonlyMap<string, TeamFlowAgent>, node: TeamFlowNode | undefined) =>
    node?.agentId === undefined ? undefined : agents.get(node.agentId);
  for (const scope of executionScopes(proposed))
    for (const node of scope.nodes) {
      const old = baseNodes.get(placeKey(scope.id, node.id));
      if (
        node.agentId !== undefined &&
        isTextOnlyTeamFlowAgent(agentOf(baseAgents, old)) &&
        !isTextOnlyTeamFlowAgent(agentOf(proposedAgents, node))
      )
        problems.push(`Step "${node.name}" would get a full agent instead of a text-only one.`);
    }
  return [...new Set(problems)];
}

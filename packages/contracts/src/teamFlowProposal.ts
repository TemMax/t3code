import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedString } from "./baseSchemas.ts";
import { UploadChatImageAttachment } from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  isTextOnlyTeamFlowAgent,
  TeamFlow,
  TeamFlowEdgeUse,
  TeamFlowIssue,
  TeamFlowKey,
  TeamFlowReaderFormatVersion,
  TeamFlowRunStatus,
  TeamFlowStepProgress,
  TeamFlowStepStatus,
  TeamFlowUsage,
  type TeamFlowAgent,
  type TeamFlowEdge,
  type TeamFlowNode,
  type TeamFlowProgress,
} from "./teamFlow.ts";

const REQUEST_MAX_CHARS = 4_000;
const HISTORY_MAX_TURNS = 12;
const MODEL_CHOICES_MAX = 32;
const EVIDENCE_NOTE_MAX_CHARS = 4_000;
const EVIDENCE_STEPS_MAX = 128;
const IMAGES_MAX = 4;

/** What one proposal request may carry, so a prompt stays bounded. */
export const TEAM_FLOW_PROPOSAL_LIMITS = {
  requestChars: REQUEST_MAX_CHARS,
  historyTurns: HISTORY_MAX_TURNS,
  modelChoices: MODEL_CHOICES_MAX,
  evidenceSteps: EVIDENCE_STEPS_MAX,
  /** Bytes of each graph the request carries, well below what a publish allows. */
  graphBytes: 120_000,
  explanationChars: 4_000,
  /** Screenshots of one request; the server checks their decoded bytes, not the declared size. */
  images: IMAGES_MAX,
  imageBytes: 2 * 1024 * 1024,
  totalImageBytes: 4 * 1024 * 1024,
} as const;

const RequestText = TrimmedString.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(REQUEST_MAX_CHARS),
);

/** An earlier turn of the editor chat, so a refinement reads in context. */
export const TeamFlowProposalTurn = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: TrimmedString.check(Schema.isMaxLength(REQUEST_MAX_CHARS)),
  compareSide: Schema.optionalKey(Schema.Literals(["before", "after"])),
  decision: Schema.optionalKey(Schema.Literals(["applied", "rejected"])),
});
export type TeamFlowProposalTurn = typeof TeamFlowProposalTurn.Type;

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

/**
 * Asks the editor assistant about a draft. Without `graph` it designs a team from scratch; with
 * `evidence` it reviews a finished run of that graph. Nothing is saved, applied or run.
 */
export const TeamFlowProposalInput = Schema.Struct({
  request: RequestText,
  /** The draft as it stands, refinements the person accepted included. */
  graph: Schema.optionalKey(TeamFlow),
  /** An earlier proposal the person has not accepted and asks to refine. */
  proposal: Schema.optionalKey(TeamFlow),
  /** Which graph the person sees while comparing a draft with a pending proposal. */
  compareSide: Schema.optionalKey(Schema.Literals(["before", "after"])),
  selectedNodeId: Schema.optionalKey(TeamFlowKey),
  selectedAgentId: Schema.optionalKey(TeamFlowKey),
  selectedEdgeIndex: Schema.optionalKey(NonNegativeInt),
  subflowId: Schema.optionalKey(TeamFlowKey),
  history: Schema.optionalKey(
    Schema.Array(TeamFlowProposalTurn).check(Schema.isMaxLength(HISTORY_MAX_TURNS)),
  ),
  /** Models the editor offers; agents of a proposal may use only these or ones already present. */
  models: Schema.optionalKey(
    Schema.Array(TeamFlowProposalModelChoice).check(Schema.isMaxLength(MODEL_CHOICES_MAX)),
  ),
  evidence: Schema.optionalKey(TeamFlowRunEvidence),
  /** Screenshots for this request only: the model sees them, nothing keeps them. */
  images: Schema.optionalKey(
    Schema.Array(UploadChatImageAttachment).check(Schema.isMaxLength(IMAGES_MAX)),
  ),
  /** Picks which providers the project allows; the assistant still reads no project files. */
  projectId: Schema.optionalKey(ProjectId),
  /** The model that answers; it is used as chosen, with no fallback. */
  modelSelection: ModelSelection,
  /** A proposal that needs a later team format than this fails with `unsupported`. */
  formatVersion: TeamFlowReaderFormatVersion,
});
export type TeamFlowProposalInput = typeof TeamFlowProposalInput.Type;

/** The answer: always an explanation, a whole proposed graph only when the assistant changes one. */
export const TeamFlowProposal = Schema.Struct({
  explanation: TrimmedString.check(Schema.isMinLength(1)),
  graph: Schema.optionalKey(TeamFlow),
  /** The model returned a graph equal to the draft or the pending preview. */
  unchanged: Schema.optionalKey(Schema.Literal(true)),
});
export type TeamFlowProposal = typeof TeamFlowProposal.Type;

export const TeamFlowProposalErrorReason = Schema.Literals([
  /** Agent teams are off or managed by the organization, or the caller is not a person. */
  "forbidden",
  /**
   * The chosen model's provider cannot answer without tools, or the proposal needs a team format
   * the client did not say it keeps.
   */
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

/** What a script step is beyond its looks: its name, icon, tone and place on the canvas aside. */
const scriptAuthority = ({
  position: _position,
  name: _name,
  icon: _icon,
  tone: _tone,
  ...rest
}: TeamFlowNode) => JSON.stringify(rest);

const edgeText = (edge: TeamFlowEdge) =>
  JSON.stringify([edge.kind, edge.from, edge.to, edge.when ?? null, edge.limit ?? null]);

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

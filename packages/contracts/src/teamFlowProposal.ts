import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  TeamFlow,
  TeamFlowEdgeUse,
  TeamFlowIssue,
  TeamFlowKey,
  TeamFlowRunStatus,
  TeamFlowStepProgress,
  TeamFlowStepStatus,
  type TeamFlowProgress,
} from "./teamFlow.ts";

const REQUEST_MAX_CHARS = 4_000;
const HISTORY_MAX_TURNS = 12;
const MODEL_CHOICES_MAX = 32;
const EVIDENCE_NOTE_MAX_CHARS = 4_000;
const EVIDENCE_STEPS_MAX = 128;

/** What one proposal request may carry, so a prompt stays bounded. */
export const TEAM_FLOW_PROPOSAL_LIMITS = {
  requestChars: REQUEST_MAX_CHARS,
  historyTurns: HISTORY_MAX_TURNS,
  modelChoices: MODEL_CHOICES_MAX,
  evidenceSteps: EVIDENCE_STEPS_MAX,
  /** Bytes of each graph the request carries, well below what a publish allows. */
  graphBytes: 120_000,
  explanationChars: 4_000,
} as const;

const RequestText = TrimmedString.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(REQUEST_MAX_CHARS),
);

/** An earlier turn of the editor chat, so a refinement reads in context. */
export const TeamFlowProposalTurn = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: TrimmedString.check(Schema.isMaxLength(REQUEST_MAX_CHARS)),
});
export type TeamFlowProposalTurn = typeof TeamFlowProposalTurn.Type;

/** A model the person can pick in the editor; a proposal may give an agent only these. */
export const TeamFlowProposalModelChoice = Schema.Struct({
  label: TrimmedString.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  modelSelection: ModelSelection,
});
export type TeamFlowProposalModelChoice = typeof TeamFlowProposalModelChoice.Type;

/** One step of a finished run, without thread, request or session ids. */
export const TeamFlowRunEvidenceStep = Schema.Struct({
  nodeId: TeamFlowKey,
  subflowPath: TeamFlowStepProgress.fields.subflowPath,
  attempt: PositiveInt,
  status: TeamFlowStepStatus,
  branch: TeamFlowStepProgress.fields.branch,
  tokens: Schema.optionalKey(NonNegativeInt),
  durationMs: Schema.optionalKey(NonNegativeInt),
  summary: TeamFlowStepProgress.fields.summary,
  error: TeamFlowStepProgress.fields.error,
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
  /** A step id of `graph` (or one of its subflows) the request is about. */
  selectedNodeId: Schema.optionalKey(TeamFlowKey),
  history: Schema.optionalKey(
    Schema.Array(TeamFlowProposalTurn).check(Schema.isMaxLength(HISTORY_MAX_TURNS)),
  ),
  /** Models the editor offers; agents of a proposal may use only these or ones already present. */
  models: Schema.optionalKey(
    Schema.Array(TeamFlowProposalModelChoice).check(Schema.isMaxLength(MODEL_CHOICES_MAX)),
  ),
  evidence: Schema.optionalKey(TeamFlowRunEvidence),
  /** Picks which providers the project allows; the assistant still reads no project files. */
  projectId: Schema.optionalKey(ProjectId),
  /** The model that answers; it is used as chosen, with no fallback. */
  modelSelection: ModelSelection,
});
export type TeamFlowProposalInput = typeof TeamFlowProposalInput.Type;

/** The answer: always an explanation, a whole proposed graph only when the assistant changes one. */
export const TeamFlowProposal = Schema.Struct({
  explanation: TrimmedString.check(Schema.isMinLength(1)),
  graph: Schema.optionalKey(TeamFlow),
});
export type TeamFlowProposal = typeof TeamFlowProposal.Type;

export const TeamFlowProposalErrorReason = Schema.Literals([
  /** Agent teams are off or managed by the organization, or the caller is not a person. */
  "forbidden",
  /** The chosen model's provider cannot answer without tools. */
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

/** The evidence of a run, ids left out. */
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
      ...(Number.isFinite(durationMs) && durationMs >= 0
        ? { durationMs: Math.round(durationMs) }
        : {}),
      ...(step.summary === undefined ? {} : { summary: step.summary }),
      ...(step.error === undefined ? {} : { error: step.error }),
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

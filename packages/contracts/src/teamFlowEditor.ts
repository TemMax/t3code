import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, ThreadId, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { TeamFlow, TeamFlowId, TeamFlowKey, TeamFlowReaderFormatVersion } from "./teamFlow.ts";
import {
  TEAM_FLOW_PROPOSAL_LIMITS,
  TeamFlowProposalModelChoice,
  TeamFlowRunEvidence,
} from "./teamFlowProposal.ts";

/**
 * What the editor chat's agent can read of the draft it is asked about. The draft lives in the
 * person's editor, so the editor sends this whenever it changes; the server keeps only the latest.
 */
export const TeamFlowEditorContext = Schema.Struct({
  /** The draft as it stands, changes the person applied included. */
  graph: TeamFlow,
  /** A proposal on the canvas the person has neither applied nor rejected. */
  proposal: Schema.optionalKey(TeamFlow),
  /** Which graph the person sees while comparing the draft with that proposal. */
  compareSide: Schema.optionalKey(Schema.Literals(["before", "after"])),
  selectedNodeId: Schema.optionalKey(TeamFlowKey),
  selectedAgentId: Schema.optionalKey(TeamFlowKey),
  selectedEdgeIndex: Schema.optionalKey(NonNegativeInt),
  subflowId: Schema.optionalKey(TeamFlowKey),
  /** Models the editor offers; agents of a proposal may use only these or ones already present. */
  models: Schema.optionalKey(
    Schema.Array(TeamFlowProposalModelChoice).check(
      Schema.isMaxLength(TEAM_FLOW_PROPOSAL_LIMITS.modelChoices),
    ),
  ),
  /** The finished run the draft was opened to review. */
  evidence: Schema.optionalKey(TeamFlowRunEvidence),
  /** What the person did with the last proposal. */
  lastDecision: Schema.optionalKey(Schema.Literals(["applied", "rejected"])),
  formatVersion: TeamFlowReaderFormatVersion,
});
export type TeamFlowEditorContext = typeof TeamFlowEditorContext.Type;

/**
 * Starts the chat of one draft: a thread in `projectId` that no thread list shows. With `teamId`
 * it becomes that saved team's chat and stays until it is ended (`teamFlows.editorEnd`) or another
 * takes its place; without, the server deletes it once no editor watches it
 * (`teamFlows.editorWatch`).
 */
export const TeamFlowEditorStartInput = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  teamId: Schema.optionalKey(TeamFlowId),
  /** The model that answers; without it, the project's default for a new thread. */
  modelSelection: Schema.optionalKey(ModelSelection),
  context: TeamFlowEditorContext,
});
export type TeamFlowEditorStartInput = typeof TeamFlowEditorStartInput.Type;

export const TeamFlowEditorSyncInput = Schema.Struct({
  threadId: ThreadId,
  /** The saved team the draft is of, once it has one: its first publish makes the chat the team's. */
  teamId: Schema.optionalKey(TeamFlowId),
  context: TeamFlowEditorContext,
});
export type TeamFlowEditorSyncInput = typeof TeamFlowEditorSyncInput.Type;

export const TeamFlowEditorWatchInput = Schema.Struct({ threadId: ThreadId });
export type TeamFlowEditorWatchInput = typeof TeamFlowEditorWatchInput.Type;

export const TeamFlowEditorChatInput = Schema.Struct({ id: TeamFlowId });
export type TeamFlowEditorChatInput = typeof TeamFlowEditorChatInput.Type;

/**
 * A saved team's chat. Without `threadId` the team has none now, and `projectId` is where its last
 * one worked.
 */
export const TeamFlowEditorChat = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  projectId: ProjectId,
});
export type TeamFlowEditorChat = typeof TeamFlowEditorChat.Type;

export const TeamFlowEditorEndInput = Schema.Struct({ threadId: ThreadId });
export type TeamFlowEditorEndInput = typeof TeamFlowEditorEndInput.Type;

export const TeamFlowEditorEvent = Schema.Union([
  /**
   * First on every watch. Without `synced` the server holds no draft for the chat, as after a
   * restart, and the editor sends it again.
   */
  Schema.Struct({ type: Schema.Literal("watching"), synced: Schema.Boolean }),
  /** A change the chat's agent proposed. Nothing is saved: the person applies it in the editor. */
  Schema.Struct({
    type: Schema.Literal("proposal"),
    /** Counts up within one server run, so an editor can tell a new proposal from a repeat. */
    sequence: PositiveInt,
    explanation: TrimmedString,
    graph: TeamFlow,
    /** The draft the proposal was checked against; the editor drops it if its draft moved on. */
    against: TeamFlow,
  }),
]);
export type TeamFlowEditorEvent = typeof TeamFlowEditorEvent.Type;

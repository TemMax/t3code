import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TEAM_FLOW_PROPOSAL_LIMITS } from "@t3tools/contracts/teamFlowProposal";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as TeamFlowEditor from "../../../agentTeams/TeamFlowEditor.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** Discovery only: the handler refuses every thread that is not an editor chat too. */
export const editorChatsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return TeamFlowEditor.isTeamEditorThread(scope?.thread?.threadId);
};

const TeamDraftTool = Tool.make("t3_team_draft", {
  description:
    "The agent team draft open in the team editor beside this chat. read: the draft as it stands now, what the person selected, and the format and rules of a change; read it before answering about the team and again before each change, since the person edits it too. propose: draw a change on the canvas for the person to apply or reject, with `summary` (one sentence on what differs) and `graph` (a JSON Patch array against the draft, or a whole team, as JSON text). simulate: walk the team on the canvas, or the one a `graph` stands for, as a run would, and get the log of every step, branch, send-back and limit; `scenario` (JSON text, its form is in what read returns) picks the path. Nothing is saved or run. A refusal says what did not fit: fix it and call again.",
  parameters: Schema.Struct({
    action: Schema.Literals(["read", "propose", "simulate"]),
    scenario: Schema.optional(Schema.String.check(Schema.isMaxLength(8000))),
    summary: Schema.optional(
      Schema.String.check(Schema.isMaxLength(TEAM_FLOW_PROPOSAL_LIMITS.explanationChars)),
    ),
    graph: Schema.optional(
      Schema.String.check(Schema.isMaxLength(TEAM_FLOW_PROPOSAL_LIMITS.graphBytes)),
    ),
  }),
  success: Schema.Struct({
    draft: Schema.optional(Schema.String),
    result: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    TeamFlowEditor.TeamFlowEditorDrafts,
    ProviderRegistry.ProviderRegistry,
  ],
})
  .annotate(Tool.Title, "Team draft")
  // It changes only what the editor shows, so a read-only or plan-mode agent can still propose.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, editorChatsOnly);

export const TeamEditorToolkit = Toolkit.make(TeamDraftTool);

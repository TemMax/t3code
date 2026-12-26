import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { type TeamFlowAgent, parseTeamFlowPick } from "@t3tools/contracts/teamFlow";

import { continuesEarlierWork } from "./agentTeam.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";

export interface AcceptedTeamFlow {
  readonly pick: string;
  readonly id: string;
  readonly version: number;
}

/**
 * The flow a starting run executes: its message was accepted with a flow pick that no named team
 * shares. It holds whatever the settings now say, so a run accepted as a flow never turns into an
 * ordinary chat turn; the runtime refuses it instead. Wakes, continuations and slash commands are
 * not new requests and stay ordinary turns.
 */
export function acceptedTeamFlow(input: {
  readonly run: Pick<
    OrchestrationV2Run,
    | "startedAt"
    | "teamFlowRun"
    | "restartContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
    | "manualContinuationOfRunId"
  >;
  readonly message: Pick<
    OrchestrationV2ConversationMessage,
    "agentTeamId" | "role" | "text" | "creationSource" | "delegatedCompletion" | "notification"
  >;
  readonly teams: ReadonlyArray<Pick<AgentTeam, "id">>;
}): AcceptedTeamFlow | undefined {
  const { run, message } = input;
  if (run.teamFlowRun !== undefined || run.startedAt !== null) return undefined;
  const pick = message.agentTeamId;
  const parsed = parseTeamFlowPick(pick);
  if (pick === undefined || parsed === undefined) return undefined;
  if (input.teams.some((team) => team.id === pick)) return undefined;
  if (continuesEarlierWork(run, message) || isSlashCommandMessage(message)) return undefined;
  return { pick, ...parsed };
}

export {
  parseTeamFlowStepOrigin,
  TEAM_FLOW_WORKFLOW,
  teamFlowStepOrigin,
} from "@t3tools/contracts/orchestrationV2";

/** What a step's agent is told privately: its instructions from the pinned graph. */
export function teamFlowMemberContext(
  agent: Pick<TeamFlowAgent, "name" | "instructions"> | undefined,
): string {
  const instructions = agent?.instructions?.trim();
  if (agent === undefined || instructions === undefined || instructions === "") return "";
  return [
    "<agent_team_member>",
    `The user's instructions for you as ${JSON.stringify(agent.name)} in a team flow:`,
    instructions,
    "</agent_team_member>",
  ].join("\n");
}

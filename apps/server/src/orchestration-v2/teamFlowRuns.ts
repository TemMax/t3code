import {
  type AgentTeam,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type TeamFlowAgent,
  parseTeamFlowPick,
} from "@t3tools/contracts";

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

/** The workflow name a team flow step's thread carries in its `workflowRun`. */
export const TEAM_FLOW_WORKFLOW = "team-flow";

/** `workflowRun.step` of a step's thread: the parent thread and the agent the thread runs. */
export const teamFlowStepOrigin = (parentThreadId: string, agentId: string) =>
  `${parentThreadId}|${agentId}`;

export function parseTeamFlowStepOrigin(
  step: string,
): { readonly parentThreadId: string; readonly agentId: string } | undefined {
  const at = step.lastIndexOf("|");
  if (at <= 0 || at === step.length - 1) return undefined;
  return { parentThreadId: step.slice(0, at), agentId: step.slice(at + 1) };
}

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

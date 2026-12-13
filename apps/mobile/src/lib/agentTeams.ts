import type { AgentTeam, ModelSelection, ProjectId, ServerConfig } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../i18n/messages";
import { isModelSelectionUnavailable, resolveSelectableModelSelection } from "./modelOptions";

export const AUTO_AGENT_TEAM_ID = "auto";
export const SOLO_AGENT_TEAM_ID = "solo";

export type AgentTeamChoice =
  | { readonly kind: "auto" }
  | { readonly kind: "solo" }
  | { readonly kind: "team"; readonly team: AgentTeam }
  /** The thread names a team its environment no longer has. */
  | { readonly kind: "missing" };

/** Whether the server keeps teams and its environment has them turned on. */
export function offersAgentTeams(config: ServerConfig | null | undefined): config is ServerConfig {
  return (
    config?.environment.capabilities.agentTeams === true &&
    config.settings.enableAgentTeams === true
  );
}

export function resolveAgentTeamChoice(
  teams: ReadonlyArray<AgentTeam>,
  agentTeamId: string | undefined,
): AgentTeamChoice {
  if (agentTeamId === undefined || agentTeamId === AUTO_AGENT_TEAM_ID) return { kind: "auto" };
  if (agentTeamId === SOLO_AGENT_TEAM_ID) return { kind: "solo" };
  const team = teams.find((candidate) => candidate.id === agentTeamId);
  return team ? { kind: "team", team } : { kind: "missing" };
}

/**
 * Why a message cannot go out with this choice; it never falls back to another on its own. With
 * teams turned off every message runs as Auto, so a saved choice blocks nothing.
 */
export function agentTeamBlockReason(
  config: ServerConfig | null | undefined,
  agentTeamId: string | undefined,
  resolve: MessageResolver = m,
): string | null {
  if (!config || agentTeamId === undefined || agentTeamId === AUTO_AGENT_TEAM_ID) return null;
  // An older server drops the choice, so the turn would quietly run without it.
  if (config.environment.capabilities.agentTeams !== true) {
    return resolve(
      msg(
        "This environment's T3 Code doesn't support agent teams. Update it, or switch the team to Auto.",
      ),
    );
  }
  if (!offersAgentTeams(config)) return null;
  return resolveAgentTeamChoice(config.settings.agentTeams, agentTeamId).kind === "missing"
    ? resolve(
        msg("This thread's agent team isn't on this environment. Pick another team, or Auto."),
      )
    : null;
}

function isTeamModelUnavailable(
  config: ServerConfig,
  selection: ModelSelection,
  projectId: ProjectId | null,
): boolean {
  return (
    isModelSelectionUnavailable(config, selection, projectId) ||
    resolveSelectableModelSelection(config, selection, projectId) === null
  );
}

export interface AgentTeamAvailability {
  /** Why picking the team cannot apply its lead's model; `null` when it can. */
  readonly leadProblem: "unavailable" | "other-provider" | null;
  readonly unavailableMembers: ReadonlyArray<string>;
}

export function agentTeamAvailability(
  config: ServerConfig,
  team: AgentTeam,
  input: {
    readonly projectId: ProjectId | null;
    /** Set when the thread cannot leave its provider instance. */
    readonly lockedProviderInstanceId: string | undefined;
  },
): AgentTeamAvailability {
  const { lead } = team;
  return {
    leadProblem:
      lead === undefined
        ? null
        : isTeamModelUnavailable(config, lead, input.projectId)
          ? "unavailable"
          : input.lockedProviderInstanceId !== undefined &&
              lead.instanceId !== input.lockedProviderInstanceId
            ? "other-provider"
            : null,
    unavailableMembers: team.members
      .filter((member) => isTeamModelUnavailable(config, member.modelSelection, input.projectId))
      .map((member) => member.name),
  };
}

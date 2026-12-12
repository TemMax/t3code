import type { AgentTeam, ServerConfig } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../i18n/messages.ts";

export const AUTO_AGENT_TEAM_ID = "auto";
export const SOLO_AGENT_TEAM_ID = "solo";

export type AgentTeamChoice =
  | { readonly kind: "auto" }
  | { readonly kind: "solo" }
  | { readonly kind: "team"; readonly team: AgentTeam }
  /** The thread names a team its environment no longer has. */
  | { readonly kind: "missing" };

export function offersAgentTeams(config: ServerConfig | null): config is ServerConfig {
  return config?.environment.capabilities.agentTeams === true;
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

/** Why a message cannot go out with this choice; it never falls back to another on its own. */
export function agentTeamBlockReason(
  config: ServerConfig | null,
  agentTeamId: string | undefined,
  resolve: MessageResolver = m,
): string | null {
  if (!config || agentTeamId === undefined || agentTeamId === AUTO_AGENT_TEAM_ID) return null;
  // An older server drops the choice, so the turn would quietly run without it.
  if (!offersAgentTeams(config)) {
    return resolve(
      msg(
        "This environment's T3 Code doesn't support agent teams. Update it, or switch the team to Auto.",
      ),
    );
  }
  return resolveAgentTeamChoice(config.settings.agentTeams, agentTeamId).kind === "missing"
    ? resolve(
        msg("This thread's agent team isn't on this environment. Pick another team, or Auto."),
      )
    : null;
}

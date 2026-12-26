import {
  latestTeamFlowPick,
  pickableTeamFlows,
  teamFlowPickStatus,
  type TeamFlowPickStatus,
} from "@t3tools/client-runtime/team-flows";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TeamFlowSummary } from "@t3tools/contracts/teamFlow";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import { isModelSelectionUnavailable, resolveSelectableModelSelection } from "./modelOptions";

export const AUTO_AGENT_TEAM_ID = "auto";
export const SOLO_AGENT_TEAM_ID = "solo";

export type AgentTeamChoice =
  | { readonly kind: "auto" }
  | { readonly kind: "solo" }
  | { readonly kind: "team"; readonly team: AgentTeam }
  /** A pinned version of a versioned team; it stays on that version until the person updates it. */
  | { readonly kind: "flow"; readonly pick: string; readonly status: TeamFlowPickStatus }
  /** The thread names a team its environment no longer has. */
  | { readonly kind: "missing" };

/** Whether the server keeps teams and its environment has them turned on. */
export function offersAgentTeams(config: ServerConfig | null | undefined): config is ServerConfig {
  return (
    config?.environment.capabilities.agentTeams === true &&
    config.settings.enableAgentTeams === true
  );
}

/** Whether the environment also lists versioned teams, which a thread picks by version. */
export function offersTeamFlows(config: ServerConfig | null | undefined): config is ServerConfig {
  return offersAgentTeams(config) && config.environment.capabilities.teamFlows === true;
}

/**
 * A named team with the exact id wins over a version pick, so an id saved before versioned teams
 * keeps its meaning. Without a catalog a pick still resolves, with no summary.
 */
export function resolveAgentTeamChoice(
  teams: ReadonlyArray<AgentTeam>,
  agentTeamId: string | undefined,
  catalog: ReadonlyArray<TeamFlowSummary> = [],
): AgentTeamChoice {
  if (agentTeamId === undefined || agentTeamId === AUTO_AGENT_TEAM_ID) return { kind: "auto" };
  if (agentTeamId === SOLO_AGENT_TEAM_ID) return { kind: "solo" };
  const team = teams.find((candidate) => candidate.id === agentTeamId);
  if (team) return { kind: "team", team };
  const status = teamFlowPickStatus(agentTeamId, catalog);
  return status === undefined ? { kind: "missing" } : { kind: "flow", pick: agentTeamId, status };
}

/** Versioned teams a thread may pick now, each at its latest version, beside the named teams. */
export function pickableTeamFlowChoices(
  teams: ReadonlyArray<AgentTeam>,
  catalog: ReadonlyArray<TeamFlowSummary>,
): ReadonlyArray<{ readonly pick: string; readonly summary: TeamFlowSummary }> {
  return pickableTeamFlows(catalog).flatMap((summary) => {
    const pick = latestTeamFlowPick(summary);
    // A named team that holds this id would win, so the row could never pick the version.
    return teams.some((team) => team.id === pick) ? [] : [{ pick, summary }];
  });
}

/**
 * Why a message cannot go out with this choice; it never falls back to another on its own. With
 * teams turned off every message runs as Auto, so a saved choice blocks nothing.
 */
export function agentTeamBlockReason(
  config: ServerConfig | null | undefined,
  agentTeamId: string | undefined,
  resolve: MessageResolver = mSource,
  /** The environment's versioned teams, once loaded. */
  catalog?: ReadonlyArray<TeamFlowSummary>,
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
  const missing = msg(
    "This thread's agent team isn't on this environment. Pick another team, or Auto.",
  );
  const choice = resolveAgentTeamChoice(config.settings.agentTeams, agentTeamId, catalog);
  if (choice.kind === "missing") return resolve(missing);
  if (choice.kind !== "flow") return null;
  // A server without versioned teams would take the pick for a named team it lacks.
  if (config.environment.capabilities.teamFlows !== true) {
    return resolve(
      msg(
        "This environment's T3 Code doesn't support versioned agent teams. Update it, or pick another team.",
      ),
    );
  }
  // The server refuses a version it lacks; while the catalog loads it decides alone.
  return catalog !== undefined && choice.status.summary === undefined ? resolve(missing) : null;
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
  team: Pick<AgentTeam, "lead" | "members">,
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

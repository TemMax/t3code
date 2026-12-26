import { teamFlowPickStatus, type TeamFlowPickStatus } from "@t3tools/client-runtime/team-flows";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestratorMcpTaskRole } from "@t3tools/contracts/agentTeam";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { parseTeamFlowPick, type TeamFlowSummary } from "@t3tools/contracts/teamFlow";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import type { ModelEsque } from "./components/chat/providerIconUtils";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "./providerInstances";
import { isRuntimeModelDefaultAlias } from "./providerModels";

export const AUTO_AGENT_TEAM_ID = "auto";
export const SOLO_AGENT_TEAM_ID = "solo";

/** Menu and editor order. */
export const AGENT_TEAM_ROLES: ReadonlyArray<OrchestratorMcpTaskRole> = [
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "advisor",
  "general",
];

export const AGENT_TEAM_ROLE_COPY: Readonly<
  Record<
    OrchestratorMcpTaskRole,
    { readonly label: string | Msg; readonly description: string; readonly memberName: string }
  >
> = {
  implementation: {
    label: msg({ context: "agent team role" })`Implementation`,
    description: msg("Writes and changes code."),
    memberName: msg("Implementer"),
  },
  research: {
    label: msg({ context: "agent team role" })`Research`,
    description: msg("Finds and reads what a task needs."),
    memberName: msg("Researcher"),
  },
  review: {
    label: msg({ context: "agent team role" })`Review`,
    description: msg("Checks finished work for mistakes."),
    memberName: msg("Reviewer"),
  },
  design: {
    label: msg({ context: "agent team role" })`Design`,
    description: msg("Shapes the interface and how it feels to use."),
    memberName: msg("Designer"),
  },
  test: {
    label: msg({ context: "agent team role" })`Testing`,
    description: msg("Runs the result and proves it works."),
    memberName: msg("Tester"),
  },
  advisor: {
    label: msg({ context: "agent team role" })`Advisor`,
    description: msg("Weighs options, flags risks and recommends a path."),
    memberName: msg("Advisor"),
  },
  general: {
    label: msg({ context: "agent team role" })`General`,
    description: msg("Takes anything the other roles don't cover."),
    memberName: msg("Generalist"),
  },
};

type AgentTeamsConfig = Pick<ServerConfig, "environment" | "settings">;

/** The server keeps teams, and this environment has them turned on. */
export function agentTeamsEnabled(config: AgentTeamsConfig | null | undefined): boolean {
  return (
    config?.environment.capabilities.agentTeams === true &&
    config.settings.enableAgentTeams === true
  );
}

export type AgentTeamChoice =
  | { readonly kind: "auto" }
  | { readonly kind: "solo" }
  | { readonly kind: "team"; readonly team: AgentTeam }
  /** A published version of a team graph. It stays on that version until the person updates it. */
  | { readonly kind: "flow"; readonly pick: string; readonly status: TeamFlowPickStatus }
  /** The environment's settings haven't loaded, so nothing is known to be missing. */
  | { readonly kind: "unknown" }
  /** Teams are off here. The saved choice waits unused until they are on again. */
  | { readonly kind: "off" }
  | {
      readonly kind: "unavailable";
      /** `flows-unsupported`: the server keeps named teams but not versioned ones. */
      readonly reason: "deleted" | "unsupported" | "flows-unsupported";
    };

/** The environment keeps versioned team graphs, and teams are on. */
export function teamFlowsEnabled(config: AgentTeamsConfig | null | undefined): boolean {
  return agentTeamsEnabled(config) && config?.environment.capabilities.teamFlows === true;
}

/**
 * What a thread's `agentTeamId` stands for on its environment. Never swaps in another choice.
 * A named team with the exact id wins over a version pick. `catalog` is undefined until the
 * environment's versioned teams load; until then a pick resolves without its summary.
 */
export function resolveAgentTeamChoice(
  agentTeamId: string | undefined,
  config: AgentTeamsConfig | null,
  catalog?: ReadonlyArray<TeamFlowSummary>,
): AgentTeamChoice {
  if (agentTeamId === undefined || agentTeamId === AUTO_AGENT_TEAM_ID) return { kind: "auto" };
  if (config === null) return { kind: "unknown" };
  // An older server drops the field, so the turn would quietly run without the team.
  if (config.environment.capabilities.agentTeams !== true) {
    return { kind: "unavailable", reason: "unsupported" };
  }
  if (!agentTeamsEnabled(config)) return { kind: "off" };
  if (agentTeamId === SOLO_AGENT_TEAM_ID) return { kind: "solo" };
  const team = config.settings.agentTeams.find((candidate) => candidate.id === agentTeamId);
  if (team) return { kind: "team", team };
  if (parseTeamFlowPick(agentTeamId) === undefined)
    return { kind: "unavailable", reason: "deleted" };
  // Such a server would take the pick for a named team it lacks.
  if (config.environment.capabilities.teamFlows !== true) {
    return { kind: "unavailable", reason: "flows-unsupported" };
  }
  const status = teamFlowPickStatus(agentTeamId, catalog ?? []);
  if (status === undefined || (catalog !== undefined && status.summary === undefined)) {
    return { kind: "unavailable", reason: "deleted" };
  }
  return { kind: "flow", pick: agentTeamId, status };
}

/** Why a message can't go out with this choice, or null when it can. */
export function agentTeamSendBlockReason(
  choice: AgentTeamChoice,
  resolve: MessageResolver = mSource,
): string | null {
  if (choice.kind !== "unavailable") return null;
  if (choice.reason === "flows-unsupported") {
    return resolve(
      msg(
        "This environment's T3 Code doesn't support versioned agent teams. Update it, or pick another team.",
      ),
    );
  }
  return choice.reason === "deleted"
    ? resolve(
        msg("This thread's agent team isn't on this environment. Pick another team, or Auto."),
      )
    : resolve(
        msg(
          "This environment's T3 Code doesn't support agent teams. Update it, or switch the team to Auto.",
        ),
      );
}

export type AgentTeamModelProblem = "provider" | "model";

/**
 * Whether a team's saved model can run now. `hiddenModels` says how to read a model the user hid
 * from the pickers: a member still runs on it, while the composer can't show it for a lead.
 */
export function agentTeamModelProblem(
  selection: ModelSelection,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>,
  hiddenModels: "usable" | "unusable",
): AgentTeamModelProblem | null {
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  if (!entry || !isProviderInstancePickerReady(entry)) return "provider";
  if (isRuntimeModelDefaultAlias(entry.driverKind, selection.model)) return null;
  const options = modelOptionsByInstance.get(selection.instanceId) ?? [];
  const slug = resolveSelectableModel(entry.driverKind, selection.model, options);
  if (options.some((option) => option.slug === slug && !option.isUnavailable)) return null;
  return hiddenModels === "usable" &&
    resolveSelectableModel(entry.driverKind, selection.model, entry.models) !== null
    ? null
    : "model";
}

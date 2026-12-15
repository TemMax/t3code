import { useAtomValue } from "@effect/atom-react";
import {
  ProviderDriverKind,
  type EnvironmentId,
  type ModelSelection,
  type TeamFlow,
} from "@t3tools/contracts";

import { agentTeamModelProblem } from "../../agentTeams";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";

/** Providers whose models the server lets answer the team editor: they can answer without tools. */
export const TEAM_FLOW_EDITOR_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
];

/** Names models as the pickers do and tells which of a graph's models can't run here now. */
export function useTeamFlowModels(environmentId: EnvironmentId) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const describe = (selection: ModelSelection) => {
    const options = getCustomModelOptionsByInstance(
      settings,
      providers,
      selection.instanceId,
      selection.model,
    );
    const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
    const option = options
      .get(selection.instanceId)
      ?.find((candidate) => candidate.slug === selection.model);
    return {
      name: option ? getTriggerDisplayModelName(option, entry?.driverKind) : selection.model,
      unavailable: agentTeamModelProblem(selection, entries, options, "usable") !== null,
    };
  };
  /** Agents whose model this environment can't run, which publishing refuses. */
  const unavailableAgents = (graph: TeamFlow) =>
    graph.agents.filter((agent) => describe(agent.modelSelection).unavailable);
  /** A model to start a new agent on; the person can change it before anything runs. */
  const defaultModel = () => scheduledTaskDefaultModel(settings, null, entries);
  /** A ready model for the editor assistant, from a provider that can answer it. */
  const editorModel = () =>
    scheduledTaskDefaultModel(
      settings,
      null,
      entries.filter((entry) => TEAM_FLOW_EDITOR_DRIVERS.includes(entry.driverKind)),
    );
  /** The ready model a file's hint names, for the person to confirm or change on import. */
  const matchHint = (model: string): ModelSelection | null => {
    for (const entry of entries) {
      if (entry.models.some((candidate) => candidate.slug === model))
        return { instanceId: entry.instanceId, model };
    }
    return null;
  };
  return { describe, unavailableAgents, defaultModel, editorModel, matchHint, entries };
}

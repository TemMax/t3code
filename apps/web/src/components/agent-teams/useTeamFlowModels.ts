import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  isTextOnlyTeamFlowAgent,
  TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION,
  TEAM_FLOW_FILE_LEAN_FORMAT_VERSION,
  TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
  TEAM_FLOW_FILE_FORMAT_VERSION,
  type TeamFlow,
} from "@t3tools/contracts/teamFlow";

import { agentTeamModelProblem } from "../../agentTeams";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";

/** Providers whose models can run a text-only agent: they can answer without tools. */
export const TEAM_FLOW_EDITOR_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
];

/**
 * Whether the environment keeps and runs text-only agents, scripts and source steps. An older
 * server would drop them on save, so the editor neither offers nor saves them there.
 */
export function useTeamFlowExecutionSupported(environmentId: EnvironmentId): boolean {
  return (
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .teamFlowExecution === true
  );
}

/** The newest team format the environment keeps and runs; `teamFlowReadableAt` tests a graph on it. */
export function useTeamFlowFormat(environmentId: EnvironmentId): number {
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  if (capabilities?.teamFlowLean === true) return TEAM_FLOW_FILE_LEAN_FORMAT_VERSION;
  if (capabilities?.teamFlowControl === true) return TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION;
  return capabilities?.teamFlowExecution === true
    ? TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION
    : TEAM_FLOW_FILE_FORMAT_VERSION;
}

/** Names models as the pickers do and tells which of a graph's models can't run here now. */
export function useTeamFlowModels(environmentId: EnvironmentId) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const managedPolicy = useManagedPolicy(environmentId);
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
  /** Whether the model's provider can answer without tools, as a text-only agent must. */
  const textCapable = (selection: ModelSelection) => {
    const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
    return entry !== undefined && TEAM_FLOW_EDITOR_DRIVERS.includes(entry.driverKind);
  };
  /** Whether the model runs on the Claude driver, the only one with a lean session. */
  const isClaude = (selection: ModelSelection) =>
    entries.find((candidate) => candidate.instanceId === selection.instanceId)?.driverKind ===
    "claudeAgent";
  /** Text-only agents on a provider that can't answer without tools, which publishing refuses. */
  const textUnsupportedAgents = (graph: TeamFlow) =>
    graph.agents.filter(
      (agent) => isTextOnlyTeamFlowAgent(agent) && !textCapable(agent.modelSelection),
    );
  /** Agents whose model this environment can't run, which publishing refuses. */
  const unavailableAgents = (graph: TeamFlow) =>
    graph.agents.filter((agent) => describe(agent.modelSelection).unavailable);
  /** A model to start a new agent on; the person can change it before anything runs. */
  const defaultModel = () =>
    scheduledTaskDefaultModel({ settings, providers, managedPolicy }, null);
  /** The ready model a file's hint names, for the person to confirm or change on import. */
  const matchHint = (model: string): ModelSelection | null => {
    for (const entry of entries) {
      if (entry.models.some((candidate) => candidate.slug === model))
        return { instanceId: entry.instanceId, model };
    }
    return null;
  };
  return {
    describe,
    unavailableAgents,
    textCapable,
    isClaude,
    textUnsupportedAgents,
    defaultModel,
    matchHint,
    entries,
  };
}

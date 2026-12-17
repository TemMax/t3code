import {
  TEAM_FLOW_PROPOSAL_LIMITS,
  TeamFlowProposalError,
  type EnvironmentId,
  type ModelSelection,
  type TeamFlowProposalInput,
  type TeamFlowProposalModelChoice,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";

import { isProviderInstancePickerReady } from "../../providerInstances";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { TeamFlowProposeHandler } from "./TeamFlowChat";
import { useTeamFlowModels } from "./useTeamFlowModels";

const isProposalError = Schema.is(TeamFlowProposalError);

const sameModel = (a: ModelSelection, b: ModelSelection) =>
  a.instanceId === b.instanceId && a.model === b.model;

/**
 * The editor chat's assistant: the environment's `teamFlows.propose`, answered by the model the
 * person picked. It saves nothing; the chat shows what comes back for the person to apply.
 */
export function useTeamFlowProposer(environmentId: EnvironmentId): TeamFlowProposeHandler {
  const m = useMessages();
  const models = useTeamFlowModels(environmentId);
  const propose = useAtomCommand(serverEnvironment.proposeTeamFlow, { reportFailure: false });
  return async (request) => {
    // The graph's own models first, exactly as saved; then what this environment can run.
    const choices: TeamFlowProposalModelChoice[] = [];
    const offer = (modelSelection: ModelSelection) => {
      if (choices.length >= TEAM_FLOW_PROPOSAL_LIMITS.modelChoices) return;
      if (choices.some((choice) => sameModel(choice.modelSelection, modelSelection))) return;
      const label = models.describe(modelSelection).name.trim().slice(0, 80);
      choices.push({ label: label === "" ? modelSelection.model : label, modelSelection });
    };
    for (const agent of request.graph.agents) {
      if (!models.describe(agent.modelSelection).unavailable) offer(agent.modelSelection);
    }
    for (const entry of models.entries) {
      if (!isProviderInstancePickerReady(entry)) continue;
      for (const model of entry.models) offer({ instanceId: entry.instanceId, model: model.slug });
    }
    const history = request.history.slice(-TEAM_FLOW_PROPOSAL_LIMITS.historyTurns).map((turn) => ({
      ...turn,
      text: turn.text.slice(0, TEAM_FLOW_PROPOSAL_LIMITS.requestChars),
    }));
    const input: TeamFlowProposalInput = {
      request: request.request.slice(0, TEAM_FLOW_PROPOSAL_LIMITS.requestChars),
      graph: request.graph,
      ...(request.images?.length ? { images: request.images } : {}),
      ...(request.proposal === undefined ? {} : { proposal: request.proposal }),
      ...(request.compareSide === undefined ? {} : { compareSide: request.compareSide }),
      ...(request.selectedAgentId === undefined
        ? {}
        : { selectedAgentId: request.selectedAgentId }),
      ...(request.selectedEdgeIndex === undefined
        ? {}
        : { selectedEdgeIndex: request.selectedEdgeIndex }),
      ...(request.selectedNodeId === undefined ? {} : { selectedNodeId: request.selectedNodeId }),
      ...(request.subflowId === undefined ? {} : { subflowId: request.subflowId }),
      ...(history.length === 0 ? {} : { history }),
      ...(choices.length === 0 ? {} : { models: choices }),
      ...(request.evidence === undefined ? {} : { evidence: request.evidence }),
      ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
      modelSelection: request.modelSelection,
    };
    const result = await propose({ environmentId, input }, { signal: request.signal });
    if (result._tag === "Success") return result.value;
    const error = Option.getOrNull(Cause.findErrorOption(result.cause));
    // The server's own words name the provider or the step that was wrong.
    throw new Error(
      isProposalError(error) ? error.detail : formatEnvironmentQueryError(result.cause, m),
    );
  };
}

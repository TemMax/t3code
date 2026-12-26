import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { TeamFlow } from "@t3tools/contracts/teamFlow";
import {
  TEAM_FLOW_PROPOSAL_LIMITS,
  TeamFlowProposalError,
  type TeamFlowProposalModelChoice,
} from "@t3tools/contracts/teamFlowProposal";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";

import { isProviderInstancePickerReady } from "../../providerInstances";
import { formatEnvironmentQueryError } from "../../state/query";
import { useTeamFlowModels } from "./useTeamFlowModels";

const isProposalError = Schema.is(TeamFlowProposalError);

/** Why a team editor request failed: the server's own words name the provider or step at fault. */
export function teamFlowFailureText(
  cause: Cause.Cause<unknown>,
  m: ReturnType<typeof useMessages>,
): string {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  return isProposalError(error) ? error.detail : formatEnvironmentQueryError(cause, m);
}

const sameModel = (a: ModelSelection, b: ModelSelection) =>
  a.instanceId === b.instanceId && a.model === b.model;

/** The models a proposal may give `graph`'s agents: its own first, then what can run here. */
export function useTeamFlowModelChoices(environmentId: EnvironmentId) {
  const models = useTeamFlowModels(environmentId);
  return (graph: TeamFlow): TeamFlowProposalModelChoice[] => {
    // The graph's own models first, exactly as saved; then what this environment can run.
    const choices: TeamFlowProposalModelChoice[] = [];
    const offer = (modelSelection: ModelSelection) => {
      if (choices.length >= TEAM_FLOW_PROPOSAL_LIMITS.modelChoices) return;
      if (choices.some((choice) => sameModel(choice.modelSelection, modelSelection))) return;
      const label = models.describe(modelSelection).name.trim().slice(0, 80);
      choices.push({ label: label === "" ? modelSelection.model : label, modelSelection });
    };
    for (const agent of graph.agents) {
      if (!models.describe(agent.modelSelection).unavailable) offer(agent.modelSelection);
    }
    for (const entry of models.entries) {
      if (!isProviderInstancePickerReady(entry)) continue;
      for (const model of entry.models) offer({ instanceId: entry.instanceId, model: model.slug });
    }
    return choices;
  };
}

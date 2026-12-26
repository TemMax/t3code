import { RegistryContext } from "@effect/atom-react";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamFlowSummary } from "@t3tools/contracts/teamFlow";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useGT, useMessages } from "gt-react";
import { useContext } from "react";

import { AGENT_TEAM_ROLE_COPY } from "../../agentTeams";
import { serverEnvironment } from "../../state/server";
import {
  blankTeamFlow,
  draftOfTemplate,
  teamFlowOfAgentTeam,
  teamOfDraft,
} from "../settings/agentTeamForm.logic";
import type { AgentTeamTemplate } from "../settings/agentTeamTemplates";
import { toastManager } from "../ui/toast";
import { createUnpublishedDraft, ensurePublishedDraft, openTeamFlowStudio } from "./teamFlowDrafts";
import { useTeamFlowModels } from "./useTeamFlowModels";

export function useOpenTeamGraph(environmentId: EnvironmentId) {
  const registry = useContext(RegistryContext);
  const models = useTeamFlowModels(environmentId);
  const gt = useGT();
  const m = useMessages();
  const labels = {
    lead: gt({ context: "the agent that runs a team" })`Lead`,
    start: gt({ context: "the first step of a team graph" })`Message`,
    work: gt`Work on it`,
    output: gt({ context: "a team graph's last step" })`Answer`,
  };
  return async (source?: AgentTeam | AgentTeamTemplate | TeamFlowSummary) => {
    if (source && "version" in source) {
      const result = await Effect.runPromiseExit(
        AtomRegistry.getResult(
          registry,
          serverEnvironment.teamFlowVersion({
            environmentId,
            input: { id: source.id, version: source.version },
          }),
          { suspendOnWaiting: true },
        ),
      );
      if (Exit.isFailure(result)) {
        toastManager.add({ type: "error", title: gt`Couldn't open ${{ team: source.name }}` });
        return false;
      }
      openTeamFlowStudio(ensurePublishedDraft(environmentId, result.value));
      return true;
    }
    if (!source) {
      const blank = blankTeamFlow(gt`New team`, models.defaultModel(), labels);
      openTeamFlowStudio(createUnpublishedDraft(environmentId, blank, "blank"));
      return true;
    }
    const saved = "description" in source ? undefined : source;
    const lead = saved?.lead ?? models.defaultModel() ?? saved?.members[0]?.modelSelection;
    if (!lead) {
      toastManager.add({ type: "error", title: gt`Choose a model for each agent.` });
      return false;
    }
    if (!("description" in source)) {
      // The composer's strategy shortcut is opt-in. Assigning it to the lead would run it on every step.
      const { strategySkill: _skill, ...team } = source;
      const graph = teamFlowOfAgentTeam(team, lead, labels);
      openTeamFlowStudio(createUnpublishedDraft(environmentId, graph, source));
      return true;
    }
    const draft = draftOfTemplate(
      source,
      models.entries,
      (role) => m(AGENT_TEAM_ROLE_COPY[role].memberName),
      m,
    );
    const team = teamOfDraft({
      ...draft,
      members: draft.members.map((member) => ({
        ...member,
        modelSelection: member.modelSelection ?? lead,
      })),
    });
    if (!team) {
      toastManager.add({ type: "error", title: gt`Choose a model for each agent.` });
      return false;
    }
    openTeamFlowStudio(
      createUnpublishedDraft(environmentId, teamFlowOfAgentTeam(team, lead, labels)),
    );
    return true;
  };
}

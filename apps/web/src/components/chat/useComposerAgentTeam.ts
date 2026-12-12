import { useAtomValue } from "@effect/atom-react";
import type {
  AgentTeam,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import {
  agentTeamModelProblem,
  agentTeamSendBlockReason,
  AUTO_AGENT_TEAM_ID,
  resolveAgentTeamChoice,
  type AgentTeamChoice,
} from "../../agentTeams";
import {
  opensWithTeamSkill,
  teamSkillProblem,
  teamSkillProblemText,
  withoutTeamSkill,
  withTeamSkill,
  type TeamSkillContext,
} from "../../agentTeamSkill";
import {
  composerTargetKey,
  composerTeamSkillOf,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import type { ChatComposerProps } from "./ChatComposer";
import { cancelHeldComposerSend } from "./preparingComposerImages";

export interface ComposerAgentTeamOption {
  readonly team: AgentTeam;
  /** Why this team can't be picked here. */
  readonly disabledReason: string | null;
  /** It can be picked, but part of it can't run now. */
  readonly warning: string | null;
}

/** The skill the chosen team offers. It runs only in a message the user adds it to. */
export interface ComposerTeamSkill {
  readonly name: string;
  /** The message already opens with it. */
  readonly added: boolean;
  /** Why it can't run now, so it can't be added. */
  readonly blockReason: string | null;
  readonly onToggle: () => void;
}

export interface ComposerAgentTeam {
  readonly environmentId: EnvironmentId;
  readonly selectedId: string;
  readonly choice: AgentTeamChoice;
  /** False on an older server, where only going back to Auto makes sense. */
  readonly supported: boolean;
  readonly options: ReadonlyArray<ComposerAgentTeamOption>;
  /** Null when the choice offers none, or the environment's server doesn't keep them. */
  readonly skill: ComposerTeamSkill | null;
  readonly disabled: boolean;
  readonly onSelect: (agentTeamId: string) => void;
}

/**
 * The team the next message runs with. A pick waits in the thread's own draft, so it never
 * reaches another thread or a message already sent.
 */
export function useComposerAgentTeam(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  /** What the server holds for the thread. */
  readonly threadAgentTeamId: string | undefined;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey: string | null;
  readonly getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
  readonly onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  readonly onMultipleModelSelectionsChange: ChatComposerProps["onMultipleModelSelectionsChange"];
  readonly skillContext: TeamSkillContext;
  readonly onPromptEdit: (edit: (prompt: string) => string) => void;
  readonly disabled: boolean;
}): ComposerAgentTeam | null {
  const {
    environmentId,
    composerDraftTarget,
    providerInstanceEntries,
    modelOptionsByInstance,
    lockedProvider,
    lockedContinuationGroupKey,
    getModelDisabledReason,
    skillContext,
  } = input;
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const pendingId = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.agentTeamId,
  );
  const selectedId = pendingId ?? input.threadAgentTeamId ?? AUTO_AGENT_TEAM_ID;
  const choice = resolveAgentTeamChoice(selectedId, config);
  const supported = config?.environment.capabilities.agentTeams === true;
  const skillName =
    choice.kind === "team" && config?.environment.capabilities.agentTeamStrategies === true
      ? choice.team.strategySkill
      : undefined;
  // Read here, so the team controls don't render again on every keystroke.
  const skillAdded = useComposerDraftStore(
    (store) =>
      skillName !== undefined &&
      opensWithTeamSkill(store.getComposerDraft(composerDraftTarget)?.prompt ?? "", skillName),
  );

  const leadBlockReason = (team: AgentTeam): string | null => {
    const { lead } = team;
    if (lead === undefined) return null;
    const problem = agentTeamModelProblem(
      lead,
      providerInstanceEntries,
      modelOptionsByInstance,
      "unusable",
    );
    if (problem === "provider") return m(msg("The lead's provider isn't ready."));
    if (problem === "model") return m(msg("The lead's model isn't available."));
    const entry = providerInstanceEntries.find(
      (candidate) => candidate.instanceId === lead.instanceId,
    );
    const locked =
      lockedProvider !== null &&
      (entry?.driverKind !== lockedProvider ||
        (lockedContinuationGroupKey !== null &&
          entry.continuationGroupKey !== undefined &&
          entry.continuationGroupKey !== lockedContinuationGroupKey));
    return (
      getModelDisabledReason(lead.instanceId, lead.model) ??
      (locked ? m(msg("This thread can't switch to the lead's provider.")) : null)
    );
  };
  const memberWarning = (team: AgentTeam): string | null =>
    team.members.some(
      (member) =>
        agentTeamModelProblem(
          member.modelSelection,
          providerInstanceEntries,
          modelOptionsByInstance,
          "usable",
        ) !== null,
    )
      ? m(msg("Some members' models aren't available now."))
      : null;

  const options = (supported ? config.settings.agentTeams : []).map((team) => ({
    team,
    disabledReason: leadBlockReason(team),
    warning: memberWarning(team),
  }));

  /** Takes out the skill the menu added, never one the user typed, then adds `skill` if given. */
  const replaceAddedSkill = (skill: string | null) => {
    const store = useComposerDraftStore.getState();
    const added = composerTeamSkillOf(store.getComposerDraft(composerDraftTarget));
    if (added === skill) return;
    input.onPromptEdit((prompt) => {
      const rest = added === null ? prompt : withoutTeamSkill(prompt, added);
      return skill === null ? rest : withTeamSkill(rest, skill);
    });
    if (skill !== null) store.setAgentTeamSkill(composerDraftTarget, skill);
  };

  const onToggleSkill = useStableCallback(() => {
    if (input.disabled || skillName === undefined) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    if (skillAdded) {
      // Asked for by name, so one the user typed goes too.
      input.onPromptEdit((prompt) => withoutTeamSkill(prompt, skillName));
    } else if (teamSkillProblem(skillName, skillContext) === null) {
      replaceAddedSkill(skillName);
    }
  });

  const onSelect = useStableCallback((agentTeamId: string) => {
    if (input.disabled) return;
    const option = options.find((candidate) => candidate.team.id === agentTeamId);
    if (option && option.disabledReason !== null) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    const lead = option?.team.lead;
    if (lead) {
      // The team is only picked with its lead: a refused model change leaves both as they were.
      const switched = input.onProviderModelSelect(lead.instanceId, lead.model, {
        focusComposer: false,
        modelOptions: lead.options ?? [],
      });
      if (!switched) return;
      input.onMultipleModelSelectionsChange(null);
    }
    useComposerDraftStore.getState().setAgentTeam(composerDraftTarget, agentTeamId);
    // The skill was this team's. The next choice starts without one until the user adds it.
    if (agentTeamId !== selectedId) replaceAddedSkill(null);
  });

  const skillProblem = skillName === undefined ? null : teamSkillProblem(skillName, skillContext);

  if (!supported && (choice.kind === "auto" || choice.kind === "unknown")) return null;
  return {
    environmentId,
    selectedId,
    choice,
    supported,
    options,
    skill:
      skillName === undefined
        ? null
        : {
            name: skillName,
            added: skillAdded,
            blockReason:
              skillProblem === null
                ? null
                : teamSkillProblemText(skillProblem, skillContext.provider, m),
            onToggle: onToggleSkill,
          },
    disabled: input.disabled,
    onSelect,
  };
}

/** Reads the same choice at send time, when the environment may have changed since the render. */
export function readComposerAgentTeam(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly threadAgentTeamId: string | undefined;
}) {
  const pendingId = useComposerDraftStore
    .getState()
    .getComposerDraft(input.composerDraftTarget)?.agentTeamId;
  const selectedId = pendingId ?? input.threadAgentTeamId ?? AUTO_AGENT_TEAM_ID;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  return {
    /** Picked here and not yet on the server. */
    pendingId,
    selectedId,
    blockReason: agentTeamSendBlockReason(resolveAgentTeamChoice(selectedId, config)),
  };
}

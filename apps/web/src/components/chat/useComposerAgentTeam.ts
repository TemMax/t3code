import { offeredTeamSkill } from "@t3tools/client-runtime/providerSkills";
import { useAtomValue } from "@effect/atom-react";
import {
  latestTeamFlowPick,
  pickableTeamFlows,
  unmigratedAgentTeams,
} from "@t3tools/client-runtime/team-flows";
import { type AgentTeam, MAX_AGENT_TEAMS } from "@t3tools/contracts/agentTeam";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type TeamFlowSummary, parseTeamFlowPick } from "@t3tools/contracts/teamFlow";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import {
  agentTeamModelProblem,
  agentTeamSendBlockReason,
  agentTeamsEnabled,
  AUTO_AGENT_TEAM_ID,
  resolveAgentTeamChoice,
  teamFlowsEnabled,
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
import type { MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { waitForAtomValue } from "../../state/waitForAtomValue";
import { readTeamFlowCatalog, useTeamFlowCatalog } from "../agent-teams/teamFlowCatalog";
import { AGENT_TEAM_TEMPLATES, type AgentTeamTemplate } from "../settings/agentTeamTemplates";
import { toastManager } from "../ui/toast";
import type { ChatComposerProps } from "./ChatComposer";
import { cancelHeldComposerSend } from "./preparingComposerImages";

export interface ComposerAgentTeamOption {
  readonly team: AgentTeam;
  /** Why this team can't be picked here. */
  readonly disabledReason: string | null;
  /** It can be picked, but part of it can't run now. */
  readonly warning: string | null;
}

/** A versioned team the menu offers, at the version a pick of it takes. */
export interface ComposerTeamFlowOption {
  /** The pick its row selects: the thread's own version for the team it uses, else the latest. */
  readonly pick: string;
  readonly summary: TeamFlowSummary;
  /** The version that pick runs. */
  readonly version: number;
}

/** A newer version of the thread's team; only the person moves the next messages to it. */
export interface ComposerTeamFlowUpdate {
  readonly name: string;
  readonly pinnedVersion: number;
  readonly latestVersion: number;
  readonly onUpdate: () => void;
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

/** A team being made from the chat, for the draft it was started in. */
export interface ComposerAgentTeamCreation {
  readonly id: number;
  /** Null starts from an empty form. */
  readonly template: AgentTeamTemplate | null;
}

export interface ComposerAgentTeam {
  readonly environmentId: EnvironmentId;
  readonly selectedId: string;
  readonly choice: AgentTeamChoice;
  /** False on an older server, where only going back to Auto makes sense. */
  readonly supported: boolean;
  readonly options: ReadonlyArray<ComposerAgentTeamOption>;
  /** Versioned teams, empty where the server keeps none. */
  readonly flowOptions: ReadonlyArray<ComposerTeamFlowOption>;
  readonly flowUpdate: ComposerTeamFlowUpdate | null;
  /** Null when the choice offers none, or the environment's server doesn't keep them. */
  readonly skill: ComposerTeamSkill | null;
  readonly disabled: boolean;
  readonly onSelect: (agentTeamId: string) => void;
  /** This connection may save one more team here. */
  readonly canCreate: boolean;
  readonly graphEditor: boolean;
  /** Ready-made teams to start from. Empty on a server that doesn't keep all of their fields. */
  readonly templates: ReadonlyArray<AgentTeamTemplate>;
  readonly creation: ComposerAgentTeamCreation | null;
  readonly onCreate: (template: AgentTeamTemplate | null) => void;
  /** Picks the team the form just saved. */
  readonly onCreated: (team: AgentTeam) => void;
}

/** A team picked as soon as it was saved, until the environment's settings list it. */
const savedTeamAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<AgentTeam | null>(null).pipe(Atom.keepAlive),
);

const configWithSavedTeamAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const saved = get(savedTeamAtom(environmentId));
    if (config === null || saved === null) return config;
    const { agentTeams } = config.settings;
    return agentTeams.some((team) => team.id === saved.id)
      ? config
      : { ...config, settings: { ...config.settings, agentTeams: [...agentTeams, saved] } };
  }),
);

/** Once the settings list the team they alone decide, so one deleted later reads as deleted. */
function keepTeamUntilListed(environmentId: EnvironmentId, team: AgentTeam) {
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const savedAtom = savedTeamAtom(environmentId);
  const isListed = (candidate: AgentTeam) => candidate.id === team.id;
  if (appAtomRegistry.get(configAtom)?.settings.agentTeams.some(isListed)) return;
  appAtomRegistry.set(savedAtom, team);
  // A disconnect can skip the update. Never keep a deleted team's models in the picker indefinitely.
  void waitForAtomValue({
    registry: appAtomRegistry,
    atom: configAtom,
    predicate: (config) => config === null || config.settings.agentTeams.some(isListed),
    timeoutMs: 5_000,
  }).then(() => {
    if (appAtomRegistry.get(savedAtom) === team) appAtomRegistry.set(savedAtom, null);
  });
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
  const config = useAtomValue(configWithSavedTeamAtom(environmentId));
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const targetKey = composerTargetKey(composerDraftTarget);
  const [creation, setCreation] = useState<
    | (ComposerAgentTeamCreation & {
        readonly environmentId: EnvironmentId;
        readonly targetKey: string;
      })
    | null
  >(null);
  const supported = config?.environment.capabilities.agentTeams === true;
  const enabled = agentTeamsEnabled(config);
  // The composer stays mounted between threads, and this form was for the last one. A form open
  // when teams are turned off must not come back with them.
  if (
    creation !== null &&
    (creation.environmentId !== environmentId ||
      creation.targetKey !== targetKey ||
      (supported && !enabled))
  ) {
    setCreation(null);
  }
  const pendingId = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.agentTeamId,
  );
  const selectedId = pendingId ?? input.threadAgentTeamId ?? AUTO_AGENT_TEAM_ID;
  const flowsOn = teamFlowsEnabled(config);
  const catalog = useTeamFlowCatalog(environmentId, flowsOn);
  const choice = resolveAgentTeamChoice(selectedId, config, catalog);
  const skillName = offeredTeamSkill(config, selectedId, catalog) ?? undefined;
  // Read here, so the team controls don't render again on every keystroke.
  const skillAdded = useComposerDraftStore(
    (store) =>
      skillName !== undefined &&
      opensWithTeamSkill(store.getComposerDraft(composerDraftTarget)?.prompt ?? "", skillName),
  );

  const leadBlockReason = (lead: ModelSelection | undefined): string | null => {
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

  const teams = enabled && config ? config.settings.agentTeams : [];
  const options = unmigratedAgentTeams(teams, catalog).map((team) => ({
    team,
    disabledReason: leadBlockReason(team.lead),
    warning: memberWarning(team),
  }));
  const namedIds = new Set(teams.map((team) => team.id));
  const pinned = choice.kind === "flow" ? choice.status : null;
  const flowOptions: ReadonlyArray<ComposerTeamFlowOption> = flowsOn
    ? [
        ...pickableTeamFlows(catalog ?? []),
        // Archived, it takes no new threads, but the thread that uses it still shows it.
        ...(pinned?.summary !== undefined && pinned.archived ? [pinned.summary] : []),
      ].flatMap((summary) => {
        if (pinned !== null && pinned.id === summary.id) {
          return [{ pick: selectedId, summary, version: pinned.pinnedVersion }];
        }
        const pick = latestTeamFlowPick(summary);
        // A named team that holds this id would win, so the row could never pick the version.
        return namedIds.has(pick) ? [] : [{ pick, summary, version: summary.version }];
      })
    : [];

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
    cancelHeldComposerSend(targetKey);
    if (skillAdded) {
      // Asked for by name, so one the user typed goes too.
      input.onPromptEdit((prompt) => withoutTeamSkill(prompt, skillName));
    } else if (teamSkillProblem(skillName, skillContext) === null) {
      replaceAddedSkill(skillName);
    }
  });

  /** Picks the choice for this draft, or returns false with everything as it was. */
  const select = (agentTeamId: string, lead: ModelSelection | undefined): boolean => {
    cancelHeldComposerSend(targetKey);
    if (lead) {
      // The team is only picked with its lead: a refused model change leaves both as they were.
      const switched = input.onProviderModelSelect(lead.instanceId, lead.model, {
        focusComposer: false,
        modelOptions: lead.options ?? [],
      });
      if (!switched) return false;
      input.onMultipleModelSelectionsChange(null);
    }
    useComposerDraftStore.getState().setAgentTeam(composerDraftTarget, agentTeamId);
    // The skill was this team's. The next choice starts without one until the user adds it.
    if (agentTeamId !== selectedId) replaceAddedSkill(null);
    return true;
  };

  const onSelect = useStableCallback((agentTeamId: string) => {
    if (input.disabled || (supported && !enabled)) return;
    const option = options.find((candidate) => candidate.team.id === agentTeamId);
    if (option && option.disabledReason !== null) return;
    if (option !== undefined) {
      select(agentTeamId, option.team.lead);
      return;
    }
    const flow = flowOptions.find((candidate) => candidate.pick === agentTeamId);
    if (flow === undefined && parseTeamFlowPick(agentTeamId) !== undefined) return;
    // A version runs the models its graph names whatever the thread's is, so the lead's model is
    // only shown: one the thread can't take is skipped, and the row already picked keeps its own.
    const lead = agentTeamId === selectedId ? undefined : flow?.summary.lead;
    select(agentTeamId, leadBlockReason(lead) === null ? lead : undefined);
  });

  const flowUpdate: ComposerTeamFlowUpdate | null =
    pinned?.summary !== undefined && pinned.updateAvailable && !pinned.archived
      ? {
          name: pinned.summary.name,
          pinnedVersion: pinned.pinnedVersion,
          latestVersion: pinned.summary.version,
          onUpdate: () => {
            if (input.disabled || pinned.summary === undefined) return;
            select(latestTeamFlowPick(pinned.summary), undefined);
          },
        }
      : null;

  // Runs only while the form, and so the draft it was opened for, is still here.
  const onCreated = useStableCallback((team: AgentTeam) => {
    const blockReason = leadBlockReason(team.lead);
    if (enabled && !input.disabled && blockReason === null && select(team.id, team.lead)) {
      keepTeamUntilListed(environmentId, team);
      return;
    }
    toastManager.add({
      type: "warning",
      title: m(msg`${{ team: team.name }} is saved, but not selected`),
      description: blockReason ?? m(msg("Pick it from the chat's team menu.")),
    });
  });

  const canCreate =
    enabled &&
    supported &&
    canWriteSettings &&
    (flowsOn || config.settings.agentTeams.length < MAX_AGENT_TEAMS) &&
    !(config.managedPolicy && isManagedSettingPath(config.managedPolicy, "agentTeams"));
  const onCreate = useStableCallback((template: AgentTeamTemplate | null) => {
    if (input.disabled || !canCreate) return;
    setCreation((current) => ({
      environmentId,
      targetKey,
      id: (current?.id ?? 0) + 1,
      template,
    }));
  });

  const skillProblem = skillName === undefined ? null : teamSkillProblem(skillName, skillContext);

  // An older server keeps the control only for a choice the user has to take back.
  if (!enabled && choice.kind !== "unavailable") return null;
  return {
    environmentId,
    selectedId,
    choice,
    supported,
    options,
    flowOptions,
    flowUpdate,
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
    canCreate,
    graphEditor: flowsOn,
    templates:
      config?.environment.capabilities.agentTeamStrategies === true ? AGENT_TEAM_TEMPLATES : [],
    creation,
    onCreate,
    onCreated,
  };
}

/** Reads the same choice at send time, when the environment may have changed since the render. */
export function readComposerAgentTeam(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly threadAgentTeamId: string | undefined;
  readonly resolve: MessageResolver;
}) {
  const pendingId = useComposerDraftStore
    .getState()
    .getComposerDraft(input.composerDraftTarget)?.agentTeamId;
  const selectedId = pendingId ?? input.threadAgentTeamId ?? AUTO_AGENT_TEAM_ID;
  const config = appAtomRegistry.get(configWithSavedTeamAtom(input.environmentId));
  const catalog =
    teamFlowsEnabled(config) && parseTeamFlowPick(selectedId) !== undefined
      ? readTeamFlowCatalog(input.environmentId)
      : undefined;
  return {
    /** Picked here and not yet on the server. Left out while teams are off; the draft keeps it. */
    pendingId: config === null || agentTeamsEnabled(config) ? pendingId : undefined,
    selectedId,
    blockReason: agentTeamSendBlockReason(
      resolveAgentTeamChoice(selectedId, config, catalog),
      input.resolve,
    ),
  };
}

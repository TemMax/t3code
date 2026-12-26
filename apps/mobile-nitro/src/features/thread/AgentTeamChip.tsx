import { teamSkillAction, teamSkillDisplayName } from "@t3tools/client-runtime/providerSkills";
import { latestTeamFlowPick, unmigratedAgentTeams } from "@t3tools/client-runtime/team-flows";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig, ServerProviderSkill } from "@t3tools/contracts/server";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  AUTO_AGENT_TEAM_ID,
  offersAgentTeams,
  pickableTeamFlowChoices,
  resolveAgentTeamChoice,
  SOLO_AGENT_TEAM_ID,
} from "../../state/agentTeams.ts";
import { useTeamFlowCatalog } from "../../state/teamFlows.ts";
import {
  selectThreadAgentTeam,
  selectThreadModel,
  setComposerRuntimeMode,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { RUNTIME_MODE_CHOICES, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { isModelSelectionUsable } from "../modelPicker/modelOptions.ts";

const TEAM_SKILL_ACTION_ID = "skill:team-strategy";
const TEAM_FLOW_UPDATE_ACTION_ID = "team-flow:update";

const providerOf = (config: ServerConfig, lead: ModelSelection | undefined) =>
  config.providers.find((candidate) => candidate.instanceId === lead?.instanceId);

/** Who the thread's agent works with: helpers it picks, nobody, or one of the saved teams. */
export function AgentTeamChip(props: {
  readonly threadRef: ScopedThreadRef;
  readonly compact: boolean;
  readonly enabled: boolean;
  /** The skill the chosen team offers for one message, or `null`. */
  readonly teamSkill: string | null;
  readonly teamSkillInDraft: boolean;
  /** The skills of the thread's provider in its workspace. */
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly skillsScanning: boolean;
  /** Without a change, takes out the skill this menu added, as a team switch does. */
  readonly onChangeTeamSkill: (change?: {
    readonly add?: string;
    readonly remove?: string;
  }) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { config, projectId, runtimeMode, agentTeamId, toolOverrides } = useThreadPicks(
    props.threadRef,
  );
  const teamFlows = useTeamFlowCatalog(props.threadRef.environmentId, config);
  if (!offersAgentTeams(config)) return null;
  const teams = config.settings.agentTeams;
  const visibleTeams = unmigratedAgentTeams(teams, teamFlows);
  const choice = resolveAgentTeamChoice(teams, agentTeamId, teamFlows);
  const currentId =
    choice.kind === "team"
      ? choice.team.id
      : choice.kind === "flow"
        ? choice.pick
        : choice.kind === "missing"
          ? null
          : choice.kind;
  const flowChoices = pickableTeamFlowChoices(teams, teamFlows ?? []);
  const currentFlow = choice.kind === "flow" ? choice.status : null;
  // A pick the loaded catalog lacks names a team this environment no longer has.
  const flowMissing =
    currentFlow !== null && teamFlows !== undefined && currentFlow.summary === undefined;
  const flowUpdate =
    currentFlow?.summary !== undefined && currentFlow.updateAvailable && !currentFlow.archived
      ? currentFlow.summary
      : null;
  const describePinned = (pinnedVersion: number): string =>
    flowMissing
      ? m(msg("This version's team isn't on this environment."))
      : currentFlow?.archived === true
        ? m(msg`Archived. This thread keeps version ${{ version: pinnedVersion }}.`)
        : flowUpdate !== null
          ? m(
              msg`Version ${{ version: pinnedVersion }}. Version ${{ latest: flowUpdate.version }} is available.`,
            )
          : m(msg`Version ${{ version: pinnedVersion }}`);

  const leadUnavailable = (team: AgentTeam) =>
    team.lead !== undefined && !isModelSelectionUsable(config, team.lead, projectId);
  const unavailableMembers = (team: AgentTeam) =>
    team.members
      .filter((member) => !isModelSelectionUsable(config, member.modelSelection, projectId))
      .map((member) => member.name);

  const describeTeam = (team: AgentTeam): string => {
    if (team.id !== currentId && leadUnavailable(team)) {
      return m(msg("The lead's model is unavailable here."));
    }
    const unavailable = unavailableMembers(team);
    if (unavailable.length > 0) {
      return m(msg`Model unavailable for: ${{ members: unavailable.join(", ") }}`);
    }
    const members = team.members
      .map((member) =>
        member.required
          ? m(
              msg({
                context: "agent team member the agent must use for every task",
              })`${{ name: member.name }} (every task)`,
            )
          : member.name,
      )
      .join(", ");
    const { lead } = team;
    if (lead === undefined) return members;
    const model =
      providerOf(config, lead)?.models.find((entry) => entry.slug === lead.model)?.name ??
      formatModelSlugName(lead.model);
    return m(msg`Lead: ${{ model }}. Members: ${{ members }}`);
  };

  const autoLabel = m(msg({ context: "agent team choice: the agent picks its own helpers" })`Auto`);
  const soloLabel = m(msg({ context: "agent team choice: the agent works alone" })`Solo`);
  const label =
    choice.kind === "auto"
      ? autoLabel
      : choice.kind === "solo"
        ? soloLabel
        : choice.kind === "team"
          ? choice.team.name
          : choice.kind === "flow" && !flowMissing
            ? m(
                msg({
                  context: "a versioned agent team and the version a thread uses",
                })`${{ team: choice.status.summary?.name ?? choice.status.id }} v${{ version: choice.status.pinnedVersion }}`,
              )
            : m(msg("Team unavailable"));
  const needsAttention =
    choice.kind === "missing" ||
    flowMissing ||
    currentFlow?.archived === true ||
    (choice.kind === "team" && unavailableMembers(choice.team).length > 0);
  const color = needsAttention
    ? theme.warning
    : choice.kind === "auto"
      ? theme.muted
      : theme.foreground;

  const { teamSkill } = props;
  const skillAction =
    teamSkill === null
      ? null
      : teamSkillAction(
          {
            config,
            projectId,
            toolOverrides,
            skill: teamSkill,
            inDraft: props.teamSkillInDraft,
            skills: props.skills,
            scanning: props.skillsScanning,
          },
          m,
        );

  const teamGroup = m(msg("Agent team"));
  const items: ReadonlyArray<MenuItem> = [
    {
      id: AUTO_AGENT_TEAM_ID,
      title: autoLabel,
      subtitle: m(msg("The agent picks its own helpers")),
      group: teamGroup,
      on: currentId === AUTO_AGENT_TEAM_ID,
    },
    {
      id: SOLO_AGENT_TEAM_ID,
      title: soloLabel,
      subtitle: m(msg("The agent works alone")),
      group: teamGroup,
      on: currentId === SOLO_AGENT_TEAM_ID,
    },
    ...visibleTeams.map((team) => ({
      id: team.id,
      title: team.name,
      subtitle: describeTeam(team),
      group: teamGroup,
      on: team.id === currentId,
      disabled: team.id !== currentId && leadUnavailable(team),
    })),
    ...flowChoices.map(({ pick, summary }) =>
      currentFlow?.id === summary.id && choice.kind === "flow"
        ? {
            id: choice.pick,
            title: summary.name,
            subtitle: describePinned(currentFlow.pinnedVersion),
            group: teamGroup,
            on: true,
          }
        : {
            id: pick,
            title: summary.name,
            subtitle: m(msg`Version ${{ version: summary.version }}`),
            group: teamGroup,
            on: false,
          },
    ),
    // Archived or gone: it takes no new threads, but this one still shows what it holds.
    ...(choice.kind === "flow" && !flowChoices.some(({ summary }) => summary.id === currentFlow?.id)
      ? [
          {
            id: choice.pick,
            title: choice.status.summary?.name ?? choice.status.id,
            subtitle: describePinned(choice.status.pinnedVersion),
            group: teamGroup,
            on: true,
          },
        ]
      : []),
    ...(flowUpdate === null
      ? []
      : [
          {
            id: TEAM_FLOW_UPDATE_ACTION_ID,
            title: m(msg`Update to version ${{ version: flowUpdate.version }}`),
            subtitle: m(msg("Your next messages use it. Sent and queued ones keep their version.")),
            group: "",
            on: false,
          },
        ]),
    ...(skillAction === null
      ? []
      : [
          {
            id: TEAM_SKILL_ACTION_ID,
            title: skillAction.title,
            subtitle: skillAction.subtitle,
            group: "",
            on: false,
            disabled: skillAction.kind === "unavailable",
          },
        ]),
    ...(visibleTeams.length > 0 || flowChoices.length > 0 || choice.kind === "flow"
      ? []
      : [
          {
            id: "settings:agent-teams",
            title: m(msg("Set up teams on web or desktop")),
            group: "",
            on: false,
            disabled: true,
          },
        ]),
  ];

  const select = (id: string) => {
    if (id === currentId) return;
    if (id === TEAM_SKILL_ACTION_ID) {
      if (teamSkill === null || skillAction === null) return;
      if (skillAction.kind === "use") props.onChangeTeamSkill({ add: teamSkill });
      else if (skillAction.kind === "remove") props.onChangeTeamSkill({ remove: teamSkill });
      // Android's popup shows neither subtitles nor disabled rows, so the reason comes on tap.
      else {
        const skill = teamSkillDisplayName(teamSkill);
        void showAlert(m(msg`Can't use ${{ skill }} here`), skillAction.subtitle);
      }
      return;
    }
    if (id === TEAM_FLOW_UPDATE_ACTION_ID) {
      if (flowUpdate !== null)
        selectThreadAgentTeam(props.threadRef, latestTeamFlowPick(flowUpdate));
      return;
    }
    const flow = flowChoices.find((candidate) => candidate.pick === id);
    const team = flow === undefined ? teams.find((candidate) => candidate.id === id) : undefined;
    const named = flow !== undefined || team !== undefined;
    if (!named && id !== AUTO_AGENT_TEAM_ID && id !== SOLO_AGENT_TEAM_ID) return;
    // A version runs its own models whatever the thread's is, so its lead's model is only shown:
    // one that can't be used here is skipped.
    const flowLead = flow?.summary.lead;
    const lead =
      team?.lead ??
      (flowLead !== undefined && isModelSelectionUsable(config, flowLead, projectId)
        ? flowLead
        : undefined);
    props.onChangeTeamSkill();
    // Only the pick applies the lead; a later model change stays.
    if (lead !== undefined) {
      const supported = providerOf(config, lead)?.supportedRuntimeModes;
      selectThreadModel(props.threadRef, lead);
      if (supported !== undefined && supported.length > 0 && !supported.includes(runtimeMode)) {
        const compatible = RUNTIME_MODE_CHOICES.find(({ mode }) => supported.includes(mode));
        if (compatible) setComposerRuntimeMode(props.threadRef, compatible.mode);
      }
    }
    selectThreadAgentTeam(props.threadRef, id);
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 44,
        paddingLeft: 6,
        paddingRight: 6,
        flexShrink: props.compact ? 0 : 1,
        minWidth: 0,
        maxWidth: 140,
      }}
      style={{ opacity: props.enabled ? 1 : 0.45 }}
    >
      <Icon
        name={choice.kind === "solo" ? "person.crop.circle" : "person.2"}
        size={16}
        color={color}
      />
      {props.compact ? null : (
        <Text
          fontSize={13}
          color={color}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {label}
        </Text>
      )}
      <Icon name="chevron.down" size={10} color={theme.secondary} />
      {props.enabled ? (
        <MenuOverlay
          items={items}
          onSelect={select}
          accessibilityTitle={m(msg`Agent team: ${{ team: label }}`)}
        />
      ) : null}
    </View>
  );
}

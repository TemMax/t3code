import type { AgentTeam, ScopedThreadRef, ServerConfig } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  AUTO_AGENT_TEAM_ID,
  offersAgentTeams,
  resolveAgentTeamChoice,
  SOLO_AGENT_TEAM_ID,
} from "../../state/agentTeams.ts";
import {
  selectThreadAgentTeam,
  selectThreadModel,
  setComposerRuntimeMode,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { RUNTIME_MODE_CHOICES, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { isModelSelectionUsable } from "../modelPicker/modelOptions.ts";

const providerOf = (config: ServerConfig, team: AgentTeam) =>
  config.providers.find((candidate) => candidate.instanceId === team.lead?.instanceId);

/** Who the thread's agent works with: helpers it picks, nobody, or one of the saved teams. */
export function AgentTeamChip(props: {
  readonly threadRef: ScopedThreadRef;
  readonly compact: boolean;
  readonly enabled: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { config, projectId, runtimeMode, agentTeamId } = useThreadPicks(props.threadRef);
  if (!offersAgentTeams(config)) return null;
  const teams = config.settings.agentTeams;
  const choice = resolveAgentTeamChoice(teams, agentTeamId);
  const currentId =
    choice.kind === "team" ? choice.team.id : choice.kind === "missing" ? null : choice.kind;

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
      providerOf(config, team)?.models.find((entry) => entry.slug === lead.model)?.name ??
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
          : m(msg("Team unavailable"));
  const needsAttention =
    choice.kind === "missing" ||
    (choice.kind === "team" && unavailableMembers(choice.team).length > 0);
  const color = needsAttention
    ? theme.warning
    : choice.kind === "auto"
      ? theme.muted
      : theme.foreground;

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
    ...teams.map((team) => ({
      id: team.id,
      title: team.name,
      subtitle: describeTeam(team),
      group: teamGroup,
      on: team.id === currentId,
      disabled: team.id !== currentId && leadUnavailable(team),
    })),
    {
      id: "settings:agent-teams",
      title: m(msg("Set up teams")),
      subtitle: m(msg("On web or desktop: Settings → Agent Teams")),
      group: m(msg("Settings")),
      on: false,
      disabled: true,
    },
  ];

  const select = (id: string) => {
    if (id === currentId) return;
    const team = teams.find((candidate) => candidate.id === id);
    if (team === undefined && id !== AUTO_AGENT_TEAM_ID && id !== SOLO_AGENT_TEAM_ID) return;
    // Only the pick applies the lead; a later model change stays.
    if (team?.lead !== undefined) {
      const supported = providerOf(config, team)?.supportedRuntimeModes;
      selectThreadModel(props.threadRef, team.lead);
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

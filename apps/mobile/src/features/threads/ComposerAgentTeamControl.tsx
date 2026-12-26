import { teamSkillAction } from "@t3tools/client-runtime/providerSkills";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig, ServerProviderSkill } from "@t3tools/contracts/server";
import type { TeamFlowSummary } from "@t3tools/contracts/teamFlow";
import { latestTeamFlowPick, unmigratedAgentTeams } from "@t3tools/client-runtime/team-flows";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg, useGT, useMessages } from "gt-react-native";
import type { ComponentProps } from "react";
import { Platform } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { Menu } from "../../components/ui/Menu";
import {
  agentTeamAvailability,
  AUTO_AGENT_TEAM_ID,
  pickableTeamFlowChoices,
  resolveAgentTeamChoice,
  SOLO_AGENT_TEAM_ID,
} from "../../lib/agentTeams";
import {
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
} from "./thread-settings-options";

export interface AgentTeamPick {
  readonly agentTeamId: string;
  /** The team's lead, applied once by the pick; a later model change stays. */
  readonly modelSelection?: ModelSelection;
  /** Set when the lead's provider cannot run the thread's current access mode. */
  readonly runtimeMode?: RuntimeMode;
}

const TEAM_SKILL_ACTION_ID = "skill:team-strategy";
const TEAM_FLOW_UPDATE_ACTION_ID = "team-flow:update";

function leadModelName(config: ServerConfig, lead: ModelSelection): string {
  const provider = config.providers.find((candidate) => candidate.instanceId === lead.instanceId);
  return (
    provider?.models.find((model) => model.slug === lead.model)?.name ??
    formatModelSlugName(lead.model)
  );
}

function pickWithLead(
  config: ServerConfig,
  agentTeamId: string,
  lead: ModelSelection | undefined,
  runtimeMode: RuntimeMode,
) {
  if (lead === undefined) return { agentTeamId };
  const provider = config.providers.find((candidate) => candidate.instanceId === lead.instanceId);
  const compatible = compatibleRuntimeModeForChoices(
    runtimeMode,
    runtimeModeChoicesForSupportedModes(provider?.supportedRuntimeModes),
  );
  return {
    agentTeamId,
    modelSelection: lead,
    ...(compatible === runtimeMode ? {} : { runtimeMode: compatible }),
  };
}

/** Who a thread's agent works with: helpers it picks, nobody, or one of the environment's teams. */
export function ComposerAgentTeamControl(props: {
  readonly config: ServerConfig;
  readonly projectId: ProjectId;
  readonly agentTeamId: string | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly lockedProviderInstanceId: ProviderInstanceId | undefined;
  readonly size: "regular" | "large";
  readonly iconOnly: boolean;
  readonly disabled: boolean;
  /** The skill the chosen team offers for one message, or `null`. */
  readonly teamSkill: string | null;
  readonly teamSkillInDraft: boolean;
  /** The skills of the thread's provider in its workspace. */
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly skillsScanning: boolean;
  readonly toolOverrides: ThreadToolOverrides | undefined;
  /** The environment's versioned teams; undefined until loaded or where it has none. */
  readonly teamFlows: ReadonlyArray<TeamFlowSummary> | undefined;
  readonly onSelect: (pick: AgentTeamPick) => void;
  readonly onChangeTeamSkill: (change: { readonly add?: string; readonly remove?: string }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { config } = props;
  const teams = config.settings.agentTeams;
  const visibleTeams = unmigratedAgentTeams(teams, props.teamFlows);
  const choice = resolveAgentTeamChoice(teams, props.agentTeamId, props.teamFlows);
  const currentId =
    choice.kind === "team"
      ? choice.team.id
      : choice.kind === "flow"
        ? choice.pick
        : choice.kind === "missing"
          ? null
          : choice.kind;
  const flowChoices = pickableTeamFlowChoices(teams, props.teamFlows ?? []);
  const currentFlow = choice.kind === "flow" ? choice.status : null;
  // A pick the loaded catalog lacks names a team this environment no longer has.
  const flowMissing =
    currentFlow !== null && props.teamFlows !== undefined && currentFlow.summary === undefined;
  const flowUpdate =
    currentFlow?.summary !== undefined && currentFlow.updateAvailable && !currentFlow.archived
      ? currentFlow.summary
      : null;
  const availabilityOf = (team: Pick<AgentTeam, "lead" | "members">) =>
    agentTeamAvailability(config, team, {
      projectId: props.projectId,
      lockedProviderInstanceId: props.lockedProviderInstanceId,
    });

  const describeTeam = (team: AgentTeam): string => {
    const { leadProblem, unavailableMembers } = availabilityOf(team);
    if (team.id !== currentId && leadProblem !== null) {
      return leadProblem === "unavailable"
        ? gt`The lead's model is unavailable here.`
        : gt`This thread cannot switch to the lead's provider.`;
    }
    if (unavailableMembers.length > 0) {
      return gt`Model unavailable for: ${{ members: unavailableMembers.join(", ") }}`;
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
    return team.lead === undefined
      ? members
      : gt`Lead: ${{ model: leadModelName(config, team.lead) }}. Members: ${{ members }}`;
  };

  const autoLabel = gt({ context: "agent team choice: the agent picks its own helpers" })`Auto`;
  const soloLabel = gt({ context: "agent team choice: the agent works alone" })`Solo`;
  const label =
    choice.kind === "auto"
      ? autoLabel
      : choice.kind === "solo"
        ? soloLabel
        : choice.kind === "team"
          ? choice.team.name
          : choice.kind === "flow" && !flowMissing
            ? gt({
                context: "a versioned agent team and the version a thread uses",
              })`${{ team: choice.status.summary?.name ?? choice.status.id }} v${{ version: choice.status.pinnedVersion }}`
            : gt`Team unavailable`;
  const needsAttention =
    choice.kind === "missing" ||
    flowMissing ||
    currentFlow?.archived === true ||
    (choice.kind === "team" && availabilityOf(choice.team).unavailableMembers.length > 0);

  const describePinned = (pinnedVersion: number): string =>
    flowMissing
      ? gt`This version's team isn't on this environment.`
      : currentFlow?.archived === true
        ? gt`Archived. This thread keeps version ${{ version: pinnedVersion }}.`
        : flowUpdate !== null
          ? gt`Version ${{ version: pinnedVersion }}. Version ${{ latest: flowUpdate.version }} is available.`
          : gt`Version ${{ version: pinnedVersion }}`;
  const flowActions: ComponentProps<typeof Menu>["actions"] = [
    ...flowChoices.map(({ pick, summary }) =>
      currentFlow?.id === summary.id && choice.kind === "flow"
        ? {
            id: choice.pick,
            title: summary.name,
            subtitle: describePinned(currentFlow.pinnedVersion),
            state: "on" as const,
          }
        : {
            id: pick,
            title: summary.name,
            subtitle: gt`Version ${{ version: summary.version }}`,
            state: "off" as const,
          },
    ),
    // Archived or gone: it takes no new threads, but this one still shows what it holds.
    ...(choice.kind === "flow" && !flowChoices.some(({ summary }) => summary.id === currentFlow?.id)
      ? [
          {
            id: choice.pick,
            title: choice.status.summary?.name ?? choice.status.id,
            subtitle: describePinned(choice.status.pinnedVersion),
            state: "on" as const,
          },
        ]
      : []),
  ];

  const { teamSkill } = props;
  const skillAction =
    teamSkill === null
      ? null
      : teamSkillAction(
          {
            config,
            projectId: props.projectId,
            toolOverrides: props.toolOverrides,
            skill: teamSkill,
            inDraft: props.teamSkillInDraft,
            skills: props.skills,
            scanning: props.skillsScanning,
          },
          m,
        );

  const stateOf = (id: string) => (id === currentId ? ("on" as const) : ("off" as const));
  const extraActions: ComponentProps<typeof Menu>["actions"] =
    skillAction !== null
      ? [
          {
            id: TEAM_SKILL_ACTION_ID,
            title: skillAction.title,
            subtitle: skillAction.subtitle,
            attributes: { disabled: skillAction.kind === "unavailable" },
          },
        ]
      : flowUpdate !== null
        ? [
            {
              id: TEAM_FLOW_UPDATE_ACTION_ID,
              title: gt`Update to version ${{ version: flowUpdate.version }}`,
              subtitle: gt`Your next messages use it. Sent and queued ones keep their version.`,
            },
          ]
        : visibleTeams.length === 0 && flowActions.length === 0
          ? [
              {
                id: "settings:agent-teams",
                title: gt`Set up teams on web or desktop`,
                attributes: { disabled: true },
              },
            ]
          : [];
  const actions: ComponentProps<typeof Menu>["actions"] = [
    {
      id: AUTO_AGENT_TEAM_ID,
      title: autoLabel,
      subtitle: gt`The agent picks its own helpers`,
      state: stateOf(AUTO_AGENT_TEAM_ID),
    },
    {
      id: SOLO_AGENT_TEAM_ID,
      title: soloLabel,
      subtitle: gt`The agent works alone`,
      state: stateOf(SOLO_AGENT_TEAM_ID),
    },
    ...visibleTeams.map((team) => ({
      id: team.id,
      title: team.name,
      subtitle: describeTeam(team),
      state: stateOf(team.id),
      attributes: { disabled: team.id !== currentId && availabilityOf(team).leadProblem !== null },
    })),
    ...flowActions,
    // Android's menu has no inline sections; it would open this one as a submenu.
    ...(Platform.OS === "ios" && extraActions.length > 0
      ? [{ title: "", displayInline: true, subactions: [...extraActions] }]
      : extraActions),
  ];

  const control = (
    <ComposerInlineControl
      size={props.size}
      icon={choice.kind === "solo" ? "person.crop.circle" : "person.2"}
      label={label}
      iconOnly={props.iconOnly}
      maxWidth={140}
      selected={choice.kind !== "auto"}
      {...(needsAttention ? { tone: "warning" as const } : {})}
      disabled={props.disabled}
      accessibilityLabel={gt`Agent team: ${{ team: label }}`}
    />
  );
  if (props.disabled) return control;
  return (
    <Menu
      title={gt`Agent team`}
      accessibilityLabel={gt`Agent team: ${{ team: label }}`}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const id = nativeEvent.event;
        if (id === currentId) return;
        if (id === TEAM_SKILL_ACTION_ID) {
          if (teamSkill === null || skillAction === null) return;
          if (skillAction.kind === "use") props.onChangeTeamSkill({ add: teamSkill });
          if (skillAction.kind === "remove") props.onChangeTeamSkill({ remove: teamSkill });
          return;
        }
        if (id === TEAM_FLOW_UPDATE_ACTION_ID) {
          if (flowUpdate !== null) props.onSelect({ agentTeamId: latestTeamFlowPick(flowUpdate) });
          return;
        }
        const team = teams.find((candidate) => candidate.id === id);
        const flow = flowChoices.find((candidate) => candidate.pick === id);
        if (team) props.onSelect(pickWithLead(config, team.id, team.lead, props.runtimeMode));
        // The version runs its own models whatever the thread's is, so its lead's model is only
        // shown: one the thread can't take is skipped.
        else if (flow) {
          const { lead } = flow.summary;
          const shown = availabilityOf({ lead, members: [] }).leadProblem === null;
          props.onSelect(pickWithLead(config, id, shown ? lead : undefined, props.runtimeMode));
        } else if (id === AUTO_AGENT_TEAM_ID || id === SOLO_AGENT_TEAM_ID) {
          props.onSelect({ agentTeamId: id });
        }
      }}
    >
      {control}
    </Menu>
  );
}

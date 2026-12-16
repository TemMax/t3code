import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  MAX_AGENT_TEAMS,
  type AgentTeam,
  type AgentTeamMember,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlusIcon, Trash2Icon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { agentTeamModelProblem } from "../../agentTeams";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { ManagedControl } from "../ManagedPolicy";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import type { TeamFlowProposeHandler } from "../agent-teams/TeamFlowChat";
import { TeamFlowLibrarySection } from "../agent-teams/TeamFlowLibrarySection";
import { useTeamFlowProposer } from "../agent-teams/useTeamFlowProposer";
import { useAgentTeamDialog } from "./AgentTeamDialog";
import { AGENT_TEAM_TEMPLATES } from "./agentTeamTemplates";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/**
 * Settings → Agent teams: turns them on for the environment, then lists its saved teams and, where
 * the server keeps them, its versioned team graphs. The graph editor's chat asks the environment's
 * assistant unless `onProposeTeamFlow` replaces it.
 */
export function AgentTeamsSettingsPanel({
  onProposeTeamFlow,
}: { readonly onProposeTeamFlow?: TeamFlowProposeHandler } = {}) {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const enabled = useScopedSettings((settings) => settings.enableAgentTeams);
  const supported = environment?.serverConfig?.environment.capabilities.agentTeams === true;
  return (
    <SettingsPageContainer>
      <SettingsSection
        id="agent-teams"
        title={gt`Agent teams`}
        description={
          supported && environment?.serverConfig?.environment.capabilities.teamFlows === true ? (
            <T>Open a team to edit its graph. Choose a published team next to the model in chat.</T>
          ) : supported ? (
            <T>
              Pick a team next to the model in any thread. The lead then hands work to its members.
            </T>
          ) : null
        }
      >
        {supported ? (
          <EnableAgentTeamsRow enabled={enabled} />
        ) : environment?.serverConfig ? (
          <SettingsRow
            title={<T>Agent teams aren't available here</T>}
            description={<T>Update T3 Code on this environment to use them.</T>}
          />
        ) : null}
      </SettingsSection>
      {environment && supported && enabled ? (
        <SavedTeamsSection
          key={environment.environmentId}
          environmentId={environment.environmentId}
          {...(onProposeTeamFlow === undefined ? {} : { onProposeTeamFlow })}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

function EnableAgentTeamsRow({ enabled }: { readonly enabled: boolean }) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["enableAgentTeams"]}
      title={gt`Enable agent teams`}
      description={
        <T>Applies to all chats in this environment. Turning it off keeps your saved teams.</T>
      }
      control={
        <ScopedSwitch
          settingKeys={["enableAgentTeams"]}
          checked={enabled}
          onCheckedChange={(checked) => updateSettings({ enableAgentTeams: Boolean(checked) })}
          aria-label={gt`Enable agent teams`}
        />
      }
    />
  );
}

function SavedTeamsSection({
  environmentId,
  onProposeTeamFlow,
}: {
  readonly environmentId: EnvironmentId;
  readonly onProposeTeamFlow?: TeamFlowProposeHandler;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scope } = useSettingsScope();
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const supportsStrategies = capabilities?.agentTeamStrategies === true;
  const loaded = useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) !== null;
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const dialog = useAgentTeamDialog(environmentId);
  const environmentProposer = useTeamFlowProposer(environmentId);
  const [deleting, setDeleting] = useState<AgentTeam | null>(null);
  const teams = settings.agentTeams;
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";
  const canEdit = loaded && canWriteSettings && !projectScoped;
  const lockedReason =
    policy && isManagedSettingPath(policy, "agentTeams")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : undefined;
  const readOnlyReason = !canWriteSettings
    ? gt`This connection lacks permission to change settings on the selected environment.`
    : projectScoped
      ? gt`Agent teams apply to the whole environment. Select All projects to change them.`
      : undefined;
  // The ways to start then stand in the list itself, so the header doesn't repeat them.
  const empty = loaded && teams.length === 0;
  const atLimit = teams.length >= MAX_AGENT_TEAMS;

  const entries = providerInstanceEntriesFor(providers, settings, null);
  const describeModel = (selection: ModelSelection, hiddenModels: "usable" | "unusable") => {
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
      unavailable: agentTeamModelProblem(selection, entries, options, hiddenModels) !== null,
    };
  };

  const supportsFlows = capabilities?.teamFlows === true;
  const templateChoices = supportsStrategies ? (
    <>
      {" "}
      {AGENT_TEAM_TEMPLATES.map((template) => (
        <MenuItem
          key={template.id}
          disabled={atLimit}
          onClick={() => dialog.createFromTemplate(template)}
        >
          <span className="max-w-64 min-w-0">
            <span className="block">{m(template.name)}</span>
            <span className="block text-xs text-muted-foreground">{m(template.description)}</span>
          </span>
        </MenuItem>
      ))}
    </>
  ) : null;
  const teamRows = (
    visibleTeams: ReadonlyArray<AgentTeam>,
    edit: (team: AgentTeam) => void,
    dirty?: (team: AgentTeam) => boolean,
  ) => (
    <>
      {readOnlyReason === undefined ? null : (
        <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
          {readOnlyReason}
        </p>
      )}
      {atLimit && !supportsFlows ? (
        <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
          <T>This environment already has the most teams it can keep. Delete one first.</T>
        </p>
      ) : null}
      {!loaded ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              <T>Loading agent teams…</T>
            </span>
          }
          role="status"
          aria-busy="true"
        />
      ) : teams.length === 0 && !supportsFlows ? (
        <>
          <SettingsRow
            title={<T>No agent teams yet</T>}
            description={
              <T>
                Give your agent named helpers, each with a role, a model and instructions of its
                own.
              </T>
            }
          />
          {(supportsStrategies ? AGENT_TEAM_TEMPLATES : []).map((template) => (
            <SettingsRow
              key={template.id}
              title={m(template.name)}
              description={m(template.description)}
              control={
                <ManagedControl reason={lockedReason}>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canEdit}
                    aria-label={gt`Use template: ${{ name: m(template.name) }}`}
                    onClick={() => dialog.createFromTemplate(template)}
                  >
                    <T>Use template</T>
                  </Button>
                </ManagedControl>
              }
            />
          ))}
          <SettingsRow
            title={<T>From scratch</T>}
            description={<T>Choose the roles and models yourself.</T>}
            control={
              <ManagedControl reason={lockedReason}>
                <Button size="sm" variant="outline" disabled={!canEdit} onClick={dialog.create}>
                  <PlusIcon aria-hidden />
                  <T>New team</T>
                </Button>
              </ManagedControl>
            }
          />
        </>
      ) : (
        visibleTeams.map((team) => (
          <SettingsRow
            key={team.id}
            title={team.name}
            status={
              dirty?.(team) ? (
                <Badge variant="info">
                  <T context="unpublished changes to a team">Draft</T>
                </Badge>
              ) : undefined
            }
            description={<LeadSummary team={team} describeModel={describeModel} />}
            control={
              <ManagedControl reason={lockedReason}>
                <span className="inline-flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canEdit}
                    aria-label={gt`Edit ${{ team: team.name }}`}
                    onClick={() => edit(team)}
                  >
                    {supportsFlows ? (
                      <>
                        <WorkflowIcon aria-hidden />
                        <T>Edit graph</T>
                      </>
                    ) : (
                      <T context="verb, opens the editor">Edit</T>
                    )}
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={!canEdit}
                    aria-label={gt`Delete ${{ team: team.name }}`}
                    onClick={() => setDeleting(team)}
                  >
                    <Trash2Icon aria-hidden />
                  </Button>
                </span>
              </ManagedControl>
            }
          >
            <ul className="flex flex-wrap gap-1.5 pb-3">
              {supportsStrategies && team.strategySkill !== undefined ? (
                <li className="inline-flex max-w-full">
                  <Badge variant="outline" className="max-w-full">
                    <span className="truncate">{gt`Skill: ${{ name: team.strategySkill }}`}</span>
                  </Badge>
                </li>
              ) : null}
              {team.members.map((member) => (
                <MemberBadge
                  key={member.role}
                  member={member}
                  model={describeModel(member.modelSelection, "usable")}
                />
              ))}
            </ul>
          </SettingsRow>
        ))
      )}
    </>
  );

  return (
    <>
      {supportsFlows ? (
        <TeamFlowLibrarySection
          environmentId={environmentId}
          canEdit={canEdit}
          lockedReason={lockedReason}
          namedTeams={teams}
          onPropose={onProposeTeamFlow ?? environmentProposer}
        >
          {teamRows}
        </TeamFlowLibrarySection>
      ) : (
        <SettingsSection
          title={gt`Saved teams`}
          headerAction={
            empty ? null : (
              <ManagedControl reason={lockedReason}>
                <span className="inline-flex items-center gap-1.5">
                  {supportsStrategies ? (
                    <Menu>
                      <MenuTrigger
                        render={<Button size="sm" variant="ghost" disabled={!canEdit || atLimit} />}
                      >
                        <T context="ready-made agent teams to start from">Templates</T>
                        <ChevronDownIcon aria-hidden />
                      </MenuTrigger>
                      <MenuPopup align="end">{templateChoices}</MenuPopup>
                    </Menu>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canEdit || atLimit}
                    onClick={dialog.create}
                  >
                    <PlusIcon aria-hidden />
                    <T>New team</T>
                  </Button>
                </span>
              </ManagedControl>
            )
          }
        >
          {teamRows(teams, dialog.edit)}
        </SettingsSection>
      )}
      {dialog.dialog}
      <DeleteAgentTeamDialog
        environmentId={environmentId}
        team={deleting}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}

function LeadSummary({
  team,
  describeModel,
}: {
  readonly team: AgentTeam;
  readonly describeModel: (
    selection: ModelSelection,
    hiddenModels: "usable" | "unusable",
  ) => { readonly name: string; readonly unavailable: boolean };
}) {
  const gt = useGT();
  if (team.lead === undefined) return <T>Lead: the thread's current model</T>;
  const lead = describeModel(team.lead, "unusable");
  return lead.unavailable
    ? gt`Lead: ${{ model: lead.name }} (unavailable)`
    : gt`Lead: ${{ model: lead.name }}`;
}

function MemberBadge({
  member,
  model,
}: {
  readonly member: AgentTeamMember;
  readonly model: { readonly name: string; readonly unavailable: boolean };
}) {
  const gt = useGT();
  return (
    <li className="inline-flex max-w-full">
      <Badge variant={model.unavailable ? "warning" : "secondary"} className="max-w-full">
        <span className="truncate">
          {[
            member.name,
            model.unavailable ? gt`${{ model: model.name }} (unavailable)` : model.name,
            ...(member.required
              ? [gt({ context: "how often the lead uses a team member" })`Every task`]
              : []),
          ].join(" · ")}
        </span>
      </Badge>
    </li>
  );
}

function DeleteAgentTeamDialog({
  environmentId,
  team,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly team: AgentTeam | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  // The closing dialog keeps its text while it fades out.
  const [shown, setShown] = useState(team);
  if (team !== null && team !== shown) setShown(team);

  const remove = async () => {
    const latest = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
    if (team === null || latest === null) return;
    setBusy(true);
    const result = await save({
      environmentId,
      input: {
        patch: { agentTeams: latest.agentTeams.filter((candidate) => candidate.id !== team.id) },
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't delete ${{ team: team.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    onClose();
    toastManager.add({ type: "success", title: gt`Deleted ${{ team: team.name }}` });
  };

  return (
    <AlertDialog
      open={team !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Delete ${{ team: shown?.name ?? "" }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              Threads that use this team can't send another message until you pick a different team,
              or Auto. This can't be undone.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? <Spinner size="sm" /> : null}
            <T>Delete team</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type {
  AgentTeam,
  EnvironmentId,
  ModelSelection,
  OrchestratorMcpTaskRole,
  ProviderInstanceId,
  RuntimeMode,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { AGENT_TEAM_ROLE_COPY, AGENT_TEAM_ROLES, agentTeamModelProblem } from "../../agentTeams";
import { teamSkillOptions, type TeamSkillOption } from "../../agentTeamSkill";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import {
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOption,
  runtimeModeOptions,
} from "../chat/runtimeModeConfig";
import { TraitsPicker } from "../chat/TraitsPicker";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  agentTeamDraftProblems,
  draftOfTeam,
  draftOfTemplate,
  newMemberDraft,
  newTeamDraft,
  strategySkillName,
  teamOfDraft,
  withTeam,
  type AgentTeamDraft,
  type AgentTeamDraftProblem,
  type AgentTeamMemberDraft,
} from "./agentTeamForm.logic";
import type { AgentTeamTemplate } from "./agentTeamTemplates";
import { scheduledTaskDefaultModel } from "./scheduledTasksSettings.logic";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

const INHERIT_MODE = "inherit";

type ProblemField = AgentTeamDraftProblem["field"];

/** Creating and editing an environment's agent teams. */
export function useAgentTeamDialog(environmentId: EnvironmentId) {
  const [session, setSession] = useState<{
    readonly team: AgentTeam | null;
    /** Where a new team starts, when not from a blank form. */
    readonly template: AgentTeamTemplate | null;
    readonly id: number;
  } | null>(null);
  // Never reset, so a save that finishes late can't close a dialog opened after it.
  const sessions = useRef(0);
  const open = (team: AgentTeam | null, template: AgentTeamTemplate | null) =>
    setSession({ team, template, id: ++sessions.current });
  const dialog = (
    <Dialog
      open={session !== null}
      // A stray click outside must not drop a half-written team.
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) setSession(null);
      }}
    >
      <DialogPopup className="max-w-2xl">
        {session === null ? null : (
          <AgentTeamForm
            key={session.id}
            environmentId={environmentId}
            team={session.team}
            template={session.template}
            onClose={() => setSession((current) => (current?.id === session.id ? null : current))}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
  return {
    create: () => open(null, null),
    createFromTemplate: (template: AgentTeamTemplate) => open(null, template),
    edit: (team: AgentTeam) => open(team, null),
    dialog,
  };
}

function AgentTeamForm({
  environmentId,
  team,
  template,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly team: AgentTeam | null;
  readonly template: AgentTeamTemplate | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const supportsStrategies =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .agentTeamStrategies === true;
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const defaultModel = () =>
    scheduledTaskDefaultModel(
      settings,
      null,
      providerInstanceEntriesFor(providers, settings, null),
    );
  const memberName = (role: OrchestratorMcpTaskRole) => m(AGENT_TEAM_ROLE_COPY[role].memberName);
  const [draft, setDraft] = useState<AgentTeamDraft>(() =>
    team !== null
      ? draftOfTeam(team)
      : template !== null
        ? draftOfTemplate(
            template,
            providerInstanceEntriesFor(providers, settings, null),
            memberName,
            m,
          )
        : newTeamDraft(newMemberDraft([], defaultModel(), memberName)),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problems = attempted ? agentTeamDraftProblems(draft, settings.agentTeams) : [];
  const problemText = (field: ProblemField, key?: number) => {
    const problem = problems.find(
      (candidate) => candidate.field === field && (!("key" in candidate) || candidate.key === key),
    );
    return problem ? <ProblemText problem={problem} /> : null;
  };

  const updateMember = (key: number, patch: Partial<AgentTeamMemberDraft>) =>
    setDraft((current) => ({
      ...current,
      members: current.members.map((member) =>
        member.key === key ? { ...member, ...patch } : member,
      ),
    }));
  const changeRole = (member: AgentTeamMemberDraft, role: OrchestratorMcpTaskRole) =>
    updateMember(member.key, {
      role,
      // A name nobody typed follows the role; a typed one stays.
      ...(member.name === memberName(member.role) ? { name: memberName(role) } : {}),
    });
  const addMember = () =>
    setDraft((current) => {
      const member = newMemberDraft(
        current.members,
        current.members.at(-1)?.modelSelection ?? defaultModel(),
        memberName,
      );
      return member === null ? current : { ...current, members: [...current.members, member] };
    });

  const submit = async (form: HTMLFormElement) => {
    // Saving replaces the list, so it starts from the newest one, not the one this form opened on.
    const latest = appAtomRegistry.get(settingsAtom);
    flushSync(() => setAttempted(true));
    if (latest === null) {
      setFailure(gt`The environment's settings haven't loaded. Try again once it is connected.`);
      return;
    }
    const saved =
      agentTeamDraftProblems(draft, latest.agentTeams).length === 0 ? teamOfDraft(draft) : null;
    if (saved === null) {
      form.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
      return;
    }
    setSaving(true);
    setFailure(null);
    const result = await save({
      environmentId,
      input: { patch: { agentTeams: withTeam(latest.agentTeams, saved) } },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onClose();
    toastManager.add({
      type: "success",
      title:
        team === null ? gt`Created ${{ team: saved.name }}` : gt`Saved ${{ team: saved.name }}`,
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {team === null ? gt`New agent team` : gt`Edit ${{ team: team.name }}`}
        </DialogTitle>
        <DialogDescription>
          <T>
            The lead is the agent you talk to. It hands work to the members, each on its own model.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving) void submit(event.currentTarget);
          }}
        >
          <Field label={<T>Team name</T>} problem={problemText("name")}>
            {(describedBy) => (
              <Input
                value={draft.name}
                autoComplete="off"
                placeholder={gt`For example, Feature crew`}
                aria-invalid={describedBy !== undefined}
                aria-describedby={describedBy}
                onChange={(event) => {
                  const name = event.target.value;
                  setDraft((current) => ({ ...current, name }));
                }}
              />
            )}
          </Field>

          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">
              <T context="the agent that runs a team">Lead</T>
            </legend>
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label={gt`Lead model`}
                value={[draft.lead === null ? "current" : "pinned"]}
                onValueChange={(values) => {
                  const choice = values[0];
                  if (choice === "current") setDraft((current) => ({ ...current, lead: null }));
                  if (choice === "pinned") {
                    setDraft((current) => ({ ...current, lead: current.lead ?? defaultModel() }));
                  }
                }}
              >
                <ToggleGroupItem value="current">
                  <T>Current model</T>
                </ToggleGroupItem>
                <ToggleGroupItem value="pinned">
                  <T>Specific model</T>
                </ToggleGroupItem>
              </ToggleGroup>
              {draft.lead === null ? null : (
                <TeamModelField
                  environmentId={environmentId}
                  label={gt`Lead model`}
                  selection={draft.lead}
                  hiddenModels="unusable"
                  onChange={(lead) => setDraft((current) => ({ ...current, lead }))}
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {draft.lead === null ? (
                <T>The thread keeps the model it already runs on.</T>
              ) : (
                <T>
                  Picking this team switches the thread to this model once. You can still change it
                  after that.
                </T>
              )}
            </p>
          </fieldset>

          {supportsStrategies ? (
            <StrategyField
              environmentId={environmentId}
              leadInstanceId={draft.lead?.instanceId}
              skill={draft.strategySkill}
              problem={problemText("strategy-skill")}
              onChange={(strategySkill) => setDraft((current) => ({ ...current, strategySkill }))}
            />
          ) : null}

          <fieldset className="grid gap-3">
            <legend className="mb-2 text-sm font-medium">
              <T context="the agents in a team">Members</T>
            </legend>
            {draft.members.map((member) => (
              <MemberCard
                key={member.key}
                environmentId={environmentId}
                member={member}
                supportsUseWhen={supportsStrategies}
                takenRoles={draft.members
                  .filter((other) => other.key !== member.key)
                  .map((other) => other.role)}
                problemText={(field) => problemText(field, member.key)}
                onRoleChange={(role) => changeRole(member, role)}
                onChange={(patch) => updateMember(member.key, patch)}
                onRemove={() =>
                  setDraft((current) => ({
                    ...current,
                    members: current.members.filter((other) => other.key !== member.key),
                  }))
                }
              />
            ))}
            {problemText("members")}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={draft.members.length >= AGENT_TEAM_ROLES.length}
                onClick={addMember}
              >
                <PlusIcon aria-hidden />
                <T>Add member</T>
              </Button>
              {draft.members.length >= AGENT_TEAM_ROLES.length ? (
                <p className="text-xs text-muted-foreground">
                  <T>Every role has a member.</T>
                </p>
              ) : null}
            </div>
          </fieldset>
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <div className="me-auto min-w-0 self-center text-sm text-destructive" role="alert">
          {failure ?? problemText("teams")}
        </div>
        <Button type="button" variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form={formId} disabled={saving}>
          {saving ? <Spinner size="sm" /> : null}
          {team === null ? <T>Create team</T> : <T context="verb, stores changes">Save</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

/** What the team offers in the composer: nothing beyond its members, or one of the user's skills. */
function StrategyField({
  environmentId,
  leadInstanceId,
  skill,
  problem,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly leadInstanceId: ProviderInstanceId | undefined;
  readonly skill: string | null;
  readonly problem: ReactNode;
  readonly onChange: (skill: string | null) => void;
}) {
  const gt = useGT();
  const hintId = useId();
  return (
    <fieldset className="grid gap-2" aria-describedby={hintId}>
      <legend className="mb-2 text-sm font-medium">
        <T context="how an agent team works">Strategy</T>
      </legend>
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup
          aria-label={gt({ context: "how an agent team works" })`Strategy`}
          value={[skill === null ? "standard" : "skill"]}
          onValueChange={(values) => {
            if (values[0] === "standard") onChange(null);
            if (values[0] === "skill") onChange(skill ?? "");
          }}
        >
          <ToggleGroupItem value="standard">
            <T context="agent team strategy that uses no skill">Standard</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="skill">
            <T context="agent team strategy that offers an installed skill">Skill</T>
          </ToggleGroupItem>
        </ToggleGroup>
        {skill === null ? null : (
          <StrategySkillInput
            environmentId={environmentId}
            leadInstanceId={leadInstanceId}
            skill={skill}
            invalid={problem !== null}
            onChange={onChange}
          />
        )}
      </div>
      {problem}
      <p className="text-xs text-muted-foreground" id={hintId}>
        {skill === null ? (
          <T>The lead hands out work by T3 Code's usual team rules.</T>
        ) : (
          <T>
            Use the team menu to add this skill to the start of a message. The strategy runs only
            for that task.
          </T>
        )}
      </p>
    </fieldset>
  );
}

function StrategySkillInput({
  environmentId,
  leadInstanceId,
  skill,
  invalid,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly leadInstanceId: ProviderInstanceId | undefined;
  readonly skill: string;
  readonly invalid: boolean;
  readonly onChange: (skill: string) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const projects = useProjects();
  const cwd =
    projects.find((project) => project.environmentId === environmentId && !project.isScratch)
      ?.workspaceRoot ?? null;
  // A pinned lead runs the skill. Without one it is whichever provider the thread uses.
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) =>
      isProviderInstancePickerReady(entry) &&
      (leadInstanceId === undefined || entry.instanceId === leadInstanceId),
  );
  const options = teamSkillOptions(entries, settings.disabledSkills);
  const name = strategySkillName(skill);
  const listed = options.some((option) => option.name === name);
  return (
    <div className="grid min-w-0 flex-1 basis-60 gap-1.5">
      {entries.map((entry) => (
        <LoadProviderSkills
          key={entry.instanceId}
          environmentId={environmentId}
          entry={entry}
          cwd={cwd}
        />
      ))}
      <Autocomplete
        items={options}
        itemToStringValue={(option: TeamSkillOption) => option.name}
        openOnInputClick
        value={skill}
        onValueChange={onChange}
        // A chosen skill still shows the others when the list opens again.
        {...(listed ? { filter: null } : {})}
      >
        <AutocompleteInput
          aria-label={gt`Strategy skill`}
          aria-invalid={invalid}
          autoComplete="off"
          spellCheck={false}
          showTrigger
          size="sm"
          placeholder="orchestration:ship"
        />
        <AutocompletePopup>
          <AutocompleteEmpty>
            <T>No match. You can save the name and check availability in the thread.</T>
          </AutocompleteEmpty>
          <AutocompleteList scrollAreaClassName="max-h-64">
            {(option: TeamSkillOption) => (
              <AutocompleteItem key={option.name} value={option}>
                <span className="min-w-0 flex-1 truncate">{option.name}</span>
                {entries.length > 1 ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {option.providers.join(", ")}
                  </span>
                ) : null}
              </AutocompleteItem>
            )}
          </AutocompleteList>
        </AutocompletePopup>
      </Autocomplete>
      {name === "" || listed || invalid ? null : (
        <p className="text-xs text-warning">
          <T>This skill isn't listed here now. The composer checks it in the thread's project.</T>
        </p>
      )}
    </div>
  );
}

/** Providers send their skills per folder and on request, so the list asks with a project's. */
function LoadProviderSkills({
  environmentId,
  entry,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: ProviderInstanceEntry;
  readonly cwd: string | null;
}) {
  useProviderWorkspaceSnapshotRefresh({
    environmentId,
    gitCwd: cwd,
    instanceId: entry.instanceId,
  });
  return null;
}

function MemberCard({
  environmentId,
  member,
  supportsUseWhen,
  takenRoles,
  problemText,
  onRoleChange,
  onChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly member: AgentTeamMemberDraft;
  readonly supportsUseWhen: boolean;
  readonly takenRoles: ReadonlyArray<OrchestratorMcpTaskRole>;
  readonly problemText: (field: ProblemField) => ReactNode;
  readonly onRoleChange: (role: OrchestratorMcpTaskRole) => void;
  readonly onChange: (patch: Partial<AgentTeamMemberDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const requiredId = useId();
  const roleItems = AGENT_TEAM_ROLES.map((role) => ({
    value: role,
    label: m(AGENT_TEAM_ROLE_COPY[role].label),
  }));
  const memberLabel = member.name.trim() || m(AGENT_TEAM_ROLE_COPY[member.role].label);
  return (
    <div
      role="group"
      aria-label={memberLabel}
      className="grid gap-3 rounded-lg border border-border/70 p-3"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label={<T context="what a team member does">Role</T>}
            problem={problemText("member-role")}
          >
            {(describedBy) => (
              <Select
                items={roleItems}
                value={member.role}
                onValueChange={(role) => {
                  if (role !== null) onRoleChange(role);
                }}
              >
                <SelectTrigger
                  aria-label={gt`Role of ${{ member: memberLabel }}`}
                  aria-invalid={describedBy !== undefined}
                  aria-describedby={describedBy}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {roleItems.map((item) => (
                    <SelectItem
                      key={item.value}
                      value={item.value}
                      disabled={takenRoles.includes(item.value)}
                    >
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}
          </Field>
          <Field
            label={<T context="a team member's display name">Name</T>}
            problem={problemText("member-name")}
          >
            {(describedBy) => (
              <Input
                value={member.name}
                autoComplete="off"
                aria-invalid={describedBy !== undefined}
                aria-describedby={describedBy}
                onChange={(event) => onChange({ name: event.target.value })}
              />
            )}
          </Field>
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Remove ${{ member: memberLabel }}`}
          onClick={onRemove}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {m(AGENT_TEAM_ROLE_COPY[member.role].description)}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid content-start gap-1.5 text-sm">
          <span className="font-medium">
            <T context="the AI model a team member runs on">Model</T>
          </span>
          <TeamModelField
            environmentId={environmentId}
            label={gt`Model of ${{ member: memberLabel }}`}
            selection={member.modelSelection}
            suggestedModel={member.suggestedModel}
            hiddenModels="usable"
            onChange={(modelSelection) => onChange({ modelSelection })}
          />
          {problemText("member-model")}
        </div>
        <MemberModeField
          environmentId={environmentId}
          memberLabel={memberLabel}
          instanceId={member.modelSelection?.instanceId}
          runtimeMode={member.runtimeMode}
          onChange={(runtimeMode) => onChange({ runtimeMode })}
        />
      </div>
      {supportsUseWhen ? (
        <Field
          label={<T context="when the lead should use a team member">When to use</T>}
          hint={<T>The lead reads this to decide when to hand this member work.</T>}
          problem={problemText("member-use-when")}
        >
          {(describedBy) => (
            <Input
              value={member.useWhen}
              autoComplete="off"
              placeholder={gt`Optional. For example, after a change is finished.`}
              aria-invalid={problemText("member-use-when") !== null}
              aria-describedby={describedBy}
              onChange={(event) => onChange({ useWhen: event.target.value })}
            />
          )}
        </Field>
      ) : null}
      <Field
        label={<T context="standing instructions for a team member">Instructions</T>}
        hint={supportsUseWhen ? <T>Only this member reads these, not the lead.</T> : undefined}
        problem={problemText("member-instructions")}
      >
        {(describedBy) => (
          <Textarea
            value={member.instructions}
            rows={2}
            className="[&_textarea]:max-h-48"
            placeholder={gt`Optional. How this member should work, every time.`}
            aria-invalid={problemText("member-instructions") !== null}
            aria-describedby={describedBy}
            onChange={(event) => onChange({ instructions: event.target.value })}
          />
        )}
      </Field>
      <div className="flex items-start justify-between gap-4">
        <label htmlFor={requiredId} className="grid min-w-0 gap-0.5 text-sm">
          <span className="font-medium">
            <T context="the lead must use this team member">Required</T>
          </span>
          <span className="text-xs text-muted-foreground" id={`${requiredId}-description`}>
            <T>
              The lead must use this member on every task you give it. T3 Code warns you when it
              didn't.
            </T>
          </span>
        </label>
        <Switch
          id={requiredId}
          size="sm"
          checked={member.required}
          aria-describedby={`${requiredId}-description`}
          onCheckedChange={(required) => onChange({ required })}
        />
      </div>
    </div>
  );
}

function MemberModeField({
  environmentId,
  memberLabel,
  instanceId,
  runtimeMode,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly memberLabel: string;
  readonly instanceId: ProviderInstanceId | undefined;
  readonly runtimeMode: RuntimeMode | null;
  readonly onChange: (runtimeMode: RuntimeMode | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const hintId = useId();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const supportedModes = resolveCompatibleRuntimeMode(
    "approval-required",
    providers.find((provider) => provider.instanceId === instanceId)?.supportedRuntimeModes,
  ).modes;
  const unsupported = runtimeMode !== null && !supportedModes.includes(runtimeMode);
  const items = [
    { value: INHERIT_MODE, label: gt`Same as the thread` },
    ...runtimeModeOptions
      .filter((mode) => supportedModes.includes(mode) || mode === runtimeMode)
      .map((mode) => ({ value: mode, label: resolveRuntimeModeOption(mode, m).label })),
  ];
  return (
    <div className="grid min-w-0 content-start gap-1.5 text-sm">
      <span className="font-medium">
        <T>Permissions</T>
      </span>
      <Select
        items={items}
        value={runtimeMode ?? INHERIT_MODE}
        onValueChange={(value) =>
          onChange(value === INHERIT_MODE || value === null ? null : (value as RuntimeMode))
        }
      >
        <SelectTrigger
          aria-label={gt`Permissions of ${{ member: memberLabel }}`}
          aria-describedby={hintId}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <span
        id={hintId}
        className={unsupported ? "text-xs text-warning" : "text-xs text-muted-foreground"}
      >
        {unsupported ? (
          <T>This member's provider doesn't offer this mode. Pick another one.</T>
        ) : (
          <T>A limit. The member never gets more access than the thread.</T>
        )}
      </span>
    </div>
  );
}

/** The provider, model and options picker, showing a model that can't run as it was saved. */
function TeamModelField({
  environmentId,
  label,
  selection,
  suggestedModel,
  hiddenModels,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selection: ModelSelection | null;
  readonly suggestedModel?: string | undefined;
  readonly hiddenModels: "usable" | "unusable";
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);
  const problem =
    selection === null
      ? null
      : agentTeamModelProblem(selection, entries, modelOptionsByInstance, hiddenModels);
  const model = selection?.model ?? "";
  // The picker shows another model for one it can't find, so name the saved one ourselves.
  const triggerLabel =
    selection === null
      ? gt`Choose a model`
      : problem === null
        ? undefined
        : gt`${{ model }} (Unavailable)`;
  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={
            selection?.instanceId ?? entries[0]?.instanceId ?? ("" as ProviderInstanceId)
          }
          model={model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptionsByInstance}
          isComposerOwned={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          {...(triggerLabel === undefined ? {} : { triggerLabel })}
          triggerAriaLabel={`${label}: ${triggerLabel ?? model}`}
          onInstanceModelChange={(instanceId, nextModel) => {
            if (instanceId === selection?.instanceId && nextModel === selection.model) return;
            onChange(createModelSelection(instanceId, nextModel));
          }}
        />
        {selection !== null && entry && problem === null ? (
          <TraitsPicker
            provider={entry.driverKind}
            models={entry.models}
            model={selection.model}
            modelOptions={selection.options ?? []}
            allowPromptInjectedEffort={false}
            includePlanAgent={selectsPlanAgent(selection.options)}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onModelOptionsChange={(options) =>
              onChange(createModelSelection(selection.instanceId, selection.model, options))
            }
          />
        ) : null}
      </div>
      {selection === null && suggestedModel !== undefined ? (
        <p className="text-xs text-warning">
          <T>
            The template suggests <Var>{suggestedModel}</Var>, but T3 Code didn't find it on exactly
            one ready Claude account. Choose a model.
          </T>
        </p>
      ) : null}
      {problem === null ? null : (
        <p className="text-xs text-warning">
          {problem === "provider" ? (
            <T>Its provider isn't ready on this environment.</T>
          ) : (
            <T>This environment doesn't offer this model now.</T>
          )}
        </p>
      )}
    </div>
  );
}

function Field({
  label,
  hint,
  problem,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly problem: ReactNode;
  /** Takes the id of the problem or hint, which describes the control rather than naming it. */
  readonly children: (describedBy: string | undefined) => ReactNode;
}) {
  const problemId = useId();
  const hintId = useId();
  return (
    <div className="grid min-w-0 content-start gap-1.5 text-sm">
      <label className="grid min-w-0 gap-1.5">
        <span className="font-medium">{label}</span>
        {children(problem !== null ? problemId : hint === undefined ? undefined : hintId)}
      </label>
      {hint === undefined ? null : (
        <span id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </span>
      )}
      {problem === null ? null : <span id={problemId}>{problem}</span>}
    </div>
  );
}

function ProblemText({ problem }: { readonly problem: AgentTeamDraftProblem }) {
  return (
    <span className="text-xs text-destructive">
      <ProblemMessage problem={problem} />
    </span>
  );
}

function ProblemMessage({ problem }: { readonly problem: AgentTeamDraftProblem }) {
  switch (problem.field) {
    case "name":
      return problem.reason === "missing" ? (
        <T>Name the team.</T>
      ) : problem.reason === "taken" ? (
        <T>Another team already has this name.</T>
      ) : (
        <T>Use a shorter name, up to 80 characters.</T>
      );
    case "strategy-skill":
      return problem.reason === "missing" ? (
        <T>Choose a skill, or go back to Standard.</T>
      ) : (
        <T>
          Use the skill's exact name, such as <code>orchestration:ship</code>.
        </T>
      );
    case "members":
      return <T>Add at least one member.</T>;
    case "teams":
      return <T>This environment already has the most teams it can keep. Delete one first.</T>;
    case "member-name":
      return problem.reason === "missing" ? (
        <T>Name this member.</T>
      ) : problem.reason === "duplicate" ? (
        <T>Another member already has this name.</T>
      ) : (
        <T>Use a shorter name, up to 80 characters.</T>
      );
    case "member-role":
      return <T>Another member already has this role.</T>;
    case "member-model":
      return <T>Choose a model for this member.</T>;
    case "member-use-when":
      return <T>Shorten this to 500 characters.</T>;
    case "member-instructions":
      return <T>Shorten the instructions to 4,000 characters.</T>;
  }
}

import { useAtomValue } from "@effect/atom-react";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestratorMcpTaskRole } from "@t3tools/contracts/agentTeam";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlusIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { AGENT_TEAM_ROLE_COPY, AGENT_TEAM_ROLES, agentTeamModelProblem } from "../../agentTeams";
import { teamSkillOptions, type TeamSkillOption } from "../../agentTeamSkill";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import {
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { useManagedPolicy } from "../../state/managedPolicy";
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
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
  membersWithHiddenProblems,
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
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

const INHERIT_MODE = "inherit";

type ProblemField = AgentTeamDraftProblem["field"];

/**
 * Creating and editing an environment's agent teams. With `onCreated`, a new team is also put to
 * use: the callback gets it once it is saved, unless the dialog was closed or its owner unmounted
 * first. So unmount the owner when what the team is chosen for changes.
 */
export function useAgentTeamDialog(
  environmentId: EnvironmentId,
  onCreated?: (team: AgentTeam) => void,
) {
  const [session, setSession] = useState<{
    readonly environmentId: EnvironmentId;
    readonly team: AgentTeam | null;
    /** Where a new team starts, when not from a blank form. */
    readonly template: AgentTeamTemplate | null;
    readonly id: number;
  } | null>(null);
  // A draft's models belong to the environment it was opened on.
  if (session !== null && session.environmentId !== environmentId) setSession(null);
  // Never reset, so a save that finishes late can't close a dialog opened after it.
  const sessions = useRef(0);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a save can outlive the owner, and only its unmount says so
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const open = (team: AgentTeam | null, template: AgentTeamTemplate | null) =>
    setSession({ environmentId, team, template, id: ++sessions.current });
  const finish = useStableCallback((id: number, saved: AgentTeam) => {
    if (!mounted.current || session?.id !== id) return;
    setSession(null);
    if (session.team === null) onCreated?.(saved);
  });
  const dialog = (
    <Dialog
      open={session !== null}
      // A stray click outside must not drop a half-written team.
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) setSession(null);
      }}
    >
      <DialogPopup className="max-w-3xl">
        {session === null ? null : (
          <AgentTeamForm
            key={session.id}
            environmentId={environmentId}
            team={session.team}
            template={session.template}
            usedOnCreate={onCreated !== undefined}
            onClose={() => setSession(null)}
            onSaved={(saved) => finish(session.id, saved)}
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
  usedOnCreate,
  onClose,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly team: AgentTeam | null;
  readonly template: AgentTeamTemplate | null;
  readonly usedOnCreate: boolean;
  readonly onClose: () => void;
  readonly onSaved: (team: AgentTeam) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const useHintId = useId();
  const addMemberRef = useRef<HTMLButtonElement>(null);
  const managedPolicy = useManagedPolicy(environmentId);
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const supportsStrategies = capabilities?.agentTeamStrategies === true;
  const roles =
    capabilities?.agentTeamAdvisor === true
      ? AGENT_TEAM_ROLES
      : AGENT_TEAM_ROLES.filter((role) => role !== "advisor");
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const defaultModel = () =>
    scheduledTaskDefaultModel({ settings, providers, managedPolicy }, null);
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
        : newTeamDraft(newMemberDraft([], defaultModel(), memberName, roles)),
  );
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const creatingToUse = usedOnCreate && team === null;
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
  const removeMember = (key: number) => {
    flushSync(() =>
      setDraft((current) => ({
        ...current,
        members: current.members.filter((member) => member.key !== key),
      })),
    );
    addMemberRef.current?.focus();
  };
  const addMember = () =>
    setDraft((current) => {
      const member = newMemberDraft(
        current.members,
        current.members.at(-1)?.modelSelection ?? defaultModel(),
        memberName,
        roles,
      );
      return member === null ? current : { ...current, members: [...current.members, member] };
    });

  const submit = async (form: HTMLFormElement) => {
    // Saving replaces the list, so it starts from the newest one, not the one this form opened on.
    const latest = appAtomRegistry.get(settingsAtom);
    const found = latest === null ? [] : agentTeamDraftProblems(draft, latest.agentTeams);
    flushSync(() => {
      setAttempted(true);
      setFailure(null);
      setExpanded((current) => new Set([...current, ...membersWithHiddenProblems(found)]));
    });
    if (latest === null) {
      setFailure(gt`The environment's settings haven't loaded. Try again once it is connected.`);
      return;
    }
    const saved = found.length === 0 ? teamOfDraft(draft) : null;
    if (saved === null) {
      form
        .querySelector<HTMLElement>("[aria-invalid='true'], [data-invalid] button:not(:disabled)")
        ?.focus();
      return;
    }
    setSaving(true);
    const result = await save({
      environmentId,
      input: { patch: { agentTeams: withTeam(latest.agentTeams, saved) } },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onSaved(saved);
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
          className="grid gap-4"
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

          <div className="divide-y divide-border/60 rounded-lg border border-border/70">
            <div
              role="group"
              aria-label={gt({ context: "the agent that runs a team" })`Lead`}
              className="grid gap-1.5 rounded-t-lg bg-muted/30 p-3 sm:py-2.5"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium max-sm:basis-full sm:w-40">
                  <T context="the agent that runs a team">Lead</T>
                </span>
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
              {draft.lead === null ? null : (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Picking this team switches the thread to this model once. You can still change
                    it after that.
                  </T>
                </p>
              )}
            </div>
            {draft.members.map((member) => (
              <MemberRow
                key={member.key}
                environmentId={environmentId}
                member={member}
                defaultName={memberName(member.role)}
                supportsUseWhen={supportsStrategies}
                roles={roles}
                takenRoles={draft.members
                  .filter((other) => other.key !== member.key)
                  .map((other) => other.role)}
                problemText={(field) => problemText(field, member.key)}
                expanded={expanded.has(member.key)}
                onExpandedChange={(open) =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (open) next.add(member.key);
                    else next.delete(member.key);
                    return next;
                  })
                }
                onRoleChange={(role) => changeRole(member, role)}
                onChange={(patch) => updateMember(member.key, patch)}
                onRemove={() => removeMember(member.key)}
              />
            ))}
          </div>

          <div className="grid gap-2">
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-1"
              data-invalid={problemText("members") === null ? undefined : ""}
            >
              <Button
                ref={addMemberRef}
                type="button"
                size="sm"
                variant="outline"
                disabled={draft.members.length >= roles.length}
                onClick={addMember}
              >
                <PlusIcon aria-hidden />
                <T>Add member</T>
              </Button>
              {problemText("members")}
              {draft.members.length >= roles.length ? (
                <p className="text-xs text-muted-foreground">
                  <T>Every role has a member.</T>
                </p>
              ) : null}
            </div>
            {supportsStrategies ? (
              <SkillField
                environmentId={environmentId}
                leadInstanceId={draft.lead?.instanceId}
                skill={draft.strategySkill}
                problem={problemText("strategy-skill")}
                onChange={(strategySkill) => setDraft((current) => ({ ...current, strategySkill }))}
              />
            ) : null}
          </div>
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <div className="min-w-0 self-center text-sm sm:flex-1">
          <div className="text-destructive" role="alert">
            {failure ?? problemText("teams")}
          </div>
          {creatingToUse ? (
            <p id={useHintId} className="text-xs text-muted-foreground">
              <T>Saves the team and chooses it for this thread.</T>
            </p>
          ) : null}
        </div>
        <Button type="button" variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={saving}
          aria-describedby={creatingToUse ? useHintId : undefined}
        >
          {saving ? <Spinner size="sm" /> : null}
          {creatingToUse ? (
            <T>Create and use</T>
          ) : team === null ? (
            <T>Create team</T>
          ) : (
            <T context="verb, stores changes">Save</T>
          )}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The skill the team offers in the composer, folded to one button until someone wants it. */
function SkillField({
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
  const rootRef = useRef<HTMLDivElement>(null);
  // The button that was pressed goes away, so focus moves to what replaced it.
  const swap = (next: string | null) => {
    flushSync(() => onChange(next));
    rootRef.current?.querySelector<HTMLElement>("input, button")?.focus();
  };
  if (skill === null) {
    return (
      <div ref={rootRef} className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          aria-describedby={hintId}
          onClick={() => swap("")}
        >
          <PlusIcon aria-hidden />
          <T context="agent team strategy that offers an installed skill">Skill</T>
        </Button>
        <p id={hintId} className="min-w-0 text-xs text-muted-foreground">
          <T>Optional. One skill you can run on a task from the team menu.</T>
        </p>
      </div>
    );
  }
  return (
    <div ref={rootRef} className="grid gap-1.5">
      <div className="flex items-start gap-2">
        <span className="flex h-8 shrink-0 items-center text-sm font-medium sm:h-7">
          <T context="agent team strategy that offers an installed skill">Skill</T>
        </span>
        <StrategySkillInput
          environmentId={environmentId}
          leadInstanceId={leadInstanceId}
          skill={skill}
          invalid={problem !== null}
          describedBy={hintId}
          onChange={onChange}
        />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Remove skill`}
          onClick={() => swap(null)}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <p id={hintId} className="text-xs text-muted-foreground">
        {problem ?? (
          <T>Add this skill to a message from the team menu. It runs only for that task.</T>
        )}
      </p>
    </div>
  );
}

function StrategySkillInput({
  environmentId,
  leadInstanceId,
  skill,
  invalid,
  describedBy,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly leadInstanceId: ProviderInstanceId | undefined;
  readonly skill: string;
  readonly invalid: boolean;
  readonly describedBy: string;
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
    <div className="grid min-w-0 max-w-sm flex-1 gap-1.5">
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
          aria-describedby={describedBy}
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

function MemberRow({
  environmentId,
  member,
  defaultName,
  supportsUseWhen,
  roles,
  takenRoles,
  problemText,
  expanded,
  onExpandedChange,
  onRoleChange,
  onChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly member: AgentTeamMemberDraft;
  readonly defaultName: string;
  readonly supportsUseWhen: boolean;
  readonly roles: ReadonlyArray<OrchestratorMcpTaskRole>;
  readonly takenRoles: ReadonlyArray<OrchestratorMcpTaskRole>;
  readonly problemText: (field: ProblemField) => ReactNode;
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly onRoleChange: (role: OrchestratorMcpTaskRole) => void;
  readonly onChange: (patch: Partial<AgentTeamMemberDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const requiredId = useId();
  const requiredHintId = useId();
  const roleProblemId = useId();
  // Keeps the note in place while a rejected one is being fixed.
  const [editingUseWhen, setEditingUseWhen] = useState(false);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const roleItems = roles.map((role) => ({
    value: role,
    label: m(AGENT_TEAM_ROLE_COPY[role].label),
    description: m(AGENT_TEAM_ROLE_COPY[role].description),
  }));
  const typedName = member.name.trim();
  const memberLabel = typedName || m(AGENT_TEAM_ROLE_COPY[member.role].label);
  const roleProblem = problemText("member-role");
  const modelProblem = problemText("member-model");
  const useWhenProblem = problemText("member-use-when");
  // A member used on every task needs no condition, but a note that blocks saving must be reachable.
  const showUseWhen =
    supportsUseWhen && (!member.required || editingUseWhen || useWhenProblem !== null);
  const { runtimeMode } = member;
  const modes = memberModes(providers, member.modelSelection?.instanceId);
  // What the collapsed row would otherwise hide.
  const changes = [
    ...(typedName === "" || typedName === defaultName ? [] : [typedName]),
    ...(runtimeMode === null
      ? []
      : [gt`Permissions: ${{ mode: resolveRuntimeModeOption(runtimeMode, m).label }}`]),
    ...(member.required
      ? [gt({ context: "how often the lead uses a team member" })`Every task`]
      : []),
  ];
  return (
    <Collapsible
      open={expanded}
      onOpenChange={onExpandedChange}
      role="group"
      aria-label={memberLabel}
    >
      <div className="grid gap-1.5 p-3 sm:py-2.5">
        <div className="flex flex-wrap items-start gap-2">
          <div className="grid gap-1.5 max-sm:basis-full sm:w-40">
            <Select
              items={roleItems}
              value={member.role}
              onValueChange={(role) => {
                if (role !== null) onRoleChange(role);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`Role of ${{ member: memberLabel }}`}
                aria-invalid={roleProblem !== null}
                aria-describedby={roleProblem === null ? undefined : roleProblemId}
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
                    <span className="block">{item.label}</span>
                    <span className="block text-xs text-muted-foreground">{item.description}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {roleProblem === null ? null : <span id={roleProblemId}>{roleProblem}</span>}
          </div>
          <div
            className="grid min-w-0 gap-1.5 max-sm:basis-full sm:flex-1"
            data-invalid={modelProblem === null ? undefined : ""}
          >
            <TeamModelField
              environmentId={environmentId}
              label={gt`Model of ${{ member: memberLabel }}`}
              selection={member.modelSelection}
              suggestedModel={member.suggestedModel}
              hiddenModels="usable"
              onChange={(modelSelection) => onChange({ modelSelection })}
            />
            {modelProblem}
          </div>
          <div className="flex min-h-7 items-center gap-1.5 max-sm:flex-1">
            <span className="max-sm:ms-auto">
              <CollapsibleTrigger
                render={<Button type="button" size="sm" variant="ghost-muted" />}
                aria-label={gt`Details for ${{ member: memberLabel }}`}
              >
                <T>Details</T>
                <ChevronDownIcon
                  aria-hidden
                  className={cn(
                    "transition-transform motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                />
              </CollapsibleTrigger>
            </span>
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
        </div>
        {expanded || changes.length === 0 ? null : (
          <p
            className={cn(
              "text-xs wrap-anywhere",
              runtimeMode !== null && !modes.includes(runtimeMode)
                ? "text-warning"
                : "text-muted-foreground",
            )}
          >
            {changes.join(" · ")}
          </p>
        )}
        {/* Unanimated, so a problem found inside takes focus where it stays. */}
        <CollapsiblePanel animate={false}>
          <div className="grid gap-3 pt-1.5">
            <div className="grid gap-3 sm:grid-cols-2">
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
              <MemberModeField
                memberLabel={memberLabel}
                supportedModes={modes}
                runtimeMode={runtimeMode}
                onChange={(next) => onChange({ runtimeMode: next })}
              />
            </div>
            <div className="grid gap-1.5 text-sm">
              <div className="flex items-center gap-2">
                <Switch
                  id={requiredId}
                  size="sm"
                  checked={member.required}
                  aria-label={gt`Always involve ${{ member: memberLabel }}`}
                  aria-describedby={requiredHintId}
                  onCheckedChange={(required) => {
                    setEditingUseWhen(false);
                    onChange({ required });
                  }}
                />
                <label htmlFor={requiredId} className="cursor-pointer font-medium select-none">
                  <T context="the lead uses this team member on every task">Always involve</T>
                </label>
              </div>
              <div id={requiredHintId} className="grid gap-1 text-xs text-muted-foreground">
                <p>
                  <T>Include this member on every task, even a quick question.</T>
                </p>
                {member.required && supportsUseWhen && member.useWhen !== "" ? (
                  <p>
                    <T>Your condition applies again when you turn this off.</T>
                  </p>
                ) : null}
              </div>
            </div>
            {showUseWhen ? (
              <Field
                label={<T context="when the lead should use a team member">When to use</T>}
                hint={<T>Leave blank to let the lead decide based on the role.</T>}
                problem={useWhenProblem}
              >
                {(describedBy) => (
                  <Input
                    value={member.useWhen}
                    autoComplete="off"
                    placeholder={m(AGENT_TEAM_ROLE_COPY[member.role].description)}
                    aria-invalid={useWhenProblem !== null}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      setEditingUseWhen(true);
                      onChange({ useWhen: event.target.value });
                    }}
                  />
                )}
              </Field>
            ) : null}
            <Field
              label={<T context="standing instructions for a team member">Instructions</T>}
              hint={
                supportsUseWhen ? <T>Only this member reads these, not the lead.</T> : undefined
              }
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
          </div>
        </CollapsiblePanel>
      </div>
    </Collapsible>
  );
}

/** The permission modes the member's provider offers. */
export function memberModes(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId | undefined,
): ReadonlyArray<RuntimeMode> {
  return resolveCompatibleRuntimeMode(
    "approval-required",
    providers.find((provider) => provider.instanceId === instanceId)?.supportedRuntimeModes,
  ).modes;
}

function MemberModeField({
  memberLabel,
  supportedModes,
  runtimeMode,
  onChange,
}: {
  readonly memberLabel: string;
  readonly supportedModes: ReadonlyArray<RuntimeMode>;
  readonly runtimeMode: RuntimeMode | null;
  readonly onChange: (runtimeMode: RuntimeMode | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const hintId = useId();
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
export function TeamModelField({
  environmentId,
  label,
  selection,
  suggestedModel,
  hiddenModels,
  drivers,
  composer = false,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selection: ModelSelection | null;
  readonly suggestedModel?: string | undefined;
  readonly hiddenModels: "usable" | "unusable";
  /** Offers only these providers' models. */
  readonly drivers?: ReadonlyArray<ProviderDriverKind>;
  readonly composer?: boolean;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (candidate) => drivers === undefined || drivers.includes(candidate.driverKind),
  );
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
  const control = composer
    ? {
        size: "xs" as const,
        triggerClassName: "min-w-0 shrink px-1 text-xs [&_[data-composer-control-label]]:truncate",
      }
    : { triggerClassName: SETTINGS_PICKER_TRIGGER_CLASSNAME };
  // The picker shows another model for one it can't find, so name the saved one ourselves.
  const triggerLabel =
    selection === null
      ? gt`Choose a model`
      : problem === null
        ? undefined
        : gt`${{ model }} (Unavailable)`;
  return (
    <div className="grid min-w-0 gap-1.5">
      <div
        className={
          composer
            ? "flex min-w-0 items-center gap-0.5"
            : "flex min-w-0 flex-wrap items-center gap-1.5"
        }
      >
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
          {...control}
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
            {...control}
            onModelOptionsChange={(options) =>
              onChange(createModelSelection(selection.instanceId, selection.model, options))
            }
          />
        ) : null}
      </div>
      {selection === null && suggestedModel !== undefined ? (
        <p className="text-xs text-warning">{gt`Suggested: ${{ model: suggestedModel }}`}</p>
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
        <T>Choose a skill, or remove it.</T>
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

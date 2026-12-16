import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { buildStarterTeamFlow } from "@t3tools/client-runtime/team-flows";
import {
  importTeamFlowFile,
  isTextOnlyTeamFlowAgent,
  MAX_TEAM_FLOW_JSON_BYTES,
  teamFlowUsesExecution,
  type AgentTeam,
  type EnvironmentId,
  type ModelSelection,
  type TeamFlowFile as TeamFlowFileType,
  type TeamFlowSummary,
  TeamFlowFile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ArchiveRestoreIcon, ChevronDownIcon, PlusIcon, UploadIcon } from "lucide-react";
import { lazy, type ReactNode, Suspense, useContext, useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { TeamModelField } from "../settings/AgentTeamDialog";
import { blankTeamFlow, teamFlowOfAgentTeam } from "../settings/agentTeamForm.logic";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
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
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  createUnpublishedDraft,
  ensurePublishedDraft,
  isDetachedTeamFlowDraft,
  isTeamFlowDraftDirty,
  openTeamFlowStudio,
  teamFlowDraftKey,
  useOpenTeamFlowStudio,
  useTeamFlowDrafts,
} from "./teamFlowDrafts";
import { useIssueExplanation } from "./useIssueExplanation";
import {
  TEAM_FLOW_EDITOR_DRIVERS,
  useTeamFlowExecutionSupported,
  useTeamFlowModels,
} from "./useTeamFlowModels";
import type { TeamFlowProposeHandler } from "./TeamFlowChat";

const TeamFlowStudio = lazy(() =>
  import("./TeamFlowStudio").then((module) => ({ default: module.TeamFlowStudio })),
);

const decodeFile = Schema.decodeUnknownExit(TeamFlowFile);

/**
 * Opens a published team's latest version in the studio, keeping a draft already in progress.
 * Resolves to false when the version couldn't be read.
 */
async function openPublishedTeamFlow(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  flow: Pick<TeamFlowSummary, "id" | "version">,
): Promise<boolean> {
  const exit = await Effect.runPromiseExit(
    AtomRegistry.getResult(
      registry,
      serverEnvironment.teamFlowVersion({
        environmentId,
        input: { id: flow.id, version: flow.version },
      }),
      { suspendOnWaiting: true },
    ),
  );
  if (Exit.isFailure(exit)) return false;
  openTeamFlowStudio(ensurePublishedDraft(environmentId, exit.value));
  return true;
}

export interface TeamFlowLibrarySectionProps {
  readonly environmentId: EnvironmentId;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly namedTeams: ReadonlyArray<AgentTeam>;
  readonly roleChoices: ReactNode;
  readonly children: ReactNode;
  /** The editor assistant, wired by the caller; the studio works without it. */
  readonly onPropose?: TeamFlowProposeHandler;
}

type Creating =
  | { readonly kind: "starter" }
  | { readonly kind: "blank" }
  | { readonly kind: "named"; readonly team: AgentTeam };

/** One library for saved teams, drafts and versioned graphs. */
export function TeamFlowLibrarySection({
  environmentId,
  canEdit,
  lockedReason,
  namedTeams,
  roleChoices,
  children,
  onPropose,
}: TeamFlowLibrarySectionProps) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const live = useAtomValue(serverEnvironment.teamFlowsLive({ environmentId, input: {} }));
  const catalog = Option.getOrUndefined(AsyncResult.value(live));
  const drafts = useTeamFlowDrafts();
  const openKey = useOpenTeamFlowStudio();
  const restore = useAtomCommand(serverEnvironment.restoreTeamFlow, { reportFailure: false });
  const [creating, setCreating] = useState<Creating | null>(null);
  const [importing, setImporting] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const prefix = `${environmentId}:`;
  const studioKey = openKey !== null && openKey.startsWith(prefix) ? openKey : null;
  // Drafts no row of the catalog opens: new teams, and drafts made apart from a team's own.
  const unpublished = [...drafts.values()].filter(
    (draft) =>
      draft.environmentId === environmentId &&
      (draft.flowId === null || isDetachedTeamFlowDraft(draft)),
  );
  const writable = canEdit && lockedReason === undefined;

  const open = async (flow: TeamFlowSummary) => {
    setOpening(flow.id);
    const ok = await openPublishedTeamFlow(registry, environmentId, flow);
    setOpening(null);
    if (!ok) toastManager.add({ type: "error", title: gt`Couldn't open ${{ team: flow.name }}` });
  };

  const newMenu = (
    <ManagedControl reason={lockedReason}>
      <span className="inline-flex max-w-full flex-wrap items-center gap-1.5">
        <Button size="sm" variant="ghost" disabled={!writable} onClick={() => setImporting(true)}>
          <UploadIcon aria-hidden />
          <T context="verb, reads a team from a file">Import</T>
        </Button>
        <Menu>
          <MenuTrigger render={<Button size="sm" variant="outline" disabled={!writable} />}>
            <PlusIcon aria-hidden />
            <T>New team</T>
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => setCreating({ kind: "starter" })}>
              <span className="max-w-72 min-w-0">
                <span className="block">
                  <T>Starter team</T>
                </span>
                <span className="block text-xs text-muted-foreground">
                  <T>
                    Answer questions in chat. For code changes, build first, then test and review in
                    parallel.
                  </T>
                </span>
              </span>
            </MenuItem>
            <MenuItem onClick={() => setCreating({ kind: "blank" })}>
              <span className="max-w-72 min-w-0">
                <span className="block">
                  <T>From scratch</T>
                </span>
                <span className="block text-xs text-muted-foreground">
                  <T>One agent that works on the message and answers.</T>
                </span>
              </span>
            </MenuItem>
            {namedTeams.length === 0 ? null : (
              <>
                <MenuSeparator />
                <MenuGroup>
                  <MenuGroupLabel>
                    <T>Copy a named team</T>
                  </MenuGroupLabel>
                  {namedTeams.map((team) => (
                    <MenuItem key={team.id} onClick={() => setCreating({ kind: "named", team })}>
                      {team.name}
                    </MenuItem>
                  ))}
                </MenuGroup>
              </>
            )}
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>By role</T>
              </MenuGroupLabel>
              {roleChoices}
            </MenuGroup>
          </MenuPopup>
        </Menu>
      </span>
    </ManagedControl>
  );

  return (
    <>
      <SettingsSection title={gt`Create or import a team`}>
        <SettingsRow
          title={<T>Build a team graph</T>}
          description={
            <T>Start from a template, build from scratch, or import an existing team.</T>
          }
          control={newMenu}
        />
      </SettingsSection>
      <SettingsSection title={gt`Saved teams`}>
        {catalog === undefined ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Loading team graphs…</T>
              </span>
            }
            role="status"
            aria-busy="true"
          />
        ) : catalog.length === 0 && unpublished.length === 0 && namedTeams.length === 0 ? (
          <SettingsRow
            title={<T>Starter team</T>}
            description={
              <T>
                Answer questions in chat. For code changes, build first, then test and review in
                parallel.
              </T>
            }
            control={
              <ManagedControl reason={lockedReason}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!writable}
                  onClick={() => setCreating({ kind: "starter" })}
                >
                  <T>Use template</T>
                </Button>
              </ManagedControl>
            }
          />
        ) : null}
        {unpublished.map((draft) => (
          <SettingsRow
            key={draft.key}
            title={draft.draft.name}
            description={
              draft.base === null ? (
                <T>Not published yet. Only you see this draft, in this window.</T>
              ) : (
                gt`Based on v${{ version: draft.base.version }}. Only you see this draft, in this window.`
              )
            }
            status={
              <Badge variant="info">
                {draft.review === undefined ? (
                  <T context="unpublished changes to a team">Draft</T>
                ) : (
                  gt`Review of v${{ version: draft.review.evidence.version }}`
                )}
              </Badge>
            }
            control={
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Open ${{ team: draft.draft.name }}`}
                onClick={() => openTeamFlowStudio(draft.key)}
              >
                <T context="verb, opens the editor">Open</T>
              </Button>
            }
          />
        ))}
        {(catalog ?? []).map((flow) => {
          const draft = drafts.get(teamFlowDraftKey(environmentId, flow.id));
          const dirty = draft !== undefined && isTeamFlowDraftDirty(draft);
          return (
            <SettingsRow
              key={flow.id}
              title={flow.name}
              description={gt`v${{ version: flow.version }} · published ${{ date: new Date(flow.publishedAt).toLocaleDateString() }}`}
              status={
                <span className="inline-flex gap-1">
                  {flow.archivedAt === null ? null : (
                    <Badge variant="warning">
                      <T context="a team that takes no new threads">Archived</T>
                    </Badge>
                  )}
                  {dirty ? (
                    <Badge variant="info">
                      <T context="unpublished changes to a team">Draft</T>
                    </Badge>
                  ) : null}
                </span>
              }
              control={
                <span className="inline-flex items-center gap-1">
                  {flow.archivedAt !== null && writable ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={gt`Restore ${{ team: flow.name }}`}
                      onClick={async () => {
                        const result = await restore({ environmentId, input: { id: flow.id } });
                        if (result._tag === "Failure")
                          toastManager.add({
                            type: "error",
                            title: gt`Couldn't restore the team`,
                            description: formatEnvironmentQueryError(result.cause, m),
                          });
                      }}
                    >
                      <ArchiveRestoreIcon aria-hidden />
                      <T>Restore</T>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={opening === flow.id}
                    aria-label={gt`Open ${{ team: flow.name }}`}
                    onClick={() => void open(flow)}
                  >
                    {opening === flow.id ? <Spinner size="sm" /> : null}
                    {writable && flow.archivedAt === null ? (
                      <T context="verb, opens the editor">Edit</T>
                    ) : (
                      <T context="verb, shows a team read-only">View</T>
                    )}
                  </Button>
                </span>
              }
            />
          );
        })}
        {children}
      </SettingsSection>

      {creating === null ? null : (
        <NewTeamFlowDialog
          environmentId={environmentId}
          creating={creating}
          onClose={() => setCreating(null)}
        />
      )}
      {importing ? (
        <TeamFlowImportDialog environmentId={environmentId} onClose={() => setImporting(false)} />
      ) : null}

      <Dialog
        open={studioKey !== null}
        disablePointerDismissal
        onOpenChange={(next) => {
          if (!next) openTeamFlowStudio(null);
        }}
      >
        <DialogPopup
          showCloseButton={false}
          bottomStickOnMobile={false}
          className="h-[calc(100dvh-2rem)] max-h-none w-[calc(100vw-2rem)] max-w-none overflow-hidden"
        >
          <DialogTitle className="sr-only">
            <T>Team editor</T>
          </DialogTitle>
          {studioKey === null ? null : (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center">
                  <Spinner tone="muted" />
                </div>
              }
            >
              <TeamFlowStudio
                key={studioKey}
                environmentId={environmentId}
                draftKey={studioKey}
                onClose={() => openTeamFlowStudio(null)}
                {...(writable ? { onImport: () => setImporting(true) } : {})}
                {...(onPropose === undefined ? {} : { onPropose })}
              />
            </Suspense>
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function NewTeamFlowDialog({
  environmentId,
  creating,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly creating: Creating;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const models = useTeamFlowModels(environmentId);
  const initial = models.defaultModel();
  const [name, setName] = useState(creating.kind === "named" ? creating.team.name : "");
  const [lead, setLead] = useState<ModelSelection | null>(
    creating.kind === "named" ? (creating.team.lead ?? initial) : initial,
  );
  const [developer, setDeveloper] = useState<ModelSelection | null>(initial);
  const [reviewer, setReviewer] = useState<ModelSelection | null>(initial);
  const [tester, setTester] = useState<ModelSelection | null>(initial);
  const [advisor, setAdvisor] = useState<ModelSelection | null>(initial);
  const [withTester, setWithTester] = useState(true);
  const [withAdvisor, setWithAdvisor] = useState(false);
  const [approval, setApproval] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const labels = {
    lead: gt({ context: "the agent that runs a team" })`Lead`,
    start: gt({ context: "the first step of a team graph" })`Message`,
    work: gt`Work on it`,
    output: gt({ context: "a team graph's last step" })`Answer`,
  };
  const missingModel =
    lead === null ||
    (creating.kind === "starter" &&
      (developer === null ||
        reviewer === null ||
        (withTester && tester === null) ||
        (withAdvisor && advisor === null)));
  const trimmed = name.trim();
  const create = () => {
    setAttempted(true);
    if (trimmed === "" || missingModel || lead === null) return;
    const graph =
      creating.kind === "blank"
        ? blankTeamFlow(trimmed, lead, labels)
        : creating.kind === "named"
          ? { ...teamFlowOfAgentTeam(creating.team, lead, labels), name: trimmed }
          : buildStarterTeamFlow({
              name: trimmed,
              models: {
                lead,
                developer: developer!,
                reviewer: reviewer!,
                ...(withTester && tester !== null ? { tester } : {}),
                ...(withAdvisor && advisor !== null ? { advisor } : {}),
              },
              labels: {
                ...labels,
                developer: gt`Developer`,
                reviewer: gt`Reviewer`,
                tester: gt`Tester`,
                advisor: gt`Advisor`,
                route: gt`Sort the request`,
                answer: gt`Answer in chat`,
                build: gt`Build`,
                consult: gt`Second opinion`,
                test: gt`Tests`,
                review: gt`Review`,
                approve: gt`Your approval`,
                output: gt({ context: "a team graph's last step" })`Result`,
                questionBranch: gt({ context: "router branch label" })`Question`,
                taskBranch: gt({ context: "router branch label" })`Task`,
                reworkBranch: gt({ context: "label of a send-back connection" })`Needs work`,
              },
              approval,
            });
    const key = createUnpublishedDraft(environmentId, graph);
    onClose();
    openTeamFlowStudio(key);
  };
  const modelRow = (
    label: string,
    value: ModelSelection | null,
    onChange: (next: ModelSelection) => void,
  ) => (
    <div className="grid gap-1.5 text-sm sm:grid-cols-[9rem_1fr] sm:items-center">
      <span className="font-medium">{label}</span>
      <TeamModelField
        environmentId={environmentId}
        label={gt`Model of ${{ agent: label }}`}
        selection={value}
        hiddenModels="usable"
        onChange={onChange}
      />
    </div>
  );
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {creating.kind === "starter"
              ? gt`New starter team`
              : creating.kind === "blank"
                ? gt`New team from scratch`
                : gt`Copy ${{ team: creating.team.name }} as a graph`}
          </DialogTitle>
          <DialogDescription>
            {creating.kind === "named" ? (
              <T>
                The named team stays as it is. The graph is an independent copy you edit and publish
                on its own.
              </T>
            ) : (
              <T>
                Choose each agent's model now. You can change everything in the editor before
                publishing.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-3"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              create();
            }}
          >
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>Team name</T>
              </span>
              <Input
                value={name}
                maxLength={80}
                autoComplete="off"
                aria-invalid={attempted && trimmed === ""}
                onChange={(event) => setName(event.target.value)}
              />
              {attempted && trimmed === "" ? (
                <span className="text-xs text-destructive">
                  <T>Name the team.</T>
                </span>
              ) : null}
            </label>
            {creating.kind === "named" && creating.team.lead !== undefined
              ? null
              : modelRow(gt({ context: "the agent that runs a team" })`Lead`, lead, setLead)}
            {creating.kind === "starter" ? (
              <>
                {modelRow(gt`Developer`, developer, setDeveloper)}
                {modelRow(gt`Reviewer`, reviewer, setReviewer)}
                <label className="flex items-center gap-2 text-sm">
                  <Switch size="sm" checked={withTester} onCheckedChange={setWithTester} />
                  <T>Tests next to review</T>
                </label>
                {withTester ? modelRow(gt`Tester`, tester, setTester) : null}
                <label className="flex items-center gap-2 text-sm">
                  <Switch size="sm" checked={withAdvisor} onCheckedChange={setWithAdvisor} />
                  <T>An advisor the developer can consult</T>
                </label>
                {withAdvisor ? modelRow(gt`Advisor`, advisor, setAdvisor) : null}
                <label className="flex items-center gap-2 text-sm">
                  <Switch size="sm" checked={approval} onCheckedChange={setApproval} />
                  <T>Ask me before the result goes out</T>
                </label>
              </>
            ) : null}
            {attempted && missingModel ? (
              <p className="text-xs text-destructive">
                <T>Choose a model for each agent.</T>
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId}>
            <T>Create draft</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Reads a team file without running anything in it; each agent's model is chosen again here. */
function TeamFlowImportDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const models = useTeamFlowModels(environmentId);
  const executionSupported = useTeamFlowExecutionSupported(environmentId);
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<TeamFlowFileType | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [choices, setChoices] = useState<Readonly<Record<string, ModelSelection | null>>>({});

  const read = async (picked: File | undefined) => {
    setProblem(null);
    setFile(null);
    if (picked === undefined) return;
    if (picked.size > MAX_TEAM_FLOW_JSON_BYTES * 2) {
      setProblem(gt`This file is too large for a team.`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await picked.text());
    } catch {
      setProblem(gt`This file isn't JSON.`);
      return;
    }
    const decoded = decodeFile(parsed);
    if (Exit.isFailure(decoded)) {
      setProblem(gt`This isn't a T3 Code team file, or it is from a newer version.`);
      return;
    }
    // Saving it here would drop them and turn a text-only agent into a full one.
    if (!executionSupported && teamFlowUsesExecution(decoded.value.flow)) {
      setProblem(
        gt`This team uses text-only agents, scripts or source steps, which T3 Code on this environment can't keep yet. Update it first.`,
      );
      return;
    }
    setFile(decoded.value);
    // Only a hint this environment can run is preselected; the rest wait for the person's choice.
    setChoices(
      Object.fromEntries(
        decoded.value.flow.agents.map((agent) => {
          const hinted = models.matchHint(agent.model.model);
          const usable =
            hinted !== null &&
            !models.describe(hinted).unavailable &&
            (!isTextOnlyTeamFlowAgent(agent) || models.textCapable(hinted));
          return [agent.id, usable ? hinted : null];
        }),
      ),
    );
  };
  const describeIssue = useIssueExplanation();

  const missing =
    file === null ? [] : file.flow.agents.filter((agent) => (choices[agent.id] ?? null) === null);
  const scripts =
    file === null
      ? []
      : [file.flow.nodes, ...(file.flow.subflows ?? []).map((subflow) => subflow.nodes)]
          .flat()
          .flatMap((node) =>
            node.kind === "script" && node.script !== undefined
              ? [{ id: node.id, name: node.name, script: node.script }]
              : [],
          );
  const confirm = () => {
    if (file === null || missing.length > 0) return;
    const selected = Object.fromEntries(
      Object.entries(choices).flatMap(([id, choice]) =>
        choice === null ? [] : [[id, choice] as const],
      ),
    );
    const result = importTeamFlowFile(file, selected);
    if (!result.ok) {
      setProblem(gt`Choose a model for each agent.`);
      return;
    }
    const key = createUnpublishedDraft(environmentId, result.graph);
    onClose();
    openTeamFlowStudio(key);
    if (result.issues.length > 0)
      toastManager.add({
        type: "warning",
        title: gt`Imported with problems to fix`,
        description: describeIssue(result.issues[0]!),
      });
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import a team file</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The file becomes a new draft. Nothing in it runs. It names models only as hints, so
              choose each agent's model on this environment.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <input
              ref={inputRef}
              type="file"
              accept="application/json,.json"
              className="sr-only"
              aria-label={gt`Team file`}
              onChange={(event) => void read(event.target.files?.[0])}
            />
            <Button
              type="button"
              variant="outline"
              className="justify-self-start"
              onClick={() => inputRef.current?.click()}
            >
              <UploadIcon aria-hidden />
              <T>Choose a file…</T>
            </Button>
            {problem === null ? null : (
              <p className="text-sm text-destructive" role="alert">
                {problem}
              </p>
            )}
            {file === null ? null : (
              <>
                <p className="text-sm">
                  {gt`${{ team: file.flow.name }} · Steps: ${{ steps: file.flow.nodes.length }} · Agents: ${{ agents: file.flow.agents.length }}`}
                </p>
                <ul className="grid gap-2" aria-label={gt`Models for the imported agents`}>
                  {file.flow.agents.map((agent) => (
                    <li key={agent.id} className="grid gap-1 text-sm">
                      <span className="font-medium">
                        {agent.name}
                        {isTextOnlyTeamFlowAgent(agent) ? (
                          <Badge variant="outline" size="sm" className="ms-1.5">
                            {gt({ context: "how a team agent works" })`Text only`}
                          </Badge>
                        ) : null}
                      </span>
                      <span
                        className={cn(
                          "text-xs",
                          (choices[agent.id] ?? null) === null
                            ? "text-warning-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {(choices[agent.id] ?? null) === null
                          ? gt`The file suggests ${{ model: agent.model.model }}, which can't run here. Choose a model.`
                          : gt`The file suggests ${{ model: agent.model.model }}.`}
                      </span>
                      <TeamModelField
                        environmentId={environmentId}
                        label={gt`Model of ${{ agent: agent.name }}`}
                        selection={choices[agent.id] ?? null}
                        hiddenModels="usable"
                        {...(isTextOnlyTeamFlowAgent(agent)
                          ? { drivers: TEAM_FLOW_EDITOR_DRIVERS }
                          : {})}
                        onChange={(next) =>
                          setChoices((current) => ({ ...current, [agent.id]: next }))
                        }
                      />
                    </li>
                  ))}
                </ul>
                {scripts.length === 0 ? null : (
                  <section
                    className="grid gap-1.5 rounded-lg border border-warning/40 bg-warning/8 p-2.5 text-xs"
                    aria-label={gt`Scripts in this file`}
                  >
                    <span className="font-medium">
                      <T>
                        This team runs project files. Importing runs nothing, and each run asks you
                        to approve the exact file and arguments first.
                      </T>
                    </span>
                    <ul className="grid gap-1">
                      {scripts.map((entry) => (
                        <li key={entry.id} className="grid">
                          <span>{entry.name}</span>
                          <code className="wrap-anywhere">
                            {JSON.stringify(entry.script.path)}{" "}
                            {JSON.stringify(entry.script.args ?? [])}
                          </code>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {missing.length === 0 ? null : (
            <span className="self-center text-xs text-muted-foreground" role="status">
              {gt`${plural(
                { count: missing.length },
                {
                  one: part`${{ count: missing.length }} agent still needs a model`,
                  other: part`${{ count: missing.length }} agents still need a model`,
                },
              )}`}
            </span>
          )}
          <Button type="button" disabled={file === null || missing.length > 0} onClick={confirm}>
            <T>Import as a draft</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

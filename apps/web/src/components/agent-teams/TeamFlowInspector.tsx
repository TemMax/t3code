import { useAtomValue } from "@effect/atom-react";
import { unmigratedAgentTeams } from "@t3tools/client-runtime/team-flows";
import {
  AgentTeamStrategySkill,
  isTextOnlyTeamFlowAgent,
  type EnvironmentId,
  type RuntimeMode,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowContext,
  type TeamFlowEdgeKind,
  type TeamFlowIssue,
  type TeamFlowNode,
  TeamFlowScript,
  type TeamFlowWorkspace,
  TEAM_FLOW_LIMITS,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CopyIcon,
  LinkIcon,
  PlusIcon,
  SquareTerminalIcon,
  Trash2Icon,
  UnlinkIcon,
  UsersIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { resolveRuntimeModeOption, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { memberModes, TeamModelField } from "../settings/AgentTeamDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { TeamFlowNodeIcon } from "./TeamFlowCanvas";
import {
  addAgent,
  agentUses,
  applyLinkedAgentUpdate,
  connect,
  connectionChoices,
  detachAgent,
  hasTextOnlyEffects,
  importAgent,
  linkedAgentDiffers,
  makeAgentFull,
  makeAgentTextOnly,
  removeAgent,
  issueTarget,
  removalProblem,
  removeEdge,
  removeStep,
  type Patch,
  scopeOf,
  SESSION_CONTEXTS,
  sourceSteps,
  stepsBefore,
  textOnlyEffects,
  updateAgent,
  updateEdge,
  updateNode,
} from "./teamFlowEditor.logic";
import { useEditProblemText, useIssueExplanation } from "./useIssueExplanation";
import {
  TEAM_FLOW_EDITOR_DRIVERS,
  useTeamFlowExecutionSupported,
  useTeamFlowModels,
} from "./useTeamFlowModels";

/** The step or subflow a problem is about, by name, for the list of problems. */
export function issueStepName(graph: TeamFlow, issue: TeamFlowIssue): string | undefined {
  const target = issueTarget(issue);
  if (target !== undefined)
    return scopeOf(graph, target.subflowId)?.nodes.find((node) => node.id === target.nodeId)?.name;
  const [kind, id] = issue.path.split(".");
  if (kind === "agents") return graph.agents.find((agent) => agent.id === id)?.name;
  if (kind === "subflows") return graph.subflows?.find((subflow) => subflow.id === id)?.name;
  return undefined;
}

export type TeamFlowSelection =
  | { readonly type: "node"; readonly id: string }
  | { readonly type: "edge"; readonly index: number }
  | { readonly type: "agent"; readonly id: string; readonly fromNode?: string }
  | null;

export interface TeamFlowInspectorProps {
  readonly environmentId: EnvironmentId;
  /** The team being edited, so its own agents aren't offered for import. */
  readonly flowId: string | null;
  readonly migratingTeamId: string | undefined;
  readonly graph: TeamFlow;
  readonly subflowId: string | null;
  readonly selection: TeamFlowSelection;
  readonly issues: ReadonlyArray<TeamFlowIssue>;
  /** Absent while the graph can only be read. */
  readonly onEdit?: (edit: (graph: TeamFlow) => TeamFlow) => void;
  readonly onSelect: (selection: TeamFlowSelection) => void;
  readonly onOpenSubflow: (subflowId: string | null) => void;
  readonly onFocusIssue: (issue: TeamFlowIssue) => void;
}

const isSkill = Schema.is(AgentTeamStrategySkill);
const decodeScript = Schema.decodeUnknownExit(TeamFlowScript);

/** Settings for what the canvas has selected, or the team itself when nothing is. */
export function TeamFlowInspector(props: TeamFlowInspectorProps) {
  const { selection } = props;
  if (selection?.type === "agent") return <AgentPanel {...props} agentId={selection.id} />;
  if (selection?.type === "edge") return <EdgePanel {...props} index={selection.index} />;
  if (selection?.type === "node") return <NodePanel {...props} nodeId={selection.id} />;
  return <TeamPanel {...props} />;
}

function PanelHeader({
  title,
  onBack,
  backLabel,
}: {
  readonly title: ReactNode;
  readonly onBack?: () => void;
  readonly backLabel?: string;
}) {
  return (
    <div className="flex min-h-11 items-center gap-1.5 border-b px-3 py-2">
      {onBack === undefined ? null : (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={backLabel}
          onClick={onBack}
        >
          <ArrowLeftIcon aria-hidden />
        </Button>
      )}
      <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h3>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <label className="grid min-w-0 gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint === undefined ? null : <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** Text that becomes one undoable edit when it loses focus, not one per keystroke. */
function CommitInput({
  value,
  onCommit,
  maxLength,
  disabled,
  required = true,
  ...rest
}: {
  readonly value: string;
  readonly onCommit: (value: string) => void;
  readonly maxLength: number;
  readonly disabled: boolean;
  readonly required?: boolean;
  readonly "aria-label"?: string;
  readonly placeholder?: string;
}) {
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  if (value !== shown) {
    setShown(value);
    setText(value);
  }
  const commit = () => {
    const trimmed = text.trim();
    if (trimmed === value) return;
    if (required && trimmed === "") {
      setText(value);
      return;
    }
    onCommit(trimmed);
  };
  return (
    <Input
      {...rest}
      value={text}
      maxLength={maxLength}
      disabled={disabled}
      autoComplete="off"
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
      }}
    />
  );
}

function CommitTextarea({
  value,
  onCommit,
  disabled,
  placeholder,
  rows = 3,
}: {
  readonly value: string;
  readonly onCommit: (value: string) => void;
  readonly disabled: boolean;
  readonly placeholder?: string;
  readonly rows?: number;
}) {
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  if (value !== shown) {
    setShown(value);
    setText(value);
  }
  return (
    <Textarea
      value={text}
      rows={rows}
      maxLength={4000}
      disabled={disabled}
      placeholder={placeholder}
      className="[&_textarea]:max-h-56"
      onChange={(event) => setText(event.target.value)}
      onBlur={() => {
        if (text.trim() !== value) onCommit(text.trim());
      }}
    />
  );
}

export function useKindLabels() {
  const gt = useGT();
  return {
    node: (kind: TeamFlowNode["kind"]) => {
      switch (kind) {
        case "start":
          return gt({ context: "kind of team step" })`Start`;
        case "agent":
          return gt({ context: "kind of team step" })`Agent step`;
        case "router":
          return gt({ context: "kind of team step" })`Router`;
        case "approval":
          return gt({ context: "kind of team step" })`Approval`;
        case "output":
          return gt({ context: "kind of team step" })`Output`;
        case "subflow":
          return gt({ context: "kind of team step" })`Subflow`;
        case "script":
          return gt({ context: "kind of team step" })`Script`;
      }
    },
    edge: (kind: TeamFlowEdgeKind) => {
      switch (kind) {
        case "next":
          return gt({ context: "kind of team connection" })`Next`;
        case "return":
          return gt({ context: "kind of team connection" })`Send back`;
        case "consult":
          return gt({ context: "kind of team connection" })`Consult`;
        case "delegate":
          return gt({ context: "kind of team connection" })`Delegate`;
      }
    },
    context: (context: TeamFlowContext) => {
      switch (context) {
        case "thread":
          return gt({ context: "what a team step's agent sees" })`The thread`;
        case "fresh":
          return gt({ context: "what a team step's agent sees" })`A fresh session`;
        case "continue":
          return gt({ context: "what a team step's agent sees" })`Its last session in this run`;
        case "selected":
          return gt({ context: "what a team step's agent sees" })`Only chosen results`;
        case "compact":
          return gt({ context: "what a team step's agent sees" })`Compact`;
        case "from-step":
          return gt({ context: "what a team step's agent sees" })`Continue from step`;
      }
    },
    execution: (textOnly: boolean) =>
      textOnly
        ? gt({ context: "how a team agent works" })`Text only`
        : gt({ context: "how a team agent works" })`Full agent`,
  };
}

function TeamPanel({
  environmentId,
  flowId,
  migratingTeamId,
  graph,
  subflowId,
  issues,
  onEdit,
  onSelect,
  onOpenSubflow,
  onFocusIssue,
}: TeamFlowInspectorProps) {
  const gt = useGT();
  const labels = useKindLabels();
  const models = useTeamFlowModels(environmentId);
  const explainIssue = useIssueExplanation();
  const readOnly = onEdit === undefined;
  const subflow = subflowId === null ? undefined : graph.subflows?.find((s) => s.id === subflowId);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader
        title={subflow === undefined ? <T>Team</T> : gt`Subflow: ${{ name: subflow.name }}`}
        {...(subflow === undefined
          ? {}
          : { onBack: () => onOpenSubflow(null), backLabel: gt`Back to the team` })}
      />
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-3">
        {subflow === undefined ? (
          <>
            <Field label={<T>Team name</T>}>
              <CommitInput
                value={graph.name}
                maxLength={80}
                disabled={readOnly}
                onCommit={(name) => onEdit?.((current) => ({ ...current, name }))}
              />
            </Field>
            <Field label={<T>Description</T>} hint={<T>Shown in the team list. Optional.</T>}>
              <CommitTextarea
                value={graph.description ?? ""}
                rows={2}
                disabled={readOnly}
                onCommit={(text) =>
                  onEdit?.((current) => {
                    const { description: _description, ...rest } = current;
                    return text === "" ? rest : { ...rest, description: text.slice(0, 500) };
                  })
                }
              />
            </Field>
          </>
        ) : (
          <Field label={<T>Subflow name</T>}>
            <CommitInput
              value={subflow.name}
              maxLength={80}
              disabled={readOnly}
              onCommit={(name) =>
                onEdit?.((current) => ({
                  ...current,
                  subflows: (current.subflows ?? []).map((candidate) =>
                    candidate.id === subflow.id ? { ...candidate, name } : candidate,
                  ),
                }))
              }
            />
          </Field>
        )}

        {issues.length === 0 ? null : (
          <section className="grid gap-1.5" aria-label={gt`Problems to fix before publishing`}>
            <h4 className="flex items-center gap-1.5 text-xs font-medium text-warning">
              <CircleAlertIcon aria-hidden className="size-3.5" />
              <T>Fix before publishing</T>
            </h4>
            <ul className="grid gap-1">
              {issues.slice(0, 12).map((issue) => {
                const where = issueStepName(graph, issue);
                return (
                  <li key={`${issue.code}:${issue.path}:${issue.message}`}>
                    <button
                      type="button"
                      className="grid w-full rounded-md px-2 py-1 text-start text-xs hover:bg-accent"
                      onClick={() => onFocusIssue(issue)}
                    >
                      {where === undefined ? null : <span className="font-medium">{where}</span>}
                      <span>{explainIssue(issue)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section className="grid gap-1.5">
          <h4 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <UsersIcon aria-hidden className="size-3.5" />
            <T>Agents</T>
          </h4>
          <p className="text-xs text-muted-foreground">
            <T>An agent can run several steps. Changing it changes every step it runs.</T>
          </p>
          <ul className="grid gap-1">
            {graph.agents.map((agent) => {
              const uses = agentUses(graph, agent.id);
              const model = models.describe(agent.modelSelection);
              return (
                <li key={agent.id} className="flex items-center gap-1">
                  <button
                    type="button"
                    className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => onSelect({ type: "agent", id: agent.id })}
                  >
                    <span className="grid min-w-0 flex-1">
                      <span className="truncate text-sm font-medium">{agent.name}</span>
                      <span
                        className={cn(
                          "truncate text-xs",
                          model.unavailable ? "text-warning" : "text-muted-foreground",
                        )}
                      >
                        {model.unavailable
                          ? gt`${{ model: model.name }} (unavailable)`
                          : model.name}
                        {isTextOnlyTeamFlowAgent(agent) ? ` · ${labels.execution(true)}` : null}
                        {" · "}
                        {gt`${plural({ count: uses.length }, { one: part`${{ count: uses.length }} step`, other: part`${{ count: uses.length }} steps` })}`}
                      </span>
                    </span>
                    {agent.origin?.kind === "link" ? (
                      <LinkIcon aria-label={gt`Linked to another team`} className="size-3.5" />
                    ) : null}
                    <ChevronRightIcon
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
                    />
                  </button>
                  {uses.length === 0 && !readOnly ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Remove ${{ agent: agent.name }}`}
                      onClick={() => onEdit?.((current) => removeAgent(current, agent.id))}
                    >
                      <XIcon aria-hidden />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {readOnly ? null : (
            <AgentSources
              environmentId={environmentId}
              flowId={flowId}
              migratingTeamId={migratingTeamId}
              onEdit={onEdit}
              onSelect={onSelect}
            />
          )}
        </section>

        {subflowId === null ? (
          <section className="grid gap-1.5">
            <h4 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <WorkflowIcon aria-hidden className="size-3.5" />
              <T>Subflows</T>
            </h4>
            {(graph.subflows ?? []).length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>A subflow is a reusable part of the graph that a subflow step runs.</T>
              </p>
            ) : (
              <ul className="grid gap-1">
                {(graph.subflows ?? []).map((candidate) => (
                  <li key={candidate.id}>
                    <button
                      type="button"
                      className="w-full truncate rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent"
                      onClick={() => onOpenSubflow(candidate.id)}
                    >
                      {gt`Open ${{ name: candidate.name }}`}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {gt`Up to ${{ steps: TEAM_FLOW_LIMITS.nodes }} steps and ${{ agents: TEAM_FLOW_LIMITS.agents }} agents.`}
        </p>
      </div>
    </div>
  );
}

/** Adds an agent: a new one, or a copy or link of one from another saved team. */
function AgentSources({
  environmentId,
  flowId,
  migratingTeamId,
  onEdit,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly flowId: string | null;
  readonly migratingTeamId: string | undefined;
  readonly onEdit: TeamFlowInspectorProps["onEdit"];
  readonly onSelect: TeamFlowInspectorProps["onSelect"];
}) {
  const gt = useGT();
  const models = useTeamFlowModels(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const catalog =
    Option.getOrUndefined(
      AsyncResult.value(
        useAtomValue(serverEnvironment.teamFlowsLive({ environmentId, input: {} })),
      ),
    ) ?? [];
  const sources = catalog.filter((flow) => flow.id !== flowId);
  const legacy = unmigratedAgentTeams(settings.agentTeams, catalog).filter(
    (team) => team.id !== migratingTeamId,
  );
  const [source, setSource] = useState<string>("");
  const pickedFlow = sources.find((flow) => `flow:${flow.id}` === source);
  const pickedTeam = legacy.find((team) => `team:${team.id}` === source);
  const loaded =
    useEnvironmentQuery(
      pickedFlow === undefined
        ? null
        : serverEnvironment.teamFlowVersion({
            environmentId,
            input: { id: pickedFlow.id, version: pickedFlow.version },
          }),
    ).data ?? undefined;
  const items = [
    { value: "", label: gt`Add an agent from another team…` },
    ...sources.map((flow) => ({
      value: `flow:${flow.id}`,
      label: `${flow.name} · v${flow.version}`,
    })),
    ...legacy.map((team) => ({ value: `team:${team.id}`, label: team.name })),
  ];
  const add = () => {
    const model = models.defaultModel();
    if (model === null) return;
    let added = "";
    onEdit?.((current) => {
      const result = addAgent(current, { name: gt`New agent`, modelSelection: model });
      added = result.agentId;
      return result.graph;
    });
    if (added !== "") onSelect({ type: "agent", id: added });
  };
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={add}
          disabled={models.defaultModel() === null}
        >
          <PlusIcon aria-hidden />
          <T>New agent</T>
        </Button>
        {items.length > 1 ? (
          <Select items={items} value={source} onValueChange={(value) => setSource(value ?? "")}>
            <SelectTrigger
              size="sm"
              aria-label={gt`Add an agent from another team`}
              className="min-w-0 flex-1 basis-60"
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
        ) : null}
      </div>
      {loaded !== undefined ? (
        <ul
          className="grid gap-1 rounded-lg border p-1.5"
          aria-label={gt`Agents in ${{ team: loaded.graph.name }}`}
        >
          {loaded.graph.agents.map((agent) => (
            <li key={agent.id} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-sm">
                {agent.name}
                <span className="text-xs text-muted-foreground">
                  {" "}
                  · {models.describe(agent.modelSelection).name}
                </span>
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={gt`Copy ${{ agent: agent.name }}`}
                onClick={() => {
                  let added = "";
                  onEdit?.((current) => {
                    const result = importAgent(
                      current,
                      agent,
                      { flowId: loaded.id, version: loaded.version },
                      "copy",
                    );
                    added = result.agentId;
                    return result.graph;
                  });
                  if (added !== "") onSelect({ type: "agent", id: added });
                }}
              >
                <CopyIcon aria-hidden />
                <T context="verb, adds an independent copy">Copy</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={gt`Link ${{ agent: agent.name }}`}
                onClick={() => {
                  let added = "";
                  onEdit?.((current) => {
                    const result = importAgent(
                      current,
                      agent,
                      { flowId: loaded.id, version: loaded.version },
                      "link",
                    );
                    added = result.agentId;
                    return result.graph;
                  });
                  if (added !== "") onSelect({ type: "agent", id: added });
                }}
              >
                <LinkIcon aria-hidden />
                <T context="verb, adds an agent that can follow its source">Link</T>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {pickedTeam !== undefined ? (
        <ul
          className="grid gap-1 rounded-lg border p-1.5"
          aria-label={gt`Agents in ${{ team: pickedTeam.name }}`}
        >
          {pickedTeam.members.map((member) => (
            <li key={member.role} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-sm">
                {member.name}
                <span className="text-xs text-muted-foreground">
                  {" "}
                  · {models.describe(member.modelSelection).name}
                </span>
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={gt`Copy ${{ agent: member.name }}`}
                onClick={() => {
                  let added = "";
                  onEdit?.((current) => {
                    const result = addAgent(current, {
                      name: member.name,
                      modelSelection: member.modelSelection,
                      ...(member.instructions === undefined
                        ? {}
                        : { instructions: member.instructions }),
                      ...(member.runtimeMode === undefined
                        ? {}
                        : { runtimeMode: member.runtimeMode }),
                    });
                    added = result.agentId;
                    return result.graph;
                  });
                  if (added !== "") onSelect({ type: "agent", id: added });
                }}
              >
                <CopyIcon aria-hidden />
                <T context="verb, adds an independent copy">Copy</T>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-muted-foreground">
        <T>A copy is independent. A link keeps its source and updates only when you choose.</T>
      </p>
    </div>
  );
}

function NodePanel({
  graph,
  subflowId,
  nodeId,
  onEdit,
  onSelect,
  onOpenSubflow,
  environmentId,
}: TeamFlowInspectorProps & { readonly nodeId: string }) {
  const gt = useGT();
  const labels = useKindLabels();
  const problemText = useEditProblemText();
  const models = useTeamFlowModels(environmentId);
  const executionSupported = useTeamFlowExecutionSupported(environmentId);
  const scope = scopeOf(graph, subflowId);
  const node = scope?.nodes.find((candidate) => candidate.id === nodeId);
  if (scope === undefined || node === undefined)
    return (
      <div className="p-3 text-sm text-muted-foreground">
        <T>This step is no longer in the draft.</T>
      </div>
    );
  const readOnly = onEdit === undefined;
  const removal = removalProblem(scope, node.id);
  const edit = (patch: Patch<Omit<TeamFlowNode, "id">>) =>
    onEdit?.((current) => updateNode(current, subflowId, node.id, patch));
  const agent = graph.agents.find((candidate) => candidate.id === node.agentId);
  const uses = agent === undefined ? [] : agentUses(graph, agent.id);
  const hasAgent = node.kind === "agent" || node.kind === "router" || node.kind === "output";
  const agentItems = [
    ...(node.kind === "output" ? [{ value: "", label: gt`No agent: pass the result on` }] : []),
    ...graph.agents.map((candidate) => ({
      value: candidate.id,
      label: `${candidate.name} · ${models.describe(candidate.modelSelection).name}`,
    })),
  ];
  const textOnly = isTextOnlyTeamFlowAgent(agent);
  const allContexts: ReadonlyArray<TeamFlowContext> = executionSupported
    ? ["thread", "fresh", "continue", "selected", "compact", "from-step"]
    : ["thread", "fresh", "continue", "selected"];
  // What the agent can't use stays listed while chosen, so the person sees what to fix.
  const contexts = allContexts.filter(
    (value) => !(textOnly && SESSION_CONTEXTS.has(value)) || value === node.context,
  );
  const contextHint = textOnly
    ? gt`A text-only agent has no session: use a fresh session, chosen results or Compact.`
    : node.context === "compact"
      ? gt`A fresh session that starts from a summary of the source step's work, by any agent.`
      : node.context === "from-step"
        ? gt`Goes on in the session of an earlier step this agent ran.`
        : undefined;
  const reliable = new Set(stepsBefore(scope, node.id).map((candidate) => candidate.id));
  // A result that is already chosen stays listed, so the person can clear what validation flags.
  const earlier = scope.nodes.filter(
    (candidate) => reliable.has(candidate.id) || (node.inputs?.includes(candidate.id) ?? false),
  );
  const outgoing = scope.edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => edge.from === node.id);
  const choices = connectionChoices(scope, node, agent);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader
        title={
          <span className="flex items-center gap-1.5">
            <TeamFlowNodeIcon
              node={node}
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="truncate">{node.name}</span>
            <Badge variant="outline" size="sm">
              {labels.node(node.kind)}
            </Badge>
          </span>
        }
        onBack={() => onSelect(null)}
        backLabel={gt`Back to the team`}
      />
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-3">
        <Field label={<T>Step name</T>}>
          <CommitInput
            key={node.id}
            value={node.name}
            maxLength={80}
            disabled={readOnly}
            onCommit={(name) => edit({ name })}
          />
        </Field>
        {node.kind === "start" ? (
          <p className="text-xs text-muted-foreground">
            <T>The message sent in the thread starts the team here.</T>
          </p>
        ) : (
          <Field
            label={
              node.kind === "approval" ? (
                <T>Question for you</T>
              ) : node.kind === "router" ? (
                <T>How to choose a branch</T>
              ) : (
                <T>Task for this step</T>
              )
            }
          >
            <CommitTextarea
              key={node.id}
              value={node.task ?? ""}
              disabled={readOnly}
              onCommit={(task) => edit({ task: task === "" ? undefined : task })}
            />
          </Field>
        )}

        {hasAgent ? (
          <div className="grid gap-2 rounded-lg border p-2.5">
            <Field label={<T>Agent</T>}>
              <Select
                items={agentItems}
                value={node.agentId ?? ""}
                disabled={readOnly}
                onValueChange={(value) =>
                  edit(
                    value === "" || value === null
                      ? { agentId: undefined, context: undefined, inputs: undefined }
                      : { agentId: value, context: node.context ?? "fresh" },
                  )
                }
              >
                <SelectTrigger size="sm" aria-label={gt`Agent for ${{ step: node.name }}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {agentItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
            {agent === undefined ? null : (
              <>
                <p className="text-xs text-muted-foreground">
                  {uses.length > 1
                    ? gt`Shared by ${{ steps: uses.map((use) => use.name).join(", ") }}.`
                    : gt`Only this step uses this agent.`}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onSelect({ type: "agent", id: agent.id, fromNode: node.id })}
                  >
                    {uses.length > 1 ? <T>Edit agent for all its steps</T> : <T>Edit agent</T>}
                  </Button>
                  {uses.length > 1 && !readOnly ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        let copied = "";
                        onEdit?.((current) => {
                          const result = detachAgent(
                            current,
                            subflowId,
                            node.id,
                            gt`${{ agent: agent.name }} for ${{ step: node.name }}`,
                          );
                          if (result === undefined) return current;
                          copied = result.agentId;
                          return result.graph;
                        });
                        if (copied !== "")
                          onSelect({ type: "agent", id: copied, fromNode: node.id });
                      }}
                    >
                      <UnlinkIcon aria-hidden />
                      <T>Own copy for this step</T>
                    </Button>
                  ) : null}
                </div>
              </>
            )}
            {node.agentId === undefined ? null : (
              <Field label={<T>Context</T>} hint={contextHint}>
                <Select
                  items={contexts.map((value) => ({ value, label: labels.context(value) }))}
                  value={node.context ?? "fresh"}
                  disabled={readOnly}
                  onValueChange={(value) => {
                    if (value === null) return;
                    const keepsSource =
                      (value === "compact" || value === "from-step") &&
                      sourceSteps(graph, scope, node, value).some(
                        (candidate) => candidate.id === node.sourceStepId,
                      );
                    edit({
                      context: value,
                      inputs: value === "selected" ? (node.inputs ?? []) : undefined,
                      sourceStepId: keepsSource ? node.sourceStepId : undefined,
                    });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Context for ${{ step: node.name }}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {contexts.map((value) => (
                      <SelectItem key={value} value={value}>
                        {labels.context(value)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            )}
            {node.context === "compact" || node.context === "from-step" ? (
              <SourceStepField
                graph={graph}
                scope={scope}
                node={node}
                context={node.context}
                readOnly={readOnly}
                onChange={(sourceStepId) => edit({ sourceStepId })}
              />
            ) : null}
            {node.context === "selected" ? (
              <fieldset className="grid gap-1.5">
                <legend className="mb-1 text-xs font-medium">
                  <T>Results this step reads</T>
                </legend>
                {earlier.length === 0 ? (
                  <p className="text-xs text-warning">
                    <T>No earlier step finishes before this one.</T>
                  </p>
                ) : (
                  earlier.map((candidate) => {
                    const checked = node.inputs?.includes(candidate.id) ?? false;
                    return (
                      <label key={candidate.id} className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={checked}
                          disabled={readOnly}
                          onCheckedChange={(next) =>
                            edit({
                              inputs: next
                                ? [...(node.inputs ?? []), candidate.id].slice(0, 16)
                                : (node.inputs ?? []).filter((input) => input !== candidate.id),
                            })
                          }
                        />
                        {candidate.name}
                      </label>
                    );
                  })
                )}
              </fieldset>
            ) : null}
          </div>
        ) : null}

        {node.kind === "subflow" ? (
          <div className="grid gap-2">
            <Field label={<T>Subflow to run</T>}>
              <Select
                items={(graph.subflows ?? []).map((candidate) => ({
                  value: candidate.id,
                  label: candidate.name,
                }))}
                value={node.subflowId ?? ""}
                disabled={readOnly}
                onValueChange={(value) => (value === null ? undefined : edit({ subflowId: value }))}
              >
                <SelectTrigger size="sm" aria-label={gt`Subflow for ${{ step: node.name }}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {(graph.subflows ?? []).map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
            {node.subflowId === undefined ? null : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onOpenSubflow(node.subflowId!)}
              >
                <WorkflowIcon aria-hidden />
                <T>Open subflow</T>
              </Button>
            )}
          </div>
        ) : null}

        {node.kind === "script" ? (
          <ScriptFields
            key={node.id}
            node={node}
            readOnly={readOnly}
            earlier={earlier}
            onChange={edit}
          />
        ) : null}

        {node.kind === "output" && outgoing.length === 0 && choices.length === 0 ? null : (
          <section
            className="grid min-w-0 gap-2"
            aria-label={gt`Connections from ${{ step: node.name }}`}
          >
            <h4 className="text-xs font-medium text-muted-foreground">
              <T>Connections</T>
            </h4>
            {outgoing.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>Nothing follows this step yet.</T>
              </p>
            ) : (
              <ul className="grid gap-1">
                {outgoing.map(({ edge, index }) => {
                  const to = scope.nodes.find((candidate) => candidate.id === edge.to);
                  return (
                    <li key={`${edge.kind}-${edge.to}`}>
                      <button
                        type="button"
                        className="group flex w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-start text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => onSelect({ type: "edge", index })}
                      >
                        <span className="min-w-0 flex-1 wrap-anywhere">
                          <span className="text-muted-foreground">{labels.edge(edge.kind)} →</span>{" "}
                          <span className="font-medium">{to?.name ?? edge.to}</span>
                        </span>
                        {edge.when === undefined ? null : (
                          <Badge variant="outline" size="sm">
                            {edge.when}
                          </Badge>
                        )}
                        {edge.limit === undefined ? null : (
                          <Badge variant="warning" size="sm">
                            ×{edge.limit}
                          </Badge>
                        )}
                        <ChevronRightIcon
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
                        />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {onEdit && (
              <AddConnection
                key={node.id}
                choices={choices}
                onConnect={(target, kind) =>
                  onEdit((current) => connect(current, subflowId, node.id, target, kind))
                }
              />
            )}
          </section>
        )}

        {readOnly || node.kind === "start" ? null : (
          <div className="grid justify-items-start gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost-destructive"
              disabled={removal !== null}
              onClick={() => {
                onEdit?.((current) => removeStep(current, subflowId, node.id));
                onSelect(null);
              }}
            >
              <Trash2Icon aria-hidden />
              <T>Delete step</T>
            </Button>
            {removal === null ? null : (
              <p className="text-xs text-muted-foreground">{problemText(removal)}</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AgentPanel({
  environmentId,
  graph,
  subflowId,
  agentId,
  selection,
  onEdit,
  onSelect,
}: TeamFlowInspectorProps & { readonly agentId: string }) {
  const gt = useGT();
  const m = useMessages();
  const labels = useKindLabels();
  const models = useTeamFlowModels(environmentId);
  const executionSupported = useTeamFlowExecutionSupported(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const agent = graph.agents.find((candidate) => candidate.id === agentId);
  const [skill, setSkill] = useState("");
  const [askingText, setAskingText] = useState(false);
  const back = () =>
    onSelect(
      selection?.type === "agent" && selection.fromNode !== undefined
        ? { type: "node", id: selection.fromNode }
        : null,
    );
  if (agent === undefined)
    return (
      <div className="p-3 text-sm text-muted-foreground">
        <T>This agent is no longer in the draft.</T>
      </div>
    );
  const readOnly = onEdit === undefined;
  const edit = (patch: Patch<Omit<TeamFlowAgent, "id">>) =>
    onEdit?.((current) => updateAgent(current, agent.id, patch));
  const uses = agentUses(graph, agent.id);
  const modes = memberModes(providers, agent.modelSelection.instanceId);
  const modeItems = [
    { value: "inherit", label: gt`Same as the thread` },
    ...runtimeModeOptions
      .filter((mode) => modes.includes(mode) || mode === agent.runtimeMode)
      .map((mode) => ({ value: mode, label: resolveRuntimeModeOption(mode, m).label })),
  ];
  const workspaces: ReadonlyArray<{ value: TeamFlowWorkspace; label: string }> = [
    { value: "thread", label: gt`The thread's workspace` },
    { value: "isolated", label: gt`Its own worktree` },
  ];
  const skillValid = isSkill(skill.trim().replace(/^\$/, ""));
  const textOnly = isTextOnlyTeamFlowAgent(agent);
  const textCapable = models.textCapable(agent.modelSelection);
  const effects = textOnlyEffects(graph, agent.id);
  const fromNode =
    selection?.type === "agent" && selection.fromNode !== undefined
      ? scopeOf(graph, subflowId)?.nodes.find((node) => node.id === selection.fromNode)
      : undefined;
  const executionItems = [
    { value: "full", label: labels.execution(false) },
    { value: "text", label: labels.execution(true) },
  ];
  const executionHint =
    textOnly && !executionSupported
      ? gt`T3 Code on this environment can't run text-only agents. Update it, or make this a full agent.`
      : textOnly
        ? gt`Answers only from what its step hands it: no project, tools, skills or thread history.`
        : !textCapable
          ? gt`Text only needs a Claude or Codex model.`
          : gt`Works in the project with its tools and skills, within its permissions.`;
  const chooseExecution = (value: string | null) => {
    if (value === "full" && textOnly) {
      setAskingText(false);
      onEdit?.((current) => makeAgentFull(current, agent.id));
    } else if (value === "text" && !textOnly) {
      if (hasTextOnlyEffects(effects)) setAskingText(true);
      else onEdit?.((current) => makeAgentTextOnly(current, agent.id));
    }
  };
  const onlyThisStep = () => {
    if (fromNode === undefined) return;
    let copied = "";
    onEdit?.((current) => {
      const result = detachAgent(
        current,
        subflowId,
        fromNode.id,
        gt`${{ agent: agent.name }} for ${{ step: fromNode.name }}`,
      );
      if (result === undefined) return current;
      copied = result.agentId;
      return makeAgentTextOnly(result.graph, result.agentId);
    });
    setAskingText(false);
    if (copied !== "") onSelect({ type: "agent", id: copied, fromNode: fromNode.id });
  };
  const fromNodeCalls = effects.sideCalls.some(
    (call) => call.subflowId === subflowId && call.edge.from === fromNode?.id,
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader title={agent.name} onBack={back} backLabel={gt`Back`} />
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-3">
        <p className="rounded-lg bg-info/8 px-2.5 py-2 text-xs text-info-foreground">
          {uses.length === 0
            ? gt`No step runs this agent yet.`
            : uses.length === 1
              ? gt`Changes apply to ${{ step: uses[0]!.name }}.`
              : gt`Changes apply to every step it runs: ${{ steps: uses.map((use) => use.name).join(", ") }}.`}
        </p>
        {agent.origin === undefined ? null : (
          <LinkedAgent
            environmentId={environmentId}
            agent={agent}
            readOnly={readOnly}
            onEdit={onEdit}
          />
        )}
        <Field label={<T context="a team agent's display name">Name</T>}>
          <CommitInput
            key={agent.id}
            value={agent.name}
            maxLength={80}
            disabled={readOnly}
            onCommit={(name) => edit({ name })}
          />
        </Field>
        <div className="grid gap-1.5 text-sm">
          <span className="font-medium">
            <T>Model</T>
          </span>
          {readOnly ? (
            <span className="text-sm text-muted-foreground">{agent.modelSelection.model}</span>
          ) : (
            <TeamModelField
              environmentId={environmentId}
              label={gt`Model of ${{ agent: agent.name }}`}
              selection={agent.modelSelection}
              hiddenModels="usable"
              {...(textOnly ? { drivers: TEAM_FLOW_EDITOR_DRIVERS } : {})}
              onChange={(modelSelection) => edit({ modelSelection })}
            />
          )}
        </div>
        {executionSupported || textOnly ? (
          <Field label={<T>How it works</T>} hint={executionHint}>
            <Select
              items={executionItems}
              value={textOnly ? "text" : "full"}
              disabled={readOnly}
              onValueChange={chooseExecution}
            >
              <SelectTrigger size="sm" aria-label={gt`How ${{ agent: agent.name }} works`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="full">{labels.execution(false)}</SelectItem>
                <SelectItem
                  value="text"
                  disabled={!textOnly && (!textCapable || !executionSupported)}
                >
                  {labels.execution(true)}
                </SelectItem>
              </SelectPopup>
            </Select>
          </Field>
        ) : null}
        {askingText && !textOnly ? (
          <div
            className="grid gap-2 rounded-lg border border-warning/40 bg-warning/8 p-2.5 text-xs"
            role="alert"
            aria-label={gt`Switch to text only`}
          >
            <span className="font-medium">
              {uses.length > 1 ? (
                <T>Text only changes every step this agent runs:</T>
              ) : (
                <T>Text only changes its step:</T>
              )}
            </span>
            <ul className="grid list-disc gap-0.5 ps-4">
              {effects.sessionSteps.map((step) => (
                <li key={`${step.subflowId ?? ""}:${step.nodeId}`}>
                  {gt`${{ step: step.name }}: ${{ context: labels.context(step.context) }} becomes a fresh session.`}
                </li>
              ))}
              {effects.dropsSkills ? (
                <li>
                  <T>Its skills are removed.</T>
                </li>
              ) : null}
              {effects.leavesWorktree ? (
                <li>
                  <T>It stops working in its own worktree.</T>
                </li>
              ) : null}
              {effects.sideCalls.map((call) => (
                <li
                  key={`${call.subflowId ?? ""}:${call.edge.kind}:${call.edge.from}>${call.edge.to}`}
                  className="text-warning-foreground"
                >
                  {gt`${{ from: call.from }} → ${{ to: call.to }}: a text-only agent can't consult or delegate. Remove this connection first.`}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="xs"
                disabled={effects.sideCalls.length > 0}
                onClick={() => {
                  setAskingText(false);
                  onEdit?.((current) => makeAgentTextOnly(current, agent.id));
                }}
              >
                <T>Switch to text only</T>
              </Button>
              {fromNode !== undefined && uses.length > 1 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={fromNodeCalls}
                  onClick={onlyThisStep}
                >
                  {gt`Only for ${{ step: fromNode.name }}`}
                </Button>
              ) : null}
              <Button type="button" size="xs" variant="ghost" onClick={() => setAskingText(false)}>
                <T>Cancel</T>
              </Button>
            </div>
          </div>
        ) : null}
        <Field
          label={<T>Instructions</T>}
          hint={<T>Only this agent reads these, on every step it runs.</T>}
        >
          <CommitTextarea
            key={agent.id}
            value={agent.instructions ?? ""}
            disabled={readOnly}
            placeholder={gt`Optional. How this agent should work.`}
            onCommit={(instructions) =>
              edit({ instructions: instructions === "" ? undefined : instructions })
            }
          />
        </Field>
        {textOnly ? null : (
          <Field
            label={<T>Permissions</T>}
            hint={<T>A limit. The agent never gets more access than the thread.</T>}
          >
            <Select
              items={modeItems}
              value={agent.runtimeMode ?? "inherit"}
              disabled={readOnly}
              onValueChange={(value) =>
                edit({
                  runtimeMode:
                    value === "inherit" || value === null ? undefined : (value as RuntimeMode),
                })
              }
            >
              <SelectTrigger size="sm" aria-label={gt`Permissions of ${{ agent: agent.name }}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {modeItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
        )}
        {textOnly && agent.workspace !== "isolated" ? null : (
          <Field label={<T>Workspace</T>}>
            <Select
              items={workspaces}
              value={agent.workspace ?? "thread"}
              disabled={readOnly}
              onValueChange={(value) =>
                value === null
                  ? undefined
                  : edit({ workspace: value === "thread" ? undefined : value })
              }
            >
              <SelectTrigger size="sm" aria-label={gt`Workspace of ${{ agent: agent.name }}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {workspaces.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
        )}
        {textOnly && (agent.skills ?? []).length === 0 ? null : (
          <div className="grid gap-1.5 text-sm">
            <span className="font-medium">
              <T>Skills</T>
            </span>
            {(agent.skills ?? []).length === 0 ? null : (
              <ul className="flex flex-wrap gap-1">
                {(agent.skills ?? []).map((name) => (
                  <li key={name}>
                    <Badge variant="secondary">
                      {name}
                      {readOnly ? null : (
                        <button
                          type="button"
                          aria-label={gt`Remove skill ${{ skill: name }}`}
                          onClick={() => {
                            const skills = (agent.skills ?? []).filter(
                              (candidate) => candidate !== name,
                            );
                            edit({ skills: skills.length === 0 ? undefined : skills });
                          }}
                        >
                          <XIcon aria-hidden className="size-3" />
                        </button>
                      )}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
            {readOnly || textOnly || (agent.skills ?? []).length >= 8 ? null : (
              <form
                className="flex items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  const name = skill.trim().replace(/^\$/, "");
                  if (!isSkill(name) || (agent.skills ?? []).includes(name)) return;
                  edit({ skills: [...(agent.skills ?? []), name] });
                  setSkill("");
                }}
              >
                <Input
                  size="sm"
                  value={skill}
                  placeholder="orchestration:ship"
                  aria-label={gt`Skill to add`}
                  aria-invalid={skill.trim() !== "" && !skillValid}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setSkill(event.target.value)}
                />
                <Button type="submit" size="xs" variant="outline" disabled={!skillValid}>
                  <PlusIcon aria-hidden />
                  <T context="verb">Add</T>
                </Button>
              </form>
            )}
            <span className="text-xs text-muted-foreground">
              <T>Skills this agent may use, by exact name.</T>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** Where a copied or linked agent came from; a link offers the source's newer settings. */
function LinkedAgent({
  environmentId,
  agent,
  readOnly,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly agent: TeamFlowAgent;
  readonly readOnly: boolean;
  readonly onEdit: TeamFlowInspectorProps["onEdit"];
}) {
  const gt = useGT();
  const origin = agent.origin!;
  const catalog =
    Option.getOrUndefined(
      AsyncResult.value(
        useAtomValue(serverEnvironment.teamFlowsLive({ environmentId, input: {} })),
      ),
    ) ?? [];
  const source = catalog.find((flow) => flow.id === origin.flowId);
  const newer =
    origin.kind === "link" && source !== undefined && source.version > (origin.version ?? 0)
      ? source
      : undefined;
  const latestGraph = useEnvironmentQuery(
    newer === undefined
      ? null
      : serverEnvironment.teamFlowVersion({
          environmentId,
          input: { id: newer.id, version: newer.version },
        }),
  ).data?.graph;
  const sourceAgent = latestGraph?.agents.find((candidate) => candidate.id === origin.agentId);
  const differs = sourceAgent !== undefined && linkedAgentDiffers(agent, sourceAgent);
  const labels = useKindLabels();
  const modeChange =
    sourceAgent !== undefined &&
    isTextOnlyTeamFlowAgent(sourceAgent) !== isTextOnlyTeamFlowAgent(agent);
  return (
    <div className="grid gap-1.5 rounded-lg border p-2.5 text-xs">
      <span className="flex items-center gap-1.5">
        {origin.kind === "link" ? (
          <LinkIcon aria-hidden className="size-3.5" />
        ) : (
          <CopyIcon aria-hidden className="size-3.5" />
        )}
        {origin.kind === "link"
          ? gt`Linked to ${{ team: source?.name ?? origin.flowId ?? "" }} v${{ version: origin.version ?? 0 }}`
          : gt`Copied from ${{ team: source?.name ?? origin.flowId ?? "" }} v${{ version: origin.version ?? 0 }}`}
      </span>
      {newer !== undefined && differs && modeChange ? (
        <span className="text-warning-foreground">
          {gt`This update changes how it works: ${{ before: labels.execution(isTextOnlyTeamFlowAgent(agent)) }} → ${{ after: labels.execution(isTextOnlyTeamFlowAgent(sourceAgent)) }}.`}
        </span>
      ) : null}
      {newer !== undefined && differs && !readOnly ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() =>
            onEdit?.((current) =>
              applyLinkedAgentUpdate(current, agent.id, sourceAgent, newer.version),
            )
          }
        >
          {gt`Update to v${{ version: newer.version }}`}
        </Button>
      ) : origin.kind === "link" ? (
        <span className="text-muted-foreground">
          <T>Up to date with its source.</T>
        </span>
      ) : null}
      {origin.kind === "link" && !readOnly ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() =>
            onEdit?.((current) =>
              updateAgent(current, agent.id, { origin: { ...origin, kind: "copy" } }),
            )
          }
        >
          <UnlinkIcon aria-hidden />
          <T>Stop following the source</T>
        </Button>
      ) : null}
    </div>
  );
}

function ConnectionTarget({
  targets,
  value,
  disabled,
  onChange,
}: {
  readonly targets: ReadonlyArray<TeamFlowNode>;
  readonly value: string;
  readonly disabled?: boolean;
  readonly onChange: (id: string) => void;
}) {
  const gt = useGT();
  const items = targets.map((candidate) => ({ value: candidate.id, label: candidate.name }));
  return (
    <Select
      items={items}
      value={value || null}
      disabled={disabled ?? false}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Connect to`} className="min-w-0 w-full">
        <SelectValue placeholder={gt`Choose a step…`} />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function AddConnection({
  choices,
  onConnect,
}: {
  readonly choices: ReturnType<typeof connectionChoices>;
  readonly onConnect: (to: string, kind: TeamFlowEdgeKind) => void;
}) {
  const gt = useGT();
  const labels = useKindLabels();
  const connectId = useId();
  const [kind, setKind] = useState<TeamFlowEdgeKind | null>(null);
  const [target, setTarget] = useState("");
  const choice = choices.find((item) => item.kind === kind);
  const first = choices[0];
  if (!first) return null;
  if (!choice)
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="justify-self-start"
        onClick={() => {
          setTarget("");
          setKind(first.kind);
        }}
      >
        <PlusIcon aria-hidden />
        <T>Add a connection</T>
      </Button>
    );
  const destination = choice.targets.find((candidate) => candidate.id === target);
  return (
    <div
      className="grid min-w-0 gap-2 rounded-lg border p-2.5"
      role="group"
      aria-labelledby={connectId}
    >
      <span id={connectId} className="text-sm font-medium">
        <T>Add a connection</T>
      </span>
      {choices.length > 1 ? (
        <Select
          items={choices.map((item) => ({ value: item.kind, label: labels.edge(item.kind) }))}
          value={choice.kind}
          onValueChange={(value) => {
            if (value !== null) {
              setTarget("");
              setKind(value);
            }
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Kind of connection`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {choices.map((item) => (
              <SelectItem key={item.kind} value={item.kind}>
                {labels.edge(item.kind)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <span className="text-xs text-muted-foreground">{labels.edge(choice.kind)}</span>
      )}
      <ConnectionTarget
        targets={choice.targets}
        value={destination?.id ?? ""}
        onChange={setTarget}
      />
      <div className="flex flex-wrap justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={() => setKind(null)}>
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!destination}
          onClick={() => {
            if (!destination) return;
            onConnect(destination.id, choice.kind);
            setKind(null);
          }}
        >
          <T context="verb, adds a connection between steps">Connect</T>
        </Button>
      </div>
    </div>
  );
}

function EdgePanel({
  graph,
  subflowId,
  index,
  onEdit,
  onSelect,
}: TeamFlowInspectorProps & { readonly index: number }) {
  const gt = useGT();
  const labels = useKindLabels();
  const scope = scopeOf(graph, subflowId);
  const edge = scope?.edges[index];
  if (scope === undefined || edge === undefined)
    return (
      <div className="p-3 text-sm text-muted-foreground">
        <T>This connection is no longer in the draft.</T>
      </div>
    );
  const readOnly = onEdit === undefined;
  const from = scope.nodes.find((node) => node.id === edge.from);
  const to = scope.nodes.find((node) => node.id === edge.to);
  const choices = from
    ? connectionChoices(
        scope,
        from,
        graph.agents.find((agent) => agent.id === from.agentId),
        edge,
      )
    : [];
  const targets = choices.find((choice) => choice.kind === edge.kind)?.targets ?? [];
  const kinds = choices
    .filter(
      (choice) =>
        choice.kind === edge.kind || choice.targets.some((target) => target.id === edge.to),
    )
    .map((choice) => choice.kind);
  const bounded = edge.kind !== "next";
  const labeled = edge.kind === "return" || (edge.kind === "next" && from?.kind === "router");
  const limits = Array.from({ length: TEAM_FLOW_LIMITS.edgeLimit }, (_, position) => position + 1);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader
        title={`${from?.name ?? edge.from} → ${to?.name ?? edge.to}`}
        onBack={() => onSelect(from === undefined ? null : { type: "node", id: from.id })}
        backLabel={gt`Back`}
      />
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-3">
        <Field label={<T>Connect to</T>}>
          <ConnectionTarget
            targets={targets}
            value={edge.to}
            disabled={readOnly || targets.length < 2}
            onChange={(to) => onEdit?.((current) => updateEdge(current, subflowId, index, { to }))}
          />
        </Field>
        <Field label={<T>Kind</T>}>
          <Select
            items={kinds.map((value) => ({ value, label: labels.edge(value) }))}
            value={edge.kind}
            disabled={readOnly || kinds.length < 2}
            onValueChange={(value) =>
              value === null
                ? undefined
                : onEdit?.((current) => updateEdge(current, subflowId, index, { kind: value }))
            }
          >
            <SelectTrigger size="sm" aria-label={gt`Kind of connection`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {kinds.map((value) => (
                <SelectItem key={value} value={value}>
                  {labels.edge(value)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        <p className="text-xs text-muted-foreground">
          {edge.kind === "next" ? (
            <T>
              Hands the result on. Several from one step run in parallel; a step waits for all that
              ran.
            </T>
          ) : edge.kind === "return" ? (
            <T>Sends the work back to an earlier step. Everything after it runs again.</T>
          ) : edge.kind === "consult" ? (
            <T>The step may ask this agent for advice, then carries on itself.</T>
          ) : (
            <T>The step may hand this agent a subtask and wait for it.</T>
          )}
        </p>
        {labeled ? (
          <Field
            label={edge.kind === "return" ? <T>When to send back</T> : <T>Branch label</T>}
            hint={
              edge.kind === "next" ? <T>The router picks one branch by its label.</T> : undefined
            }
          >
            <CommitInput
              key={`${index}-${edge.kind}`}
              value={edge.when ?? ""}
              maxLength={40}
              disabled={readOnly}
              required={edge.kind === "next"}
              onCommit={(when) =>
                onEdit?.((current) => updateEdge(current, subflowId, index, { when }))
              }
            />
          </Field>
        ) : null}
        {bounded ? (
          <Field label={<T>Limit per run</T>}>
            <Select
              items={limits.map((value) => ({ value: String(value), label: String(value) }))}
              value={String(edge.limit ?? 1)}
              disabled={readOnly}
              onValueChange={(value) =>
                value === null
                  ? undefined
                  : onEdit?.((current) =>
                      updateEdge(current, subflowId, index, { limit: Number(value) }),
                    )
              }
            >
              <SelectTrigger size="sm" aria-label={gt`Limit per run`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {limits.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {value}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
        ) : null}
        {readOnly ? null : (
          <Button
            type="button"
            size="xs"
            variant="ghost-destructive"
            className="justify-self-start"
            onClick={() => {
              onEdit?.((current) => removeEdge(current, subflowId, index));
              onSelect(from === undefined ? null : { type: "node", id: from.id });
            }}
          >
            <Trash2Icon aria-hidden />
            <T>Delete connection</T>
          </Button>
        )}
      </div>
    </div>
  );
}

/** The earlier step a `compact` or `from-step` context goes on from, among those it may use. */
function SourceStepField({
  graph,
  scope,
  node,
  context,
  readOnly,
  onChange,
}: {
  readonly graph: TeamFlow;
  readonly scope: NonNullable<ReturnType<typeof scopeOf>>;
  readonly node: TeamFlowNode;
  readonly context: "compact" | "from-step";
  readonly readOnly: boolean;
  readonly onChange: (sourceStepId: string | undefined) => void;
}) {
  const gt = useGT();
  const candidates = sourceSteps(graph, scope, node, context);
  // A source validation flags stays listed so the person sees it and can replace it.
  const stale =
    node.sourceStepId === undefined || candidates.some((step) => step.id === node.sourceStepId)
      ? []
      : scope.nodes.filter((step) => step.id === node.sourceStepId);
  const items = [
    { value: "", label: gt`Choose a step…` },
    ...[...candidates, ...stale].map((step) => ({ value: step.id, label: step.name })),
  ];
  return (
    <Field
      label={<T>Source step</T>}
      hint={
        candidates.length > 0 ? undefined : (
          <span className="text-warning">
            {context === "from-step" ? (
              <T>No earlier step of this agent finishes on every route before this one.</T>
            ) : (
              <T>No earlier agent step finishes on every route before this one.</T>
            )}
          </span>
        )
      }
    >
      <Select
        items={items}
        value={node.sourceStepId ?? ""}
        disabled={readOnly}
        onValueChange={(value) => onChange(value === null || value === "" ? undefined : value)}
      >
        <SelectTrigger size="sm" aria-label={gt`Source step for ${{ step: node.name }}`}>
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
    </Field>
  );
}

/** An argument as typed: spaces and empty text are kept, since each runs exactly as written. */
function ArgumentInput({
  value,
  index,
  disabled,
  onCommit,
}: {
  readonly value: string;
  readonly index: number;
  readonly disabled: boolean;
  readonly onCommit: (value: string) => boolean;
}) {
  const gt = useGT();
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  if (value !== shown) {
    setShown(value);
    setText(value);
  }
  const commit = () => {
    if (text !== value) onCommit(text);
  };
  return (
    <Input
      size="sm"
      value={text}
      maxLength={500}
      disabled={disabled}
      autoComplete="off"
      spellCheck={false}
      aria-label={gt`Argument ${{ position: index + 1 }}`}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
      }}
    />
  );
}

/**
 * A script step's project file and arguments, saved only when they are a path a run may use, and
 * shown exactly as each run's approval will ask for them.
 */
function ScriptFields({
  node,
  readOnly,
  earlier,
  onChange,
}: {
  readonly node: TeamFlowNode;
  readonly readOnly: boolean;
  readonly earlier: ReadonlyArray<TeamFlowNode>;
  readonly onChange: (patch: Patch<Omit<TeamFlowNode, "id">>) => void;
}) {
  const gt = useGT();
  const [problem, setProblem] = useState(false);
  const path = node.script?.path ?? "";
  const args = node.script?.args ?? [];
  const save = (nextPath: string, nextArgs: ReadonlyArray<string>): boolean => {
    if (nextPath === "") {
      setProblem(false);
      onChange({ script: undefined });
      return true;
    }
    const decoded = decodeScript({
      path: nextPath,
      ...(nextArgs.length === 0 ? {} : { args: nextArgs }),
    });
    setProblem(Exit.isFailure(decoded));
    if (Exit.isFailure(decoded)) return false;
    onChange({ script: decoded.value });
    return true;
  };
  return (
    <div className="grid gap-3 rounded-lg border p-2.5">
      <Field
        label={<T>Project file</T>}
        hint={<T>A path inside the project. It runs as a program, never through a shell.</T>}
      >
        <CommitInput
          value={path}
          maxLength={240}
          disabled={readOnly}
          required={false}
          placeholder="scripts/check.sh"
          aria-label={gt`Project file for ${{ step: node.name }}`}
          onCommit={(next) => save(next, args)}
        />
      </Field>
      <fieldset className="grid gap-1.5">
        <legend className="mb-1 text-sm font-medium">
          <T>Arguments</T>
        </legend>
        {args.map((arg, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- arguments repeat; only their position identifies them
          <div key={index} className="flex items-center gap-1">
            <ArgumentInput
              value={arg}
              index={index}
              disabled={readOnly}
              onCommit={(next) =>
                save(
                  path,
                  args.map((old, at) => (at === index ? next : old)),
                )
              }
            />
            {readOnly ? null : (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Remove argument ${{ position: index + 1 }}`}
                onClick={() =>
                  save(
                    path,
                    args.filter((_, at) => at !== index),
                  )
                }
              >
                <XIcon aria-hidden />
              </Button>
            )}
          </div>
        ))}
        {readOnly || args.length >= 16 ? null : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="justify-self-start"
            disabled={path === ""}
            onClick={() => save(path, [...args, ""])}
          >
            <PlusIcon aria-hidden />
            <T>Add argument</T>
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          <T>Each argument is passed as written. Nothing in it is expanded or run.</T>
        </span>
      </fieldset>
      {problem ? (
        <p className="text-xs text-destructive" role="alert">
          <T>
            Not saved: use a relative path inside the project, without control or invisible
            characters, and arguments of at most 500 characters.
          </T>
        </p>
      ) : null}
      {path === "" ? null : (
        <section
          className="grid gap-1 rounded-md bg-muted/50 p-2 text-xs"
          aria-label={gt`What each run asks you to approve`}
        >
          <span className="flex items-center gap-1.5 font-medium">
            <SquareTerminalIcon aria-hidden className="size-3.5" />
            <T>Each run asks you to approve exactly this:</T>
          </span>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
            <dt className="text-muted-foreground">
              <T>Executable</T>
            </dt>
            <dd className="font-mono wrap-anywhere">{JSON.stringify(path)}</dd>
            <dt className="text-muted-foreground">
              <T>Arguments</T>
            </dt>
            <dd className="font-mono wrap-anywhere">{JSON.stringify(args)}</dd>
          </dl>
          <span className="text-muted-foreground">
            <T>
              It runs in the project's folder on the machine with T3 Code. Simulating or importing
              the team never runs it.
            </T>
          </span>
        </section>
      )}
      <fieldset className="grid gap-1.5">
        <legend className="mb-1 text-sm font-medium">
          <T>Results it reads</T>
        </legend>
        {earlier.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No earlier step finishes before this one.</T>
          </p>
        ) : (
          earlier.map((candidate) => (
            <label key={candidate.id} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={node.inputs?.includes(candidate.id) ?? false}
                disabled={readOnly}
                onCheckedChange={(next) => {
                  const inputs = next
                    ? [...(node.inputs ?? []), candidate.id].slice(0, 16)
                    : (node.inputs ?? []).filter((input) => input !== candidate.id);
                  onChange({ inputs: inputs.length === 0 ? undefined : inputs });
                }}
              />
              {candidate.name}
            </label>
          ))
        )}
        <span className="text-xs text-muted-foreground">
          <T>The script gets the message and these results as JSON on standard input.</T>
        </span>
      </fieldset>
    </div>
  );
}

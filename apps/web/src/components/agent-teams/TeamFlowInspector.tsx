import { useAtomValue } from "@effect/atom-react";
import {
  AgentTeamStrategySkill,
  type EnvironmentId,
  type RuntimeMode,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowContext,
  type TeamFlowEdgeKind,
  type TeamFlowIssue,
  type TeamFlowNode,
  type TeamFlowWorkspace,
  TEAM_FLOW_LIMITS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  CircleAlertIcon,
  CopyIcon,
  LinkIcon,
  PlusIcon,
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
  detachAgent,
  importAgent,
  linkedAgentDiffers,
  removeAgent,
  issueTarget,
  removalProblem,
  removeEdge,
  removeStep,
  type Patch,
  scopeOf,
  stepsBefore,
  updateAgent,
  updateEdge,
  updateNode,
} from "./teamFlowEditor.logic";
import { useEditProblemText, useIssueExplanation } from "./useIssueExplanation";
import { useTeamFlowModels } from "./useTeamFlowModels";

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

function useKindLabels() {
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
      }
    },
  };
}

function TeamPanel({
  environmentId,
  flowId,
  graph,
  subflowId,
  issues,
  onEdit,
  onSelect,
  onOpenSubflow,
  onFocusIssue,
}: TeamFlowInspectorProps) {
  const gt = useGT();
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
                      <span>{explainIssue(issue.code)}</span>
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
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent"
                    onClick={() => onSelect({ type: "agent", id: agent.id })}
                  >
                    <span className="grid min-w-0 flex-1">
                      <span className="truncate text-sm">{agent.name}</span>
                      <span
                        className={cn(
                          "truncate text-xs",
                          model.unavailable ? "text-warning" : "text-muted-foreground",
                        )}
                      >
                        {model.unavailable
                          ? gt`${{ model: model.name }} (unavailable)`
                          : model.name}
                        {" · "}
                        {gt`${plural({ count: uses.length }, { one: part`${{ count: uses.length }} step`, other: part`${{ count: uses.length }} steps` })}`}
                      </span>
                    </span>
                    {agent.origin?.kind === "link" ? (
                      <LinkIcon aria-label={gt`Linked to another team`} className="size-3.5" />
                    ) : null}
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
  onEdit,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly flowId: string | null;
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
  const legacy = settings.agentTeams;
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
              className="min-w-0 flex-1"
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
  const connectId = useId();
  const scope = scopeOf(graph, subflowId);
  const node = scope?.nodes.find((candidate) => candidate.id === nodeId);
  const [target, setTarget] = useState("");
  const [kind, setKind] = useState<TeamFlowEdgeKind>("next");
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
  const contexts: ReadonlyArray<TeamFlowContext> = ["thread", "fresh", "continue", "selected"];
  const reliable = new Set(stepsBefore(scope, node.id).map((candidate) => candidate.id));
  // A result that is already chosen stays listed, so the person can clear what validation flags.
  const earlier = scope.nodes.filter(
    (candidate) => reliable.has(candidate.id) || (node.inputs?.includes(candidate.id) ?? false),
  );
  const outgoing = scope.edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => edge.from === node.id);
  const targets = scope.nodes.filter(
    (candidate) => candidate.id !== node.id && candidate.kind !== "start",
  );
  const edgeKinds: ReadonlyArray<TeamFlowEdgeKind> = ["next", "return", "consult", "delegate"];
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
              <Field label={<T>Context</T>}>
                <Select
                  items={contexts.map((value) => ({ value, label: labels.context(value) }))}
                  value={node.context ?? "fresh"}
                  disabled={readOnly}
                  onValueChange={(value) =>
                    value === null
                      ? undefined
                      : edit({
                          context: value,
                          inputs: value === "selected" ? (node.inputs ?? []) : undefined,
                        })
                  }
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

        <section className="grid gap-1.5" aria-label={gt`Connections from ${{ step: node.name }}`}>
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
                      className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-start text-sm hover:bg-accent"
                      onClick={() => onSelect({ type: "edge", index })}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {labels.edge(edge.kind)} → {to?.name ?? edge.to}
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
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {readOnly || node.kind === "output" || targets.length === 0 ? null : (
            <div className="grid gap-1.5" role="group" aria-labelledby={connectId}>
              <span id={connectId} className="sr-only">
                <T>Add a connection</T>
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Select
                  items={edgeKinds.map((value) => ({ value, label: labels.edge(value) }))}
                  value={kind}
                  onValueChange={(value) => (value === null ? undefined : setKind(value))}
                >
                  <SelectTrigger size="sm" aria-label={gt`Kind of connection`} className="w-auto">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {edgeKinds.map((value) => (
                      <SelectItem key={value} value={value}>
                        {labels.edge(value)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  items={[
                    { value: "", label: gt`Choose a step…` },
                    ...targets.map((candidate) => ({ value: candidate.id, label: candidate.name })),
                  ]}
                  value={target}
                  onValueChange={(value) => setTarget(value ?? "")}
                >
                  <SelectTrigger size="sm" aria-label={gt`Connect to`} className="min-w-0 flex-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="">{gt`Choose a step…`}</SelectItem>
                    {targets.map((candidate) => (
                      <SelectItem key={candidate.id} value={candidate.id}>
                        {candidate.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={target === ""}
                  onClick={() => {
                    onEdit?.((current) => connect(current, subflowId, node.id, target, kind));
                    setTarget("");
                  }}
                >
                  <PlusIcon aria-hidden />
                  <T context="verb, adds a connection between steps">Connect</T>
                </Button>
              </div>
            </div>
          )}
        </section>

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
  agentId,
  selection,
  onEdit,
  onSelect,
}: TeamFlowInspectorProps & { readonly agentId: string }) {
  const gt = useGT();
  const m = useMessages();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const agent = graph.agents.find((candidate) => candidate.id === agentId);
  const [skill, setSkill] = useState("");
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
              onChange={(modelSelection) => edit({ modelSelection })}
            />
          )}
        </div>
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
          {readOnly || (agent.skills ?? []).length >= 8 ? null : (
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
  const kinds: ReadonlyArray<TeamFlowEdgeKind> = ["next", "return", "consult", "delegate"];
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
        <Field label={<T>Kind</T>}>
          <Select
            items={kinds.map((value) => ({ value, label: labels.edge(value) }))}
            value={edge.kind}
            disabled={readOnly}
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

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isTextOnlyTeamFlowAgent,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowNode,
} from "@t3tools/contracts/teamFlow";
import { diffWordsWithSpace } from "diff";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { resolveRuntimeModeOption } from "../chat/runtimeModeConfig";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { useKindLabels } from "./TeamFlowInspector";
import {
  changeEdge,
  scopeOf,
  type AgentField,
  type NodeField,
  type TeamFlowChange,
} from "./teamFlowEditor.logic";
import { useTeamFlowMatchText } from "./TeamFlowCanvas";
import { useTeamFlowModels } from "./useTeamFlowModels";

export function useDescribeChange(environmentId: EnvironmentId) {
  const gt = useGT();
  const models = useTeamFlowModels(environmentId);
  const kinds = useKindLabels();
  const nodeField = (field: string) => {
    switch (field) {
      case "name":
        return gt({ context: "changed field of a team step" })`name`;
      case "task":
        return gt({ context: "changed field of a team step" })`task`;
      case "agent":
        return gt({ context: "changed field of a team step" })`agent`;
      case "context":
        return gt({ context: "changed field of a team step" })`context`;
      case "inputs":
        return gt({ context: "changed field of a team step" })`inputs`;
      case "kind":
        return gt({ context: "changed field of a team step" })`kind`;
      case "subflow":
        return gt({ context: "changed field of a team step" })`subflow`;
      case "source":
        return gt({ context: "changed field of a team step" })`source step`;
      case "script":
        return gt({ context: "changed field of a team step" })`script`;
      case "fields":
        return gt({ context: "changed field of a team step" })`fields`;
      case "subagents":
        return gt({ context: "changed field of a team agent" })`subagents`;
      case "execution":
        return gt({ context: "changed field of a team agent" })`how it works`;
      case "lean":
        return gt({ context: "changed field of a team agent" })`session`;
      case "model":
        return gt({ context: "changed field of a team agent" })`model`;
      case "instructions":
        return gt({ context: "changed field of a team agent" })`instructions`;
      case "runtimeMode":
        return gt({ context: "changed field of a team agent" })`permissions`;
      case "skills":
        return gt({ context: "changed field of a team agent" })`skills`;
      case "workspace":
        return gt({ context: "changed field of a team agent" })`workspace`;
      case "origin":
        return gt({ context: "changed field of a team agent" })`source`;
      case "when":
        return gt({ context: "changed field of a team connection" })`label`;
      default:
        return gt({ context: "changed field of a team connection" })`limit`;
    }
  };
  return (change: TeamFlowChange, before: TeamFlow, after: TeamFlow) => {
    const stepName = (subflowId: string | null, id: string, graph: TeamFlow) =>
      (subflowId === null
        ? graph.nodes
        : (graph.subflows?.find((s) => s.id === subflowId)?.nodes ?? [])
      ).find((node) => node.id === id)?.name ?? id;
    switch (change.type) {
      case "team":
        return {
          title:
            change.field === "name"
              ? gt`Team name`
              : change.field === "description"
                ? gt`Description`
                : change.field === "budget"
                  ? gt`Token budget`
                  : gt`Start step`,
          detail:
            change.field === "name"
              ? `${before.name} → ${after.name}`
              : gt({ context: "a value was edited" })`Changed`,
          tone: "changed" as const,
          sensitive: false,
        };
      case "node":
        return {
          title: change.name,
          detail:
            change.change === "added"
              ? change.after?.kind === "script"
                ? gt`New script step`
                : gt`New step`
              : change.change === "removed"
                ? gt`Removed from the graph`
                : gt`Changes its ${{ fields: change.fields.map(nodeField).join(", ") }}`,
          tone: change.change,
          // What runs on the machine, and which session a step goes on in, deserve a second look.
          sensitive:
            change.fields.includes("script") ||
            change.fields.includes("kind") ||
            change.fields.includes("source") ||
            (change.change === "added" && change.after?.kind === "script"),
        };
      case "agent": {
        const model =
          change.before !== undefined &&
          change.after !== undefined &&
          change.fields.includes("model")
            ? `${models.describe(change.before.modelSelection).name} → ${models.describe(change.after.modelSelection).name}`
            : null;
        const reach = gt`${plural(
          { count: change.uses.length },
          {
            one: part`${{ count: change.uses.length }} step`,
            other: part`${{ count: change.uses.length }} steps`,
          },
        )}`;
        const mode = (agent: TeamFlow["agents"][number]) =>
          isTextOnlyTeamFlowAgent(agent)
            ? gt({ context: "how a team agent works" })`Text only`
            : gt({ context: "how a team agent works" })`Full agent`;
        return {
          title: change.name,
          detail:
            change.change === "added"
              ? gt`New agent on ${{ model: models.describe(change.after!.modelSelection).name }}`
              : change.change === "removed"
                ? gt`Agent removed`
                : model !== null && change.fields.length === 1
                  ? gt`${{ model }} · ${{ reach }}`
                  : change.fields.length === 1 && change.fields[0] === "execution"
                    ? gt`${{ before: mode(change.before!) }} → ${{ after: mode(change.after!) }} · ${{ reach }}`
                    : gt`Changes its ${{ fields: change.fields.map(nodeField).join(", ") }} · ${{ reach }}`,
          tone: change.change,
          // Permissions, workspace and mode widen what an agent may do, so the person looks twice.
          sensitive:
            change.fields.includes("runtimeMode") ||
            change.fields.includes("workspace") ||
            change.fields.includes("subagents") ||
            change.fields.includes("execution"),
        };
      }
      case "edge": {
        const graph = change.change === "removed" ? before : after;
        const route = `${stepName(change.subflowId, change.edge.from, graph)} → ${stepName(change.subflowId, change.edge.to, graph)}`;
        const label = (edge: typeof change.edge) =>
          [kinds.edge(edge.kind), edge.when, edge.limit && `×${edge.limit}`]
            .filter(Boolean)
            .join(" ");
        if (change.before && change.fields.includes("kind"))
          return {
            title: route,
            detail: `${label(change.before)} → ${label(change.edge)}`,
            tone: change.change,
            sensitive: false,
          };
        return {
          title: `${route} · ${label(change.edge)}`,
          detail:
            change.change === "added"
              ? gt`New connection`
              : change.change === "removed"
                ? gt`Connection removed`
                : change.fields.includes("match")
                  ? gt`Changes its condition`
                  : change.fields.includes("limit")
                    ? gt`Limit ${{ before: change.before?.limit ?? 0 }} → ${{ after: change.edge.limit ?? 0 }}`
                    : gt`Label ${{ before: change.before?.when ?? "" }} → ${{ after: change.edge.when ?? "" }}`,
          tone: change.change,
          sensitive: false,
        };
      }
      case "subflow":
        return {
          title: change.name,
          detail:
            change.change === "added"
              ? gt`New subflow`
              : change.change === "removed"
                ? gt`Subflow removed`
                : gt`Subflow renamed`,
          tone: change.change === "renamed" ? ("changed" as const) : change.change,
          sensitive: false,
        };
    }
  };
}

function useChangeValue(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const kinds = useKindLabels();
  const matchText = useTeamFlowMatchText();
  const models = useTeamFlowModels(environmentId);
  const agentValue = (agent: TeamFlowAgent, field: AgentField) => {
    switch (field) {
      case "instructions":
        return agent.instructions;
      case "name":
        return agent.name;
      case "model": {
        const model = agent.modelSelection;
        return [
          models.describe(model).name,
          model.instanceId,
          ...(model.options ?? []).map((option) => `${option.id} ${String(option.value)}`),
        ].join(" · ");
      }
      case "workspace":
        return agent.workspace === "isolated" ? gt`Its own worktree` : gt`The thread's workspace`;
      case "runtimeMode":
        return agent.runtimeMode
          ? resolveRuntimeModeOption(agent.runtimeMode, m).label
          : gt`Same as the thread`;
      case "execution":
        return kinds.execution(isTextOnlyTeamFlowAgent(agent));
      case "skills":
        return agent.skills?.join(", ");
      case "lean":
        return agent.lean === "tools"
          ? gt`Lean`
          : agent.lean === "project"
            ? gt`Lean, project settings only`
            : gt`Full`;
      case "subagents":
        return agent.subagents ? gt`May start subagents` : gt`Starts no subagents`;
      case "origin":
        return (
          agent.origin &&
          [agent.origin.kind, agent.origin.agentId, agent.origin.flowId, agent.origin.version]
            .filter(Boolean)
            .join(" · ")
        );
    }
  };
  return (change: TeamFlowChange, graph: TeamFlow, side: "before" | "after") => {
    const scope = "subflowId" in change ? scopeOf(graph, change.subflowId) : graph;
    const step = (id: string) => scope?.nodes.find((n) => n.id === id)?.name ?? id;
    const subflow = (id: string) => graph.subflows?.find((s) => s.id === id)?.name;
    const agent = (id: string) => graph.agents.find((a) => a.id === id)?.name;
    const nodeValue = (node: TeamFlowNode, field: NodeField) => {
      switch (field) {
        case "name":
          return node.name;
        case "task":
          return node.task;
        case "agent":
          return node.agentId && agent(node.agentId);
        case "context":
          return node.context && kinds.context(node.context);
        case "inputs":
          return node.inputs?.map(step).join(", ");
        case "kind":
          return kinds.node(node.kind);
        case "subflow":
          return node.subflowId && subflow(node.subflowId);
        case "source":
          return node.sourceStepId && step(node.sourceStepId);
        case "script":
          return (
            node.script &&
            [
              node.script.path,
              ...(node.script.args ?? []),
              ...(node.script.approval === "run" ? [gt`asks once per run`] : []),
            ].join(" · ")
          );
        case "fields":
          return node.fields
            ?.map(({ name, values }) => (values ? `${name}: ${values.join(" | ")}` : name))
            .join(", ");
        case "skills":
          return node.skills === undefined
            ? gt`The agent's skills`
            : node.skills.join(", ") || gt`No skills`;
        case "workspace":
          return node.workspaceFrom === undefined
            ? gt`As its agent is set`
            : gt`The worktree of ${{ step: step(node.workspaceFrom) }}`;
      }
    };
    switch (change.type) {
      case "team":
        if (change.field === "budget") return graph.budget?.tokens.toLocaleString();
        return change.field === "entry" ? step(graph.entry) : graph[change.field];
      case "node": {
        const node = change[side];
        if (!node) return;
        return change.fields.length
          ? change.fields.map((field) => nodeValue(node, field) || gt`Not set`).join(" · ")
          : [node.name, node.task].filter(Boolean).join(" · ");
      }
      case "agent": {
        const target = change[side];
        if (!target) return;
        return change.fields.length
          ? change.fields.map((field) => agentValue(target, field) || gt`Not set`).join(" · ")
          : [target.name, target.instructions].filter(Boolean).join(" · ");
      }
      case "subflow":
        return subflow(change.subflowId);
      case "edge": {
        const edge = changeEdge(change, side);
        return (
          edge &&
          [
            kinds.edge(edge.kind),
            `${step(edge.from)} → ${step(edge.to)}`,
            edge.when,
            edge.match && matchText(edge.match, scope?.nodes ?? []),
            edge.limit && `×${edge.limit}`,
          ]
            .filter(Boolean)
            .join(" · ")
        );
      }
    }
  };
}

function changedWords(left: string, right: string, side: "before" | "after") {
  const chunks = diffWordsWithSpace(left, right, { maxEditLength: 160 });
  if (!chunks) return side === "after" ? right : left;
  const content = [];
  let offset = 0;
  for (const part of chunks) {
    if (side === "before" ? part.added : part.removed) continue;
    if (part.added || part.removed) {
      content.push(
        <mark
          key={offset}
          className={cn(
            "rounded-sm text-foreground",
            part.added ? "bg-success/20" : "bg-warning/20",
          )}
        >
          {part.value}
        </mark>,
      );
    } else content.push(part.value);
    offset += part.value.length;
  }
  return content;
}

function revealChange(container: HTMLDivElement | null) {
  const first = container?.querySelector("mark");
  if (container && first && container.scrollHeight > container.clientHeight)
    container.scrollTop = Math.max(0, first.offsetTop - container.clientHeight / 3);
}

/** A node's task, instructions and model options can change without moving anything on the canvas. */
export function TeamFlowComparison({
  environmentId,
  before,
  after,
  changes,
  index,
  side,
  onSide,
  onLocate,
}: {
  readonly environmentId: EnvironmentId;
  readonly before: TeamFlow;
  readonly after: TeamFlow;
  readonly changes: readonly TeamFlowChange[];
  readonly index: number;
  readonly side: "before" | "after";
  readonly onSide: (side: "before" | "after") => void;
  readonly onLocate: (change: TeamFlowChange) => void;
}) {
  const gt = useGT();
  const describe = useDescribeChange(environmentId);
  const value = useChangeValue(environmentId);
  const change = changes[index];
  if (!change) return null;
  const detail = describe(change, before, after);
  const title =
    change.type === "node" || change.type === "agent"
      ? (change[side]?.name ?? detail.title)
      : detail.title;
  const left = value(change, before, "before") || gt`Not set`;
  const right = value(change, after, "after") || gt`Not set`;
  return (
    <section
      aria-label={gt`Compare`}
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2",
        side === "before" ? "bg-warning/5" : "bg-success/5",
      )}
    >
      <ToggleGroup
        aria-label={gt`Compare`}
        value={[side]}
        onValueChange={(values) => {
          const next = values[0];
          if (next === "before" || next === "after") onSide(next);
        }}
      >
        <ToggleGroupItem value="before" size="sm">
          <T context="the graph before a proposal">Before</T>
        </ToggleGroupItem>
        <ToggleGroupItem value="after" size="sm">
          <T context="the graph after a proposal">After</T>
        </ToggleGroupItem>
      </ToggleGroup>
      <div
        className="order-last grid min-w-0 basis-full gap-0.5 @2xl:order-none @2xl:flex-1"
        aria-live="polite"
      >
        <div className="truncate text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{title}</span> · {detail.detail}
        </div>
        <div
          key={`${index}:${side}`}
          ref={revealChange}
          className="relative max-h-20 overflow-y-auto text-sm whitespace-pre-wrap wrap-anywhere"
        >
          {changedWords(left, right, side)}
        </div>
      </div>
      {changes.length > 1 && (
        <div className="ms-auto flex items-center gap-1">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Previous change`}
            onClick={() => onLocate(changes.at(index - 1)!)}
          >
            <ChevronLeftIcon aria-hidden />
          </Button>
          <span className="text-xs tabular-nums text-muted-foreground">
            {index + 1} / {changes.length}
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Next change`}
            onClick={() => onLocate(changes[(index + 1) % changes.length]!)}
          >
            <ChevronRightIcon aria-hidden />
          </Button>
        </div>
      )}
    </section>
  );
}

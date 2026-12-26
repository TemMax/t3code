import {
  isTextOnlyTeamFlowAgent,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowEdge,
  type TeamFlowMatch,
  type TeamFlowNode,
  type TeamFlowPosition,
  type TeamFlowProgress,
  type TeamFlowStepProgress,
} from "@t3tools/contracts/teamFlow";
import { teamFlowScope } from "@t3tools/shared/teamFlowRuntime";
import { useGT } from "gt-react";
import {
  BotIcon,
  CheckCheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  CodeXmlIcon,
  FlaskConicalIcon,
  HandIcon,
  MessageSquareIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  Repeat2Icon,
  ScanEyeIcon,
  ScanIcon,
  SearchCheckIcon,
  SplitIcon,
  SquareTerminalIcon,
  WorkflowIcon,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { createElement, type ReactNode, useEffect, useRef, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { edgeKey, layoutScope, nodeSize, scopeOf, type NodeMark } from "./teamFlowEditor.logic";

const ICONS: Readonly<Record<string, LucideIcon>> = {
  split: SplitIcon,
  "message-square": MessageSquareIcon,
  "code-xml": CodeXmlIcon,
  "messages-square": MessagesSquareIcon,
  "flask-conical": FlaskConicalIcon,
  "scan-eye": ScanEyeIcon,
  "scan-search": SearchCheckIcon,
  hand: HandIcon,
  "check-check": CheckCheckIcon,
  workflow: WorkflowIcon,
  bot: BotIcon,
};

const KIND_ICONS: Readonly<Record<TeamFlowNode["kind"], LucideIcon>> = {
  start: MessageSquareTextIcon,
  agent: BotIcon,
  router: SplitIcon,
  approval: HandIcon,
  output: CheckCheckIcon,
  subflow: WorkflowIcon,
  script: SquareTerminalIcon,
};

const TONES: Readonly<Record<NonNullable<TeamFlowNode["tone"]>, string>> = {
  blue: "text-info",
  green: "text-success",
  purple: "text-guest",
  amber: "text-warning",
  muted: "text-muted-foreground",
};

const teamFlowNodeIcon = (node: Pick<TeamFlowNode, "kind" | "icon">): LucideIcon =>
  (node.icon === undefined ? undefined : ICONS[node.icon]) ?? KIND_ICONS[node.kind];

export function TeamFlowNodeIcon({
  node,
  ...props
}: LucideProps & { readonly node: Pick<TeamFlowNode, "kind" | "icon"> }) {
  return createElement(teamFlowNodeIcon(node), props);
}

const toneOf = (node: TeamFlowNode) =>
  TONES[
    node.tone ?? (node.kind === "approval" ? "amber" : node.kind === "output" ? "green" : "blue")
  ];

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2;
const PADDING = 56;
const COMPACT_MIN_ZOOM = 0.15;
const COMPACT_PADDING = 20;

interface Viewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface TeamFlowCanvasMarks {
  readonly nodes: ReadonlyMap<string, NodeMark>;
  readonly edges: ReadonlyMap<string, NodeMark>;
  /** `before` shows the old graph, so what goes away stands out; `after` shows what comes. */
  readonly side: "before" | "after";
}

export interface TeamFlowCanvasProps {
  readonly graph: TeamFlow;
  /** The subflow shown, or null for the team's own steps. */
  readonly subflowId?: string | null;
  readonly label: string;
  readonly selectedNodeId?: string | null;
  readonly selectedEdgeIndex?: number | null;
  readonly onSelectNode?: (nodeId: string | null) => void;
  readonly onSelectEdge?: (index: number) => void;
  /** Double click or Enter on a selected step: open its settings. */
  readonly onOpenNode?: (nodeId: string) => void;
  /** Present when steps may be moved: called once per drag, at the drop. */
  readonly onMoveNode?: (nodeId: string, position: TeamFlowPosition) => void;
  /** Present when steps may be connected by dragging from a step's handle onto another. */
  readonly onConnect?: (from: string, to: string) => void;
  /** The handle's click: add a step after this one. */
  readonly onAddAfter?: (nodeId: string) => void;
  /** A run or simulation drawn on the graph: each step's latest attempt. */
  readonly progress?: TeamFlowProgress | null;
  readonly marks?: TeamFlowCanvasMarks | null;
  /** Briefly ringed, as when the chat points at a step. */
  readonly spotNodeId?: string | null;
  /** Each step's agent line; the default shows the model id. */
  readonly describeAgent?: (agent: TeamFlowAgent) => string;
  /** Overlays at the top corners of the canvas. */
  readonly topStart?: ReactNode;
  readonly topEnd?: ReactNode;
  readonly bottomEnd?: ReactNode;
  readonly className?: string;
  /** The canvas fits the graph again whenever this changes, as when a proposal is shown. */
  readonly viewKey?: string;
  /**
   * A small overview inside a scrolling panel: always fitted to its size, without zoom or pan,
   * so the wheel and touch scroll the panel instead.
   */
  readonly compact?: boolean;
}

const center = (node: TeamFlowNode, positions: ReadonlyMap<string, TeamFlowPosition>) =>
  positions.get(node.id) ?? { x: 0, y: 0 };

function latestSteps(
  graph: TeamFlow,
  progress: TeamFlowProgress | null | undefined,
  subflowId: string | null,
): ReadonlyMap<string, TeamFlowStepProgress> {
  const steps = new Map<string, TeamFlowStepProgress>();
  for (const step of progress?.steps ?? []) {
    const path = step.subflowPath ?? [];
    // A subflow's own steps show only when that subflow is open; its parent step shows the rest.
    if (subflowId === null ? path.length > 0 : teamFlowScope(graph, path)?.id !== subflowId)
      continue;
    // Attempts start over inside each call to a subflow. The latest one is last in the log.
    steps.set(step.nodeId, step);
  }
  return steps;
}

interface EdgeShape {
  readonly path: string;
  readonly labelAt: TeamFlowPosition;
}

function edgeShape(
  edge: TeamFlowEdge,
  from: TeamFlowNode,
  to: TeamFlowNode,
  positions: ReadonlyMap<string, TeamFlowPosition>,
  index: number,
  nodes: ReadonlyArray<TeamFlowNode>,
): EdgeShape {
  const a = center(from, positions);
  const b = center(to, positions);
  const sa = nodeSize(from);
  const sb = nodeSize(to);
  if (edge.kind === "return") {
    // Pass to the right of every step in between, which would hide the line and its label.
    const passed = nodes.flatMap((node) => {
      const { x, y } = center(node, positions);
      return y >= Math.min(a.y, b.y) && y <= Math.max(a.y, b.y)
        ? [x + nodeSize(node).width / 2]
        : [];
    });
    const edgeOf = Math.max(a.x + sa.width / 2, b.x + sb.width / 2);
    const wide = Math.max(...passed) > edgeOf;
    // The curve reaches only three quarters of the way to its control points.
    const out =
      (wide ? edgeOf + ((Math.max(...passed) - edgeOf) * 4) / 3 : edgeOf) + 56 + (index % 3) * 14;
    const start = { x: a.x + sa.width / 2, y: a.y };
    const end = { x: b.x + sb.width / 2, y: b.y };
    return {
      path: `M${start.x} ${start.y} C${out} ${start.y},${out} ${end.y},${end.x + 4} ${end.y}`,
      labelAt: {
        x: wide ? Math.max(...passed) + 64 : out - 14,
        y: (start.y + end.y) / 2,
      },
    };
  }
  if (edge.kind === "consult" || edge.kind === "delegate") {
    const right = b.x >= a.x;
    const start = { x: a.x + (right ? sa.width / 2 : -sa.width / 2), y: a.y };
    const end = { x: b.x + (right ? -sb.width / 2 - 4 : sb.width / 2 + 4), y: b.y };
    const mid = (start.x + end.x) / 2;
    return {
      path: `M${start.x} ${start.y} C${mid} ${start.y},${mid} ${end.y},${end.x} ${end.y}`,
      labelAt: { x: mid, y: (start.y + end.y) / 2 },
    };
  }
  const start = { x: a.x, y: a.y + sa.height / 2 };
  const end = { x: b.x, y: b.y - sb.height / 2 - 4 };
  if (end.y > start.y + 12) {
    const mid = (start.y + end.y) / 2;
    return {
      path: `M${start.x} ${start.y} C${start.x} ${mid},${end.x} ${mid},${end.x} ${end.y}`,
      // Past other layers, the middle may lie under a step; the gap above the target never does.
      labelAt:
        end.y - start.y > 160 ? { x: end.x, y: end.y - 34 } : { x: (start.x + end.x) / 2, y: mid },
    };
  }
  // A step placed above the one before it: loop around beside both.
  const side = Math.max(a.x, b.x) + Math.max(sa.width, sb.width) / 2 + 40;
  return {
    path: `M${start.x} ${start.y} C${start.x} ${start.y + 60},${side} ${start.y + 60},${side} ${(start.y + end.y) / 2} S${end.x} ${end.y - 60},${end.x} ${end.y}`,
    labelAt: { x: side, y: (start.y + end.y) / 2 },
  };
}

const EDGE_TONE: Readonly<Record<TeamFlowEdge["kind"], string>> = {
  next: "stroke-muted-foreground/55",
  return: "stroke-warning",
  consult: "stroke-guest/80",
  delegate: "stroke-guest/80",
};

const MARK_EDGE_TONE: Readonly<Record<NodeMark, string>> = {
  added: "stroke-success",
  changed: "stroke-success",
  removed: "stroke-destructive",
};

/**
 * One scope of a team graph: steps as cards over their connections, with zoom, pan and fit.
 * Editing callbacks turn on dragging and connecting; without them it only shows, as for a run.
 */
/** A step status in a few words, as the graph and the run journal show it. */
export function useTeamFlowStepStatusText() {
  const gt = useGT();
  return (status: TeamFlowStepProgress["status"]) => {
    switch (status) {
      case "running":
        return gt({ context: "team step status" })`Running`;
      case "completed":
        return gt({ context: "team step status" })`Done`;
      case "waiting-approval":
        return gt({ context: "team step status" })`Waiting for you`;
      case "failed":
        return gt({ context: "team step status" })`Failed`;
      case "cancelled":
        return gt({ context: "team step status" })`Stopped`;
      case "exhausted":
        return gt({ context: "team step status" })`Out of retries`;
      case "skipped":
        return gt({ context: "team step status" })`Skipped`;
      case "pending":
        return gt({ context: "team step status" })`Not yet`;
    }
  };
}

/** A connection's condition in one line, such as `verdict = fail`. */
export function useTeamFlowMatchText() {
  const gt = useGT();
  return (match: TeamFlowMatch, nodes: ReadonlyArray<TeamFlowNode>) => {
    if ("field" in match) {
      const step = nodes.find((node) => node.id === match.step)?.name ?? match.step;
      return `${step === undefined ? "" : `${step}: `}${match.field} = ${match.equals}`;
    }
    switch (match.request) {
      case "command":
        return gt`message is ${{ text: match.text }}`;
      case "starts-with":
        return gt`message starts with ${{ text: match.text }}`;
      case "contains":
        return gt`message contains ${{ text: match.text }}`;
    }
  };
}

export function TeamFlowCanvas({
  graph,
  subflowId = null,
  label,
  selectedNodeId = null,
  selectedEdgeIndex = null,
  onSelectNode,
  onSelectEdge,
  onOpenNode,
  onMoveNode,
  onConnect,
  onAddAfter,
  progress,
  marks,
  spotNodeId,
  describeAgent,
  topStart,
  topEnd,
  bottomEnd,
  className,
  viewKey = "",
  compact = false,
}: TeamFlowCanvasProps) {
  const gt = useGT();
  const scope = scopeOf(graph, subflowId);
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ readonly width: number; readonly height: number } | null>(
    null,
  );
  const [viewport, setViewport] = useState<Viewport | null>(null);
  const [fittedFor, setFittedFor] = useState<string | null>(null);
  const [drag, setDrag] = useState<{
    readonly nodeId: string;
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly origin: TeamFlowPosition;
    readonly moved: boolean;
    readonly position: TeamFlowPosition;
  } | null>(null);
  const [pan, setPan] = useState<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly origin: Viewport;
  } | null>(null);
  const [wire, setWire] = useState<{
    readonly from: string;
    readonly pointerId: number;
    readonly at: TeamFlowPosition;
    readonly over: string | null;
  } | null>(null);
  const suppressClick = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the canvas follows its element's size, which only a ResizeObserver reports
  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    return observeResize(element, (entries) => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      const { width, height } = entry.contentRect;
      setSize((current) =>
        current !== null && current.width === width && current.height === height
          ? current
          : { width, height },
      );
    });
  }, []);

  const positions = scope === undefined ? new Map<string, TeamFlowPosition>() : layoutScope(scope);
  const livePositions =
    drag?.moved === true ? new Map(positions).set(drag.nodeId, drag.position) : positions;
  const nodes = scope?.nodes ?? [];

  const bounds = () => {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of nodes) {
      const at = center(node, positions);
      const { width, height } = nodeSize(node);
      minX = Math.min(minX, at.x - width / 2);
      maxX = Math.max(maxX, at.x + width / 2 + (hasReturnFrom(node.id) ? 80 : 0));
      minY = Math.min(minY, at.y - height / 2);
      maxY = Math.max(maxY, at.y + height / 2);
    }
    for (const [index, edge] of (scope?.edges ?? []).entries()) {
      const from = nodes.find((node) => node.id === edge.from);
      const to = nodes.find((node) => node.id === edge.to);
      if (edge.kind !== "return" || from === undefined || to === undefined) continue;
      maxX = Math.max(maxX, edgeShape(edge, from, to, positions, index, nodes).labelAt.x + 60);
    }
    if (!Number.isFinite(minX)) return { minX: -100, minY: -50, maxX: 100, maxY: 50 };
    return { minX, minY, maxX, maxY };
  };
  const hasReturnFrom = (id: string) =>
    scope?.edges.some((edge) => edge.kind === "return" && edge.from === id) ?? false;

  const fitViewport = (): Viewport | null => {
    if (size === null || size.width === 0 || size.height === 0) return null;
    const box = bounds();
    const padding = compact ? COMPACT_PADDING : PADDING;
    const width = box.maxX - box.minX + padding * 2;
    const height = box.maxY - box.minY;
    const tools = compact ? 0 : 48;
    const zoom = Math.min(
      1.1,
      Math.max(
        compact ? COMPACT_MIN_ZOOM : MIN_ZOOM,
        Math.min(
          size.width / width,
          size.height / (height + padding * 2),
          (size.height - tools) / (height + padding),
        ),
      ),
    );
    return {
      zoom,
      x: size.width / 2 - ((box.minX + box.maxX) / 2) * zoom,
      y:
        Math.min(size.height / 2, size.height - tools - (height * zoom) / 2) -
        ((box.minY + box.maxY) / 2) * zoom,
    };
  };

  // Switching between the side-by-side and stacked layouts changes both available dimensions.
  const fitKey = `${subflowId ?? ""}:${viewKey}${size !== null ? `:${size.width}x${size.height}` : ""}`;
  if (size !== null && size.width > 0 && fittedFor !== fitKey) {
    const fitted = fitViewport();
    if (fitted !== null) {
      setViewport(fitted);
      setFittedFor(fitKey);
    }
  }
  const view = viewport ?? { x: 0, y: 0, zoom: 1 };

  const zoomBy = (factor: number, around?: TeamFlowPosition) => {
    setViewport((current) => {
      const base = current ?? view;
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, base.zoom * factor));
      const pivot = around ?? { x: (size?.width ?? 0) / 2, y: (size?.height ?? 0) / 2 };
      return {
        zoom,
        x: pivot.x - ((pivot.x - base.x) / base.zoom) * zoom,
        y: pivot.y - ((pivot.y - base.y) / base.zoom) * zoom,
      };
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a wheel listener must be non-passive to keep the page from scrolling while the canvas zooms or pans
  useEffect(() => {
    const element = containerRef.current;
    if (element === null || compact) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        const factor = Math.exp(-event.deltaY * 0.0025);
        const pivot = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        setViewport((current) => {
          if (current === null) return current;
          const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current.zoom * factor));
          return {
            zoom,
            x: pivot.x - ((pivot.x - current.x) / current.zoom) * zoom,
            y: pivot.y - ((pivot.y - current.y) / current.zoom) * zoom,
          };
        });
        return;
      }
      setViewport((current) =>
        current === null
          ? current
          : { ...current, x: current.x - event.deltaX, y: current.y - event.deltaY },
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [compact]);

  const toPlane = (clientX: number, clientY: number): TeamFlowPosition => {
    const rect = containerRef.current?.getBoundingClientRect();
    return {
      x: (clientX - (rect?.left ?? 0) - view.x) / view.zoom,
      y: (clientY - (rect?.top ?? 0) - view.y) / view.zoom,
    };
  };

  const nodeAt = (point: TeamFlowPosition): string | null => {
    for (const node of nodes) {
      const at = center(node, positions);
      const { width, height } = nodeSize(node);
      if (Math.abs(point.x - at.x) <= width / 2 && Math.abs(point.y - at.y) <= height / 2)
        return node.id;
    }
    return null;
  };

  const steps = latestSteps(graph, progress, subflowId);
  const agents = new Map(graph.agents.map((agent) => [agent.id, agent]));
  const describe = describeAgent ?? ((agent: TeamFlowAgent) => agent.modelSelection.model);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges = scope?.edges ?? [];
  const seenEdgeKeys = new Map<string, number>();
  // A draft can hold the same connection twice until it is fixed, so repeats get a suffix.
  const edgeIds = edges.map((edge) => {
    const key = edgeKey(edge);
    const seen = seenEdgeKeys.get(key) ?? 0;
    seenEdgeKeys.set(key, seen + 1);
    return seen === 0 ? key : `${key}#${seen}`;
  });
  const usesByEdge = new Map(
    (progress?.edges ?? []).map((use) => [`${use.kind}:${use.from}>${use.to}`, use.used]),
  );

  const statusIcon = (status: TeamFlowStepProgress["status"]) => {
    switch (status) {
      case "running":
        return <CircleDotIcon aria-hidden className="size-4 text-info" />;
      case "completed":
        return <CircleCheckIcon aria-hidden className="size-4 text-success" />;
      case "waiting-approval":
        return <HandIcon aria-hidden className="size-4 text-warning" />;
      case "failed":
      case "cancelled":
        return <CircleXIcon aria-hidden className="size-4 text-destructive" />;
      case "exhausted":
        return <CircleAlertIcon aria-hidden className="size-4 text-warning" />;
      case "skipped":
      case "pending":
        return <CircleDashedIcon aria-hidden className="size-4 text-muted-foreground" />;
    }
  };
  const statusText = useTeamFlowStepStatusText();
  const matchText = useTeamFlowMatchText();

  const markText = (mark: NodeMark) =>
    mark === "added"
      ? gt({ context: "a step in a proposed change to a team" })`added`
      : mark === "removed"
        ? gt({ context: "a step in a proposed change to a team" })`removed`
        : gt({ context: "a step in a proposed change to a team" })`changed`;

  const nodeSubtitle = (node: TeamFlowNode) => {
    const agent = node.agentId === undefined ? undefined : agents.get(node.agentId);
    if (agent !== undefined)
      return isTextOnlyTeamFlowAgent(agent)
        ? `${agent.name} · ${describe(agent)} · ${gt({ context: "how a team agent works" })`Text only`}`
        : `${agent.name} · ${describe(agent)}`;
    switch (node.kind) {
      case "start":
        return "";
      case "approval":
        return gt`You decide`;
      case "subflow":
        return (
          graph.subflows?.find((subflow) => subflow.id === node.subflowId)?.name ?? gt`Subflow`
        );
      case "output":
        return gt`Result`;
      case "script":
        if (node.script?.approval === "run") return gt`${{ file: node.script.path }} · asks once`;
        return node.script?.path ?? gt`No file chosen`;
      case "router":
        return gt`Chosen by conditions`;
      default:
        return gt`No agent`;
    }
  };

  const editable = onMoveNode !== undefined;

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={label}
      className={cn(
        "relative isolate min-h-0 select-none overflow-hidden bg-muted/30 [background-image:radial-gradient(var(--color-border)_1px,transparent_1px)] [background-size:18px_18px]",
        compact ? "touch-auto" : "touch-none",
        compact ? "cursor-default" : pan !== null ? "cursor-grabbing" : "cursor-grab",
        className,
      )}
      style={{ backgroundPosition: `${view.x}px ${view.y}px` }}
      onPointerDown={(event) => {
        if (compact || event.button !== 0 || event.target !== event.currentTarget) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setPan({
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          origin: view,
        });
      }}
      onPointerMove={(event) => {
        if (pan !== null && event.pointerId === pan.pointerId) {
          setViewport({
            ...pan.origin,
            x: pan.origin.x + event.clientX - pan.startX,
            y: pan.origin.y + event.clientY - pan.startY,
          });
        }
      }}
      onPointerUp={(event) => {
        if (compact && event.button === 0 && event.target === event.currentTarget) {
          onSelectNode?.(null);
          return;
        }
        if (pan === null || event.pointerId !== pan.pointerId) return;
        const moved = Math.hypot(event.clientX - pan.startX, event.clientY - pan.startY) > 4;
        setPan(null);
        if (!moved) onSelectNode?.(null);
      }}
      onPointerCancel={() => setPan(null)}
    >
      <div
        className="pointer-events-none absolute top-0 left-0 origin-top-left"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
      >
        <svg
          aria-hidden
          className="pointer-events-none absolute overflow-visible"
          width={1}
          height={1}
        >
          <defs>
            {(["muted", "warning", "side", "success", "destructive", "info"] as const).map(
              (tone) => (
                <marker
                  key={tone}
                  id={`team-flow-arrow-${tone}`}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M0 0 L8 4 L0 8 Z"
                    className={
                      tone === "muted"
                        ? "fill-muted-foreground/70"
                        : tone === "warning"
                          ? "fill-warning"
                          : tone === "side"
                            ? "fill-guest"
                            : tone === "success"
                              ? "fill-success"
                              : tone === "info"
                                ? "fill-info"
                                : "fill-destructive"
                    }
                  />
                </marker>
              ),
            )}
          </defs>
          {edges.map((edge, index) => {
            const from = nodeById.get(edge.from);
            const to = nodeById.get(edge.to);
            if (from === undefined || to === undefined) return null;
            const shape = edgeShape(edge, from, to, livePositions, index, nodes);
            const mark = marks?.edges.get(edgeKey(edge));
            const used = usesByEdge.get(edgeKey(edge)) ?? 0;
            const ran =
              progress != null &&
              edge.kind === "next" &&
              steps.get(edge.from)?.status === "completed" &&
              (steps.get(edge.to)?.status ?? "pending") !== "pending" &&
              steps.get(edge.to)?.status !== "skipped";
            const tone =
              mark === "changed" && marks?.side === "before"
                ? "stroke-warning"
                : mark !== undefined
                  ? MARK_EDGE_TONE[mark]
                  : ran
                    ? "stroke-info"
                    : progress != null && edge.kind !== "next" && used === 0
                      ? "stroke-muted-foreground/35"
                      : EDGE_TONE[edge.kind];
            const marker =
              mark === "removed"
                ? "destructive"
                : mark === "changed" && marks?.side === "before"
                  ? "warning"
                  : mark !== undefined
                    ? "success"
                    : ran
                      ? "info"
                      : edge.kind === "return"
                        ? "warning"
                        : edge.kind === "next"
                          ? "muted"
                          : "side";
            return (
              <path
                key={edgeIds[index]}
                d={shape.path}
                fill="none"
                strokeWidth={selectedEdgeIndex === index ? 2.75 : 1.6}
                strokeDasharray={edge.kind === "next" ? undefined : "5 4"}
                markerEnd={`url(#team-flow-arrow-${marker})`}
                className={tone}
              />
            );
          })}
          {wire === null ? null : (
            <path
              d={(() => {
                const from = nodeById.get(wire.from);
                if (from === undefined) return "";
                const a = center(from, positions);
                const start = { x: a.x, y: a.y + nodeSize(from).height / 2 };
                const mid = (start.y + wire.at.y) / 2;
                return `M${start.x} ${start.y} C${start.x} ${mid},${wire.at.x} ${mid},${wire.at.x} ${wire.at.y}`;
              })()}
              fill="none"
              strokeWidth={1.8}
              strokeDasharray="4 3"
              markerEnd="url(#team-flow-arrow-info)"
              className="stroke-info"
            />
          )}
        </svg>

        {edges.map((edge, index) => {
          const from = nodeById.get(edge.from);
          const to = nodeById.get(edge.to);
          if (from === undefined || to === undefined) return null;
          const shape = edgeShape(edge, from, to, livePositions, index, nodes);
          const used = usesByEdge.get(edgeKey(edge));
          const condition = [
            edge.when,
            edge.match === undefined ? undefined : matchText(edge.match, nodes),
          ]
            .filter((part) => part !== undefined)
            .join(" · ");
          const text =
            edge.kind === "return"
              ? `${condition === "" ? "" : `${condition} `}×${used === undefined ? "" : `${used}/`}${edge.limit ?? 1}`
              : edge.kind === "consult" || edge.kind === "delegate"
                ? `×${used === undefined ? "" : `${used}/`}${edge.limit ?? 1}`
                : condition;
          const name = gt`Connection from ${{ from: from.name }} to ${{ to: to.name }}`;
          const Icon =
            edge.kind === "return"
              ? Repeat2Icon
              : edge.kind === "consult" || edge.kind === "delegate"
                ? MessagesSquareIcon
                : null;
          return (
            <button
              key={`label-${edgeIds[index]}`}
              type="button"
              aria-label={text === "" ? name : `${name}: ${text}`}
              aria-pressed={selectedEdgeIndex === index}
              disabled={onSelectEdge === undefined}
              className={cn(
                "pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-md border text-2xs leading-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default",
                text === "" && Icon === null
                  ? "size-3 rounded-full border-border bg-background p-0 opacity-0 hover:opacity-100 focus-visible:opacity-100"
                  : "bg-background px-1.5 py-1 shadow-xs",
                edge.kind === "return" && "border-warning/40 text-warning",
                (edge.kind === "consult" || edge.kind === "delegate") &&
                  "border-guest/40 text-guest",
                edge.kind === "next" && text !== "" && "border-border text-muted-foreground",
                selectedEdgeIndex === index && "opacity-100 ring-2 ring-ring",
              )}
              style={{ left: shape.labelAt.x, top: shape.labelAt.y }}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => onSelectEdge?.(index)}
            >
              {Icon === null ? null : <Icon aria-hidden className="size-3" />}
              {text === "" ? null : <span className="max-w-52 truncate">{text}</span>}
            </button>
          );
        })}

        {nodes.map((node) => {
          const at = center(node, livePositions);
          const { width, height } = nodeSize(node);
          const Icon = teamFlowNodeIcon(node);
          const step = steps.get(node.id);
          const mark = marks?.nodes.get(node.id);
          const selected = selectedNodeId === node.id;
          const subtitle = nodeSubtitle(node);
          const status = step === undefined ? undefined : statusText(step.status);
          const accessibleName = [
            node.name,
            subtitle,
            mark === undefined || node.kind === "start" ? "" : markText(mark),
            status,
            step !== undefined && step.attempt > 1 ? gt`attempt ${{ attempt: step.attempt }}` : "",
          ]
            .filter((part) => part !== "")
            .join(", ");
          return (
            <div
              key={node.id}
              className="pointer-events-auto absolute"
              style={{ left: at.x - width / 2, top: at.y - height / 2, width, height }}
            >
              <button
                type="button"
                data-team-flow-node={node.id}
                aria-label={accessibleName}
                aria-pressed={selected}
                className={cn(
                  "group/node flex size-full items-center gap-2.5 border bg-card text-start text-card-foreground shadow-xs outline-none transition-[border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
                  node.kind === "start"
                    ? "justify-center rounded-full px-3 text-xs text-muted-foreground"
                    : "rounded-xl px-3",
                  editable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
                  node.kind !== "start" &&
                    edges.some(
                      (edge) =>
                        edge.to === node.id && edge.kind !== "next" && edge.kind !== "return",
                    ) &&
                    "border-dashed border-guest/55",
                  selected
                    ? "border-info ring-3 ring-info/20"
                    : "border-border hover:border-info/60",
                  step?.status === "running" && "border-info bg-info/5",
                  step?.status === "completed" && "border-success/70",
                  step?.status === "waiting-approval" && "border-warning bg-warning/5",
                  (step?.status === "failed" || step?.status === "cancelled") &&
                    "border-destructive/70",
                  step?.status === "exhausted" && "border-warning bg-warning/5",
                  (step?.status === "pending" || step?.status === "skipped") && "opacity-55",
                  mark === "removed" &&
                    "opacity-70 outline-2 -outline-offset-2 outline-destructive outline-dashed",
                  mark === "added" && "outline-2 -outline-offset-2 outline-success outline-dashed",
                  mark === "changed" && "outline-2 -outline-offset-2 outline-dashed",
                  mark === "changed" &&
                    (marks?.side === "before" ? "outline-warning" : "outline-success"),
                  spotNodeId === node.id && "ring-4 ring-info/40",
                )}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  if (event.button !== 0 || !editable) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setDrag({
                    nodeId: node.id,
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    origin: center(node, positions),
                    moved: false,
                    position: center(node, positions),
                  });
                }}
                onPointerMove={(event) => {
                  if (drag === null || drag.pointerId !== event.pointerId) return;
                  const dx = (event.clientX - drag.startX) / view.zoom;
                  const dy = (event.clientY - drag.startY) / view.zoom;
                  if (!drag.moved && Math.hypot(dx, dy) * view.zoom < 5) return;
                  setDrag({
                    ...drag,
                    moved: true,
                    position: { x: drag.origin.x + dx, y: drag.origin.y + dy },
                  });
                }}
                onPointerUp={(event) => {
                  if (drag === null || drag.pointerId !== event.pointerId) return;
                  setDrag(null);
                  if (drag.moved) {
                    suppressClick.current = true;
                    onMoveNode?.(drag.nodeId, drag.position);
                  }
                }}
                onPointerCancel={() => setDrag(null)}
                onClick={() => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onSelectNode?.(selected && onOpenNode === undefined ? null : node.id);
                }}
                onDoubleClick={() => onOpenNode?.(node.id)}
                onKeyDown={(event) => {
                  if (!editable || !event.altKey) return;
                  const step = event.shiftKey ? 64 : 16;
                  const delta =
                    event.key === "ArrowLeft"
                      ? { x: -step, y: 0 }
                      : event.key === "ArrowRight"
                        ? { x: step, y: 0 }
                        : event.key === "ArrowUp"
                          ? { x: 0, y: -step }
                          : event.key === "ArrowDown"
                            ? { x: 0, y: step }
                            : null;
                  if (delta === null) return;
                  event.preventDefault();
                  const at = center(node, positions);
                  onMoveNode?.(node.id, { x: at.x + delta.x, y: at.y + delta.y });
                }}
              >
                {node.kind === "start" ? (
                  <>
                    <Icon aria-hidden className="size-3.5 shrink-0" />
                    <span className="truncate">{node.name}</span>
                  </>
                ) : (
                  <>
                    <span
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted",
                        toneOf(node),
                      )}
                    >
                      <Icon aria-hidden className="size-4" />
                    </span>
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="truncate text-sm font-medium leading-tight">
                        {node.name}
                      </span>
                      {subtitle === "" ? null : (
                        <span className="truncate text-xs leading-tight text-muted-foreground">
                          {subtitle}
                        </span>
                      )}
                    </span>
                  </>
                )}
              </button>
              {step === undefined || node.kind === "start" ? null : (
                <span className="pointer-events-none absolute -top-2 -right-2 flex items-center gap-0.5 rounded-full border bg-background px-1 py-0.5 text-3xs leading-none shadow-xs">
                  {statusIcon(step.status)}
                  {step.attempt > 1 ? <span>×{step.attempt}</span> : null}
                  {step.branch === undefined ? null : (
                    <span className="max-w-24 truncate">{step.branch}</span>
                  )}
                </span>
              )}
              {mark === undefined || node.kind === "start" ? null : (
                <span
                  className={cn(
                    "pointer-events-none absolute -top-2 -left-2 flex size-5 items-center justify-center rounded-full border bg-background shadow-xs",
                    mark === "removed"
                      ? "text-destructive"
                      : marks?.side === "before"
                        ? "text-warning"
                        : "text-success",
                  )}
                >
                  {mark === "removed" ? (
                    <MinusIcon aria-hidden className="size-3" />
                  ) : mark === "added" ? (
                    <PlusIcon aria-hidden className="size-3" />
                  ) : (
                    <PencilIcon aria-hidden className="size-3" />
                  )}
                </span>
              )}
              {onConnect === undefined || node.kind === "output" ? null : (
                <button
                  type="button"
                  aria-label={gt`Add or connect a step after ${{ step: node.name }}`}
                  className={cn(
                    "absolute -bottom-2.5 left-1/2 flex size-5 -translate-x-1/2 items-center justify-center rounded-full border border-info/60 bg-background text-info opacity-0 shadow-xs outline-none transition-opacity group-hover/node:opacity-100 hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
                    (selected || wire?.from === node.id) && "opacity-100",
                  )}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    if (event.button !== 0) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setWire({
                      from: node.id,
                      pointerId: event.pointerId,
                      at: toPlane(event.clientX, event.clientY),
                      over: null,
                    });
                  }}
                  onPointerMove={(event) => {
                    if (wire === null || wire.pointerId !== event.pointerId) return;
                    const at = toPlane(event.clientX, event.clientY);
                    setWire({ ...wire, at, over: nodeAt(at) });
                  }}
                  onPointerUp={(event) => {
                    if (wire === null || wire.pointerId !== event.pointerId) return;
                    const target = nodeAt(toPlane(event.clientX, event.clientY));
                    const started = center(node, positions);
                    const travelled = Math.hypot(wire.at.x - started.x, wire.at.y - started.y);
                    setWire(null);
                    if (target !== null && target !== node.id) onConnect(node.id, target);
                    else if (travelled < nodeSize(node).height) onAddAfter?.(node.id);
                  }}
                  onPointerCancel={() => setWire(null)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onAddAfter?.(node.id);
                    }
                  }}
                >
                  <PlusIcon aria-hidden className="size-3" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {topStart === undefined ? null : (
        <div className="absolute top-2.5 left-2.5 z-10 flex items-center gap-1.5">{topStart}</div>
      )}
      {topEnd === undefined ? null : (
        <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1.5">{topEnd}</div>
      )}
      {compact ? null : (
        <div className="absolute bottom-2.5 left-2.5 z-10 flex items-center gap-0.5 rounded-lg border bg-background p-0.5 shadow-xs">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom out`}
            onClick={() => zoomBy(1 / 1.2)}
          >
            <MinusIcon aria-hidden />
          </Button>
          <span
            className="min-w-10 text-center text-xs tabular-nums text-muted-foreground"
            aria-live="polite"
          >
            {Math.round(view.zoom * 100)}%
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Zoom in`}
            onClick={() => zoomBy(1.2)}
          >
            <PlusIcon aria-hidden />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Fit the graph`}
            onClick={() => {
              const fitted = fitViewport();
              if (fitted !== null) setViewport(fitted);
            }}
          >
            <ScanIcon aria-hidden />
          </Button>
        </div>
      )}
      {bottomEnd === undefined ? null : (
        <div className="absolute right-2.5 bottom-2.5 z-10 flex items-center gap-1.5">
          {bottomEnd}
        </div>
      )}
    </div>
  );
}

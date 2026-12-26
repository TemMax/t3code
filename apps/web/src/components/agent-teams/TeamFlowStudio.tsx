import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  exportTeamFlowFile,
  type TeamFlow,
  type TeamFlowError,
  type TeamFlowIssue,
  type TeamFlowNodeKind,
  type TeamFlowProgress,
  TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
  teamFlowReadableAt,
  teamFlowUsesExecution,
  validateTeamFlow,
} from "@t3tools/contracts/teamFlow";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BotIcon,
  CheckCheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CopyIcon,
  FileDownIcon,
  FlaskConicalIcon,
  HandIcon,
  HistoryIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  NetworkIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlusIcon,
  Redo2Icon,
  PictureInPicture2Icon,
  PictureInPictureIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  SplitIcon,
  SquareTerminalIcon,
  Trash2Icon,
  Undo2Icon,
  UploadIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { type CSSProperties, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { closeTeamEditorPopout } from "../../threadPopoutStore";
import { POPOUT_WINDOW_BUTTONS_INSET_CLASS } from "../../workspaceTitlebar";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { TeamFlowCanvas } from "./TeamFlowCanvas";
import { TeamFlowAgentChat } from "./TeamFlowAgentChat";
import { TeamFlowComparison } from "./TeamFlowComparison";
import {
  createUnpublishedDraft,
  discardTeamFlowDraft,
  editTeamFlowDraft,
  isDetachedTeamFlowDraft,
  isTeamFlowDraftDirty,
  markTeamFlowPublished,
  openTeamFlowStudio,
  registerTeamFlowStudioClose,
  redoTeamFlowDraft,
  replaceTeamFlowDraft,
  undoTeamFlowDraft,
  useTeamFlowDraft,
} from "./teamFlowDrafts";
import {
  addAgent,
  addStep,
  addSubflow,
  arrangeScope,
  changeEdge,
  changeTarget,
  connect,
  diffTeamFlows,
  edgeKey,
  edgeMarks,
  issueTarget,
  layoutScope,
  moveNode,
  nodeMarks,
  placementProblem,
  removalProblem,
  removeStep,
  scopeOf,
  teamFlowChangeKey,
  type StepPlacement,
  type TeamFlowChange,
} from "./teamFlowEditor.logic";
import { TeamFlowInspector, type TeamFlowSelection } from "./TeamFlowInspector";
import { TeamFlowSimulationPanel, useTeamFlowSimulation } from "./TeamFlowSimulationPanel";
import { popOutTeamEditor } from "./teamEditorWindowActions";
import { useEditProblemText } from "./useIssueExplanation";
import { useTeamFlowStudioClose } from "./useTeamFlowStudioClose";
import { useTeamFlowFormat, useTeamFlowModels } from "./useTeamFlowModels";

type PaneMode = "chat" | "settings" | "history" | "simulation";

const PANE_MIN = 288;
const PANE_MAX = 560;
// Kept for the page's lifetime, so the studio reopens with the width the person chose.
let rememberedPaneWidth = 360;

export interface TeamFlowStudioProps {
  readonly environmentId: EnvironmentId;
  /** The draft to edit, from `ensurePublishedDraft` or `createUnpublishedDraft`. */
  readonly draftKey: string;
  readonly onClose: () => void;
  /** A run drawn on the graph instead of editing it. */
  readonly progress?: TeamFlowProgress | null;
  /** Starts the chat's composer with a request, as from a run's review. */
  readonly seedRequest?: string;
  /** Opens a file into a new draft; the settings page supplies its import dialog. */
  readonly onImport?: () => void;
  /**
   * Offers the editor's own window: "available" where it can move to one, "inside" where it is
   * drawn in it. Left out where the app has no such windows, and for a run's graph.
   */
  readonly ownWindow?: "available" | "inside";
}

/** Lets the native window's close button close the editor the way the editor's own one does. */
function ClosesWithWindow({
  closeEditor,
  canPublish,
}: {
  closeEditor: (options: { readonly canPublish: boolean }) => void;
  canPublish: boolean;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the window's close button is outside React
  useEffect(
    () => registerTeamFlowStudioClose(() => closeEditor({ canPublish })),
    [closeEditor, canPublish],
  );
  return null;
}

function downloadFile(name: string, contents: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const fileName = (name: string) =>
  `${
    name
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase()
      .slice(0, 48) || "team"
  }.t3team.json`;

/** The editor for one team graph: canvas, chat and settings over a draft only Publish saves. */
export function TeamFlowStudio({
  environmentId,
  draftKey,
  onClose,
  progress,
  seedRequest,
  onImport,
  ownWindow,
}: TeamFlowStudioProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const session = useTeamFlowDraft(draftKey);
  const closeEditor = useTeamFlowStudioClose(draftKey, onClose);
  const models = useTeamFlowModels(environmentId);
  const supportedFormat = useTeamFlowFormat(environmentId);
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const migrationSupported = capabilities?.teamFlowMigration === true;
  // An older environment has no thread to run the chat as.
  const agentChat = capabilities?.teamFlowEditorChat === true;
  const problemText = useEditProblemText();
  const publishCommand = useAtomCommand(serverEnvironment.publishTeamFlow, {
    reportFailure: false,
  });
  const archiveCommand = useAtomCommand(serverEnvironment.archiveTeamFlow, {
    reportFailure: false,
  });
  const restoreCommand = useAtomCommand(serverEnvironment.restoreTeamFlow, {
    reportFailure: false,
  });
  const canPublish = useAtomValue(serverEnvironment.publishTeamFlow.permissionAtom(environmentId));
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const catalog =
    Option.getOrUndefined(
      AsyncResult.value(
        useAtomValue(serverEnvironment.teamFlowsLive({ environmentId, input: {} })),
      ),
    ) ?? [];
  const [selection, setSelection] = useState<TeamFlowSelection>(() => {
    const nodeId = session?.review?.selectedNodeId;
    return nodeId === undefined ? null : { type: "node", id: nodeId };
  });
  const [subflowId, setSubflowId] = useState<string | null>(null);
  const [pane, setPane] = useState<PaneMode>(
    session?.base === null && !session.proposal && !session.agentChat ? "settings" : "chat",
  );
  const [paneOpen, setPaneOpen] = useState(true);
  const [paneWidth, setPaneWidth] = useState(rememberedPaneWidth);
  const [compareSide, setCompareSide] = useState<"before" | "after">("after");
  const [changeKey, setChangeKey] = useState<string | null>(null);
  const [spot, setSpot] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [conflict, setConflict] = useState<number | null>(null);
  const [publishIssues, setPublishIssues] = useState<ReadonlyArray<TeamFlowIssue> | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [confirmReplace, setConfirmReplace] = useState<TeamFlow | null>(null);
  const [dropping, setDropping] = useState<"discard" | "revert" | null>(null);
  const [simulated, setSimulated] = useState<TeamFlow | null>(null);
  const simulation = useTeamFlowSimulation(simulated);
  const resize = useRef<{
    readonly x: number;
    readonly width: number;
    readonly pointerId: number;
  } | null>(null);
  const history = useEnvironmentQuery(
    session?.flowId == null
      ? null
      : serverEnvironment.teamFlowHistory({ environmentId, input: { id: session.flowId } }),
  );
  const previewQuery = useEnvironmentQuery(
    preview === null || session?.flowId == null
      ? null
      : serverEnvironment.teamFlowVersion({
          environmentId,
          input: { id: session.flowId, version: preview },
        }),
  );
  const previewVersion = previewQuery.data;

  if (session === undefined)
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        <T>This draft is gone. Open the team again from the list.</T>
      </div>
    );

  const summary =
    session.flowId === null ? undefined : catalog.find((flow) => flow.id === session.flowId);
  const archived = summary?.archivedAt != null;
  const managedReason =
    policy && isManagedSettingPath(policy, "agentTeams")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : undefined;
  const readOnlyReason =
    managedReason ??
    (!canPublish || !canWriteSettings
      ? gt`This connection can't change teams on this environment.`
      : session.migration && !migrationSupported
        ? gt`Update T3 Code on this environment to publish this team as a graph.`
        : archived
          ? gt`This team is archived. Restore it to edit.`
          : undefined);
  const proposal = session.proposal;
  const seed = seedRequest ?? session.review?.request;
  const comparing = proposal !== null;
  const changes = comparing ? diffFor(session.draft, proposal.graph) : [];
  const changeIndex = Math.max(
    0,
    changes.findIndex((change) => teamFlowChangeKey(change) === changeKey),
  );
  const simulating = simulated !== null;
  const previewing = preview !== null && previewVersion !== null && previewVersion !== undefined;
  const shownGraph = previewing
    ? previewVersion.graph
    : simulating
      ? simulated
      : comparing && compareSide === "after"
        ? proposal.graph
        : session.draft;
  // Only the draft itself is edited: never a proposal, a past version or a simulation.
  const editable =
    readOnlyReason === undefined && !comparing && !simulating && !previewing && progress == null;
  const edit = editable
    ? (change: (graph: TeamFlow) => TeamFlow) => editTeamFlowDraft(draftKey, change)
    : undefined;
  const dirty = isTeamFlowDraftDirty(session);
  const issues = validateTeamFlow(session.draft);
  const scope = scopeOf(shownGraph, subflowId) ?? shownGraph;
  const currentSubflow =
    subflowId === null ? undefined : shownGraph.subflows?.find((s) => s.id === subflowId);
  const selectedNode =
    selection?.type === "node"
      ? (scope.nodes.find((node) => node.id === selection.id) ?? null)
      : null;
  const newer =
    summary !== undefined && session.base !== null && summary.version > session.base.version;
  const marks = (() => {
    if (!comparing || simulating || previewing) return null;
    const diffNodes = nodeMarks(changes, subflowId, shownGraph);
    const keep = (mark: string) =>
      compareSide === "after" ? mark !== "removed" : mark === "removed" || mark === "changed";
    return {
      nodes: new Map([...diffNodes].filter(([, mark]) => keep(mark))),
      edges: edgeMarks(changes, subflowId, compareSide),
      side: compareSide,
    };
  })();

  const openSettingsFor = (next: TeamFlowSelection) => {
    setSelection(next);
    setPane("settings");
    setPaneOpen(true);
  };

  const selectNode = (nodeId: string | null) =>
    setSelection(nodeId === null ? null : { type: "node", id: nodeId });

  const showSide = (side: "before" | "after", after?: TeamFlow) => {
    const graph = side === "after" ? (after ?? proposal?.graph ?? session.draft) : session.draft;
    setCompareSide(side);
    const next = scopeOf(graph, subflowId);
    if (!next) setSubflowId(null);
    if (selection?.type === "edge") {
      const current = scope.edges[selection.index];
      const change = changes.find(
        (entry) =>
          entry.type === "edge" &&
          entry.subflowId === subflowId &&
          changeEdge(entry, compareSide) === current,
      );
      const target = change?.type === "edge" ? changeEdge(change, side) : current;
      const index = target
        ? next?.edges.findIndex((edge) => edgeKey(edge) === edgeKey(target))
        : undefined;
      setSelection(index === undefined || index < 0 ? null : { type: "edge", index });
      return;
    }
    if (
      !next ||
      (selection?.type === "node" && !next.nodes.some((node) => node.id === selection.id)) ||
      (selection?.type === "agent" && !graph.agents.some((agent) => agent.id === selection.id))
    )
      setSelection(null);
  };

  const locate = (
    target: { readonly subflowId: string | null; readonly nodeId: string } | undefined,
  ) => {
    if (target === undefined) return;
    setSubflowId(target.subflowId);
    selectNode(target.nodeId);
    setSpot(target.nodeId);
    window.setTimeout(
      () => setSpot((current) => (current === target.nodeId ? null : current)),
      1400,
    );
  };

  const showProposal = (graph: TeamFlow | undefined) => {
    setChangeKey(null);
    setPreview(null);
    showSide(graph ? "after" : "before", graph);
  };

  const locateChange = (change: TeamFlowChange) => {
    if (!proposal) return;
    setChangeKey(teamFlowChangeKey(change));
    const side =
      change.type !== "team" && change.change === "removed"
        ? "before"
        : change.type !== "team" && change.change === "added"
          ? "after"
          : compareSide;
    if (side !== compareSide) showSide(side);
    const graph = side === "before" ? session.draft : proposal.graph;
    if (change.type === "subflow") {
      setSelection(null);
      setSubflowId(change.subflowId);
    } else {
      locate(changeTarget(change, graph));
      if (change.type === "edge") {
        const index = scopeOf(graph, change.subflowId)?.edges.findIndex(
          (edge) => edge === changeEdge(change, side),
        );
        if (index !== undefined && index >= 0) setSelection({ type: "edge", index });
      } else if (change.type === "agent") setSelection({ type: "agent", id: change.agentId });
      else if (change.type === "team" && change.field !== "entry") setSelection(null);
    }
  };

  type AddKind = TeamFlowNodeKind | "side" | "parallel";
  const anchorFor = (anchorId?: string) => {
    const node =
      anchorId === undefined
        ? selectedNode
        : (scope.nodes.find((candidate) => candidate.id === anchorId) ?? null);
    return node !== null && node.kind !== "output" ? node : null;
  };
  const placementFor = (kind: AddKind, anchorId: string): StepPlacement =>
    kind === "side"
      ? { type: "side", nodeId: anchorId, edge: "consult" }
      : kind === "parallel"
        ? { type: "parallel", nodeId: anchorId }
        : { type: "after", nodeId: anchorId };
  const menuAnchor = anchorFor();
  /** Why adding this kind after the selected step would break the graph, if it would. */
  const addProblem = (kind: AddKind) =>
    menuAnchor === null
      ? null
      : placementProblem(
          scope,
          kind === "side" || kind === "parallel" ? "agent" : kind,
          placementFor(kind, menuAnchor.id),
        );

  const add = (kind: AddKind, anchorId?: string) => {
    if (edit === undefined) return;
    const anchor = anchorFor(anchorId);
    if (anchor !== null) {
      const problem = placementProblem(
        scope,
        kind === "side" || kind === "parallel" ? "agent" : kind,
        placementFor(kind, anchor.id),
      );
      if (problem !== null) {
        toastManager.add({ type: "info", title: problemText(problem) });
        return;
      }
    }
    let created: string | null = null;
    edit((graph) => {
      let next = graph;
      let agentId = anchor?.agentId ?? next.agents[0]?.id;
      const needsAgent =
        kind === "agent" || kind === "router" || kind === "side" || kind === "parallel";
      if (needsAgent && (kind === "side" || agentId === undefined)) {
        const model =
          (anchor?.agentId === undefined
            ? undefined
            : next.agents.find((agent) => agent.id === anchor.agentId)?.modelSelection) ??
          models.defaultModel();
        if (model !== null && model !== undefined) {
          const added = addAgent(next, {
            name: kind === "side" ? gt`Advisor` : gt`Agent`,
            modelSelection: model,
          });
          next = added.graph;
          agentId = added.agentId;
        }
      }
      let subflowRef: string | undefined;
      if (kind === "subflow") {
        const made = addSubflow(next, {
          subflow: gt`Subflow`,
          start: gt`Start`,
          output: gt`Result`,
        });
        next = made.graph;
        subflowRef = made.subflowId;
      }
      const placement: StepPlacement =
        anchor === null
          ? { type: "free", position: freePosition(scopeOf(next, subflowId)) }
          : placementFor(kind, anchor.id);
      const stepKind: TeamFlowNodeKind = kind === "side" || kind === "parallel" ? "agent" : kind;
      const name =
        kind === "router"
          ? gt`Choose a path`
          : kind === "approval"
            ? gt`Your approval`
            : kind === "output"
              ? gt`Result`
              : kind === "subflow"
                ? gt`Run subflow`
                : kind === "script"
                  ? gt`Run script`
                  : kind === "side"
                    ? gt`Second opinion`
                    : gt`New step`;
      const result = addStep(
        next,
        subflowId,
        {
          kind: stepKind,
          name,
          ...(stepKind === "agent" || stepKind === "router"
            ? agentId === undefined
              ? {}
              : { agentId }
            : {}),
          ...(subflowRef === undefined ? {} : { subflowId: subflowRef }),
          ...(kind === "approval" ? { tone: "amber" as const, icon: "hand" } : {}),
          ...(kind === "side" ? { tone: "purple" as const, icon: "messages-square" } : {}),
          ...(kind === "router" ? { icon: "split" } : {}),
          ...(kind === "output" ? { tone: "green" as const, icon: "check-check" } : {}),
          ...(kind === "subflow" ? { icon: "workflow" } : {}),
        },
        placement,
      );
      created = result.nodeId;
      // A refused step leaves the graph as it was, without the agent or subflow made for it.
      return result.nodeId === null ? graph : result.graph;
    });
    if (created !== null) openSettingsFor({ type: "node", id: created });
  };

  const publish = async (expectedVersion: number | undefined) => {
    setConflict(null);
    const found = validateTeamFlow(session.draft);
    if (found.length > 0) {
      setPublishIssues(found);
      openSettingsFor(null);
      return;
    }
    // An older server would drop these on save, turning a text-only agent into a full one.
    if (
      supportedFormat < TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION &&
      teamFlowUsesExecution(session.draft)
    ) {
      toastManager.add({
        type: "error",
        title: gt`This environment can't keep text-only agents, scripts or source steps`,
        description: gt`Update T3 Code on it, or remove them from the draft first.`,
      });
      return;
    }
    if (!teamFlowReadableAt(session.draft, supportedFormat)) {
      toastManager.add({
        type: "error",
        title: gt`This environment can't keep some of this team's settings`,
        description: gt`Update T3 Code on it before you publish this team.`,
      });
      return;
    }
    const textUnsupported = models.textUnsupportedAgents(session.draft);
    if (textUnsupported.length > 0) {
      toastManager.add({
        type: "error",
        title: gt`Text only needs a Claude or Codex model`,
        description: gt`Change the model of: ${{ agents: textUnsupported.map((agent) => agent.name).join(", ") }}`,
      });
      openSettingsFor({ type: "agent", id: textUnsupported[0]!.id });
      return;
    }
    const unavailable = models.unavailableAgents(session.draft);
    if (unavailable.length > 0) {
      toastManager.add({
        type: "error",
        title: gt`Choose models this environment can run`,
        description: gt`Unavailable for: ${{ agents: unavailable.map((agent) => agent.name).join(", ") }}`,
      });
      openSettingsFor({ type: "agent", id: unavailable[0]!.id });
      return;
    }
    setPublishing(true);
    const result = await publishCommand({
      environmentId,
      input: {
        graph: session.draft,
        ...(session.migration && { migrateFrom: session.migration }),
        ...(session.flowId === null
          ? {}
          : { id: session.flowId, expectedVersion: expectedVersion ?? 1 }),
      },
    });
    setPublishing(false);
    if (result._tag === "Failure") {
      const error = Option.getOrNull(Cause.findErrorOption(result.cause)) as TeamFlowError | null;
      if (
        error?._tag === "TeamFlowError" &&
        error.reason === "conflict" &&
        error.currentVersion !== undefined
      ) {
        setConflict(error.currentVersion);
        return;
      }
      if (
        error?._tag === "TeamFlowError" &&
        error.reason === "invalid" &&
        error.issues !== undefined
      ) {
        setPublishIssues(error.issues);
        openSettingsFor(null);
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Couldn't publish ${{ team: session.draft.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    const publishedKey = markTeamFlowPublished(draftKey, result.value.version);
    setPublishIssues(null);
    if (publishedKey !== draftKey) openTeamFlowStudio(publishedKey);
    toastManager.add({
      type: "success",
      title: gt`Published ${{ team: result.value.version.graph.name }} v${{ version: result.value.version.version }}`,
      description: gt`New threads use it. Threads pinned to an older version keep theirs until updated.`,
    });
  };

  const setArchived = async (archive: boolean) => {
    if (session.flowId === null) return;
    const result = await (archive ? archiveCommand : restoreCommand)({
      environmentId,
      input: { id: session.flowId },
    });
    if (result._tag === "Failure")
      toastManager.add({
        type: "error",
        title: archive ? gt`Couldn't archive the team` : gt`Couldn't restore the team`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
  };

  const duplicate = (graph: TeamFlow) => {
    const key = createUnpublishedDraft(environmentId, {
      ...graph,
      name: gt`${{ team: graph.name.slice(0, 70) }} (copy)`,
    });
    openTeamFlowStudio(key);
  };

  const close = () => closeEditor({ canPublish: readOnlyReason === undefined });

  const forget = () => {
    if (dropping === "revert" && session.base !== null) {
      replaceTeamFlowDraft(draftKey, session.base.graph);
      setPreview(null);
      setDropping(null);
      return;
    }
    if (dropping === "discard") {
      setDropping(null);
      onClose();
      discardTeamFlowDraft(draftKey);
    }
  };

  const takeAsDraft = (graph: TeamFlow) => {
    if (dirty) setConfirmReplace(graph);
    else {
      replaceTeamFlowDraft(draftKey, graph);
      setPreview(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const typing =
      target.closest(
        "input, textarea, select, [contenteditable='true'], [role='listbox'], [role='menu']",
      ) !== null;
    if (typing) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "z" && editable) {
      event.preventDefault();
      if (event.shiftKey) redoTeamFlowDraft(draftKey);
      else undoTeamFlowDraft(draftKey);
      return;
    }
    if (mod && event.key.toLowerCase() === "y" && editable) {
      event.preventDefault();
      redoTeamFlowDraft(draftKey);
      return;
    }
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      edit !== undefined &&
      selectedNode !== null &&
      selectedNode.kind !== "start"
    ) {
      event.preventDefault();
      const problem = removalProblem(scope, selectedNode.id);
      if (problem !== null) {
        toastManager.add({ type: "info", title: problemText(problem) });
        return;
      }
      edit((graph) => removeStep(graph, subflowId, selectedNode.id));
      setSelection(null);
      return;
    }
    if (event.key === "Escape" && (selection !== null || subflowId !== null)) {
      event.stopPropagation();
      if (selection !== null) setSelection(null);
      else setSubflowId(null);
    }
  };

  const versionLabel =
    session.base === null
      ? gt({ context: "a team that isn't published yet" })`New`
      : `v${session.base.version}`;
  const simulationLabel = session.base !== null && !dirty ? `v${session.base.version}` : gt`Draft`;

  const paneTabs = (
    <ToggleGroup
      aria-label={gt`Side panel`}
      className="w-full"
      size="default"
      value={[pane === "simulation" ? "chat" : pane]}
      onValueChange={(values) => {
        const next = values[0];
        if (next === "chat" && preview !== null) {
          setPreview(null);
          setSelection(null);
          setSubflowId(null);
        }
        if (next === "chat" || next === "settings" || next === "history") setPane(next);
      }}
    >
      <ToggleGroupItem value="chat" className="min-w-0 flex-auto">
        <MessageSquareTextIcon aria-hidden className="hidden @min-[19rem]/pane-tabs:block" />
        <span className="truncate">
          <T context="the team editor's chat tab">Chat</T>
        </span>
      </ToggleGroupItem>
      <ToggleGroupItem value="settings" className="min-w-0 flex-auto">
        <SlidersHorizontalIcon aria-hidden className="hidden @min-[19rem]/pane-tabs:block" />
        <span className="truncate">
          <T context="the team editor's settings tab">Settings</T>
        </span>
      </ToggleGroupItem>
      {session.flowId === null ? null : (
        <ToggleGroupItem value="history" className="min-w-0 flex-auto">
          <HistoryIcon aria-hidden className="hidden @min-[19rem]/pane-tabs:block" />
          <span className="truncate">
            <T context="the team editor's versions tab">Versions</T>
          </span>
        </ToggleGroupItem>
      )}
    </ToggleGroup>
  );

  return (
    <div
      className="@container flex h-full min-h-0 flex-col bg-background"
      onKeyDown={onKeyDown}
      role="region"
      aria-label={gt`Team editor: ${{ team: session.draft.name }}`}
    >
      {ownWindow === "inside" ? (
        <ClosesWithWindow closeEditor={closeEditor} canPublish={readOnlyReason === undefined} />
      ) : null}
      <header
        className={cn(
          "flex min-h-12 shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1.5",
          // In its own window the header is the title bar: it moves the window, and on macOS
          // starts after the native window buttons.
          ownWindow === "inside" && [
            "drag-region wco:pr-(--workspace-native-controls-inset)",
            POPOUT_WINDOW_BUTTONS_INSET_CLASS,
          ],
        )}
      >
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Close the editor`}
          onClick={close}
        >
          <XIcon aria-hidden />
        </Button>
        {ownWindow === undefined ? null : (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={
                  ownWindow === "inside"
                    ? gt`Move back to the main window`
                    : gt`Open in its own window`
                }
                onClick={() => {
                  if (ownWindow === "available") {
                    popOutTeamEditor(m);
                    return;
                  }
                  closeTeamEditorPopout();
                  // From this window the router shows the page in the main window and raises it.
                  void navigate({
                    to: "/settings/agent-teams",
                    search: { machine: environmentId },
                  });
                }}
              >
                {ownWindow === "inside" ? (
                  <PictureInPicture2Icon aria-hidden />
                ) : (
                  <PictureInPictureIcon aria-hidden />
                )}
              </Button>
            }
            label={
              ownWindow === "inside" ? gt`Move back to the main window` : gt`Open in its own window`
            }
            side="bottom"
          />
        )}
        <button
          type="button"
          className="min-w-0 max-w-64 truncate rounded-md px-1.5 py-1 text-sm font-semibold hover:bg-accent @max-2xl:max-w-[45%]"
          onClick={() => {
            setSubflowId(null);
            openSettingsFor(null);
          }}
        >
          {shownGraph.name}
        </button>
        {session.migration ? null : <Badge variant="outline">{versionLabel}</Badge>}
        {dirty && (session.base !== null || session.migration) ? (
          <Badge variant="info">
            <T context="unpublished changes to a team">Draft</T>
          </Badge>
        ) : null}
        {archived ? (
          <Badge variant="warning">
            <T context="a team that takes no new threads">Archived</T>
          </Badge>
        ) : null}
        {issues.length > 0 && editable ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-warning"
            onClick={() => openSettingsFor(null)}
          >
            <CircleAlertIcon aria-hidden />
            {gt`${{ count: issues.length }} to fix`}
          </Button>
        ) : null}
        <span className="flex-1" />
        <div className="flex items-center gap-0.5">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Undo`}
            disabled={!editable || session.past.length === 0}
            onClick={() => undoTeamFlowDraft(draftKey)}
          >
            <Undo2Icon aria-hidden />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Redo`}
            disabled={!editable || session.future.length === 0}
            onClick={() => redoTeamFlowDraft(draftKey)}
          >
            <Redo2Icon aria-hidden />
          </Button>
        </div>
        <span className="basis-full @2xl:hidden" aria-hidden />
        <Menu>
          <MenuTrigger
            render={<Button type="button" size="sm" variant="outline" disabled={!editable} />}
          >
            <PlusIcon aria-hidden />
            <span className="@max-sm:sr-only">
              <T context="verb, adds a step to a team graph">Add step</T>
            </span>
          </MenuTrigger>
          <MenuPopup align="end">
            {(
              [
                {
                  kind: "agent",
                  icon: BotIcon,
                  label:
                    menuAnchor === null
                      ? gt`Agent step`
                      : gt`Agent step after ${{ step: menuAnchor.name }}`,
                },
                ...(menuAnchor === null
                  ? []
                  : [
                      {
                        kind: "parallel" as const,
                        icon: NetworkIcon,
                        label: gt`Parallel to ${{ step: menuAnchor.name }}`,
                      },
                      ...(menuAnchor.agentId === undefined
                        ? []
                        : [
                            {
                              kind: "side" as const,
                              icon: MessagesSquareIcon,
                              label: gt`Side agent ${{ step: menuAnchor.name }} can consult`,
                            },
                          ]),
                    ]),
                { kind: "router", icon: SplitIcon, label: gt`Router: choose one branch` },
                { kind: "approval", icon: HandIcon, label: gt`Approval: wait for you` },
                { kind: "subflow", icon: WorkflowIcon, label: gt`Subflow: a nested part` },
                ...(supportedFormat >= TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION
                  ? [
                      {
                        kind: "script" as const,
                        icon: SquareTerminalIcon,
                        label: gt`Script: run a project file`,
                      },
                    ]
                  : []),
                { kind: "output", icon: CheckCheckIcon, label: gt`Output: the team's answer` },
              ] satisfies ReadonlyArray<{
                kind: AddKind;
                icon: typeof BotIcon;
                label: string;
              }>
            ).flatMap(({ kind, icon: Icon, label }) => {
              const problem = addProblem(kind);
              return [
                kind === "router" ? <MenuSeparator key="kinds" /> : null,
                <MenuItem key={kind} disabled={problem !== null} onClick={() => add(kind)}>
                  <Icon aria-hidden />
                  <span className="grid min-w-0 max-w-64">
                    <span>{label}</span>
                    {problem === null ? null : (
                      <span className="text-xs text-muted-foreground">{problemText(problem)}</span>
                    )}
                  </span>
                </MenuItem>,
              ];
            })}
          </MenuPopup>
        </Menu>
        <Menu>
          <MenuTrigger
            render={
              <Button type="button" size="icon-sm" variant="ghost" aria-label={gt`More actions`} />
            }
          >
            <ChevronRightIcon aria-hidden className="rotate-90" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              disabled={!editable}
              onClick={() => edit?.((graph) => arrangeScope(graph, subflowId))}
            >
              <NetworkIcon aria-hidden />
              <T>Arrange steps</T>
            </MenuItem>
            <MenuItem onClick={() => duplicate(session.draft)}>
              <CopyIcon aria-hidden />
              <T>Duplicate as a new team</T>
            </MenuItem>
            <MenuItem
              onClick={() =>
                downloadFile(
                  fileName(session.draft.name),
                  JSON.stringify(exportTeamFlowFile(session.draft), null, 2),
                )
              }
            >
              <FileDownIcon aria-hidden />
              <T>Export to a file</T>
            </MenuItem>
            {onImport === undefined ? null : (
              <MenuItem onClick={onImport}>
                <UploadIcon aria-hidden />
                <T>Import a file as a new team</T>
              </MenuItem>
            )}
            {session.base !== null && dirty && editable ? (
              <MenuItem onClick={() => setDropping("revert")}>
                <RotateCcwIcon aria-hidden />
                {gt`Revert to v${{ version: session.base.version }}`}
              </MenuItem>
            ) : null}
            {session.flowId === null || isDetachedTeamFlowDraft(session) ? (
              <MenuItem variant="destructive" onClick={() => setDropping("discard")}>
                <Trash2Icon aria-hidden />
                <T>Discard this draft</T>
              </MenuItem>
            ) : null}
            {session.flowId === null || managedReason !== undefined || !canPublish ? null : (
              <>
                <MenuSeparator />
                {archived ? (
                  <MenuItem onClick={() => void setArchived(false)}>
                    <ArchiveRestoreIcon aria-hidden />
                    <T>Restore the team</T>
                  </MenuItem>
                ) : (
                  <MenuItem onClick={() => void setArchived(true)}>
                    <ArchiveIcon aria-hidden />
                    <T>Archive the team</T>
                  </MenuItem>
                )}
              </>
            )}
          </MenuPopup>
        </Menu>
        <span className="flex-1 @2xl:hidden" aria-hidden />
        <Button
          type="button"
          size="sm"
          variant={simulating ? "secondary" : "outline"}
          aria-pressed={simulating}
          disabled={comparing || previewing}
          onClick={() => {
            if (simulating) {
              setSimulated(null);
              simulation.reset();
              setPane("chat");
              return;
            }
            setSimulated(session.draft);
            setSubflowId(null);
            setPane("simulation");
            setPaneOpen(true);
          }}
        >
          <FlaskConicalIcon aria-hidden />
          <span className="@max-md:sr-only">
            <T context="verb, walks through a team graph locally">Simulate</T>
          </span>
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={paneOpen ? gt`Hide the side panel` : gt`Show the side panel`}
          aria-expanded={paneOpen}
          onClick={() => setPaneOpen((open) => !open)}
        >
          {paneOpen ? <PanelRightCloseIcon aria-hidden /> : <PanelRightOpenIcon aria-hidden />}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={
            (!dirty && session.base !== null) ||
            readOnlyReason !== undefined ||
            publishing ||
            comparing
          }
          onClick={() => void publish(session.base?.version)}
        >
          {publishing ? <Spinner size="sm" /> : null}
          {session.base === null ? (
            <T>Publish</T>
          ) : (
            gt`Publish v${{ version: (newer ? summary.version : session.base.version) + 1 }}`
          )}
        </Button>
      </header>

      {readOnlyReason !== undefined ? (
        <p
          className="flex items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
          role="note"
        >
          <CircleAlertIcon aria-hidden className="size-3.5" />
          <span className="flex-1">{readOnlyReason}</span>
          {archived && managedReason === undefined && canPublish ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void setArchived(false)}
            >
              <ArchiveRestoreIcon aria-hidden />
              <T>Restore</T>
            </Button>
          ) : null}
        </p>
      ) : session.migration && !comparing ? (
        <p
          className="shrink-0 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground"
          role="note"
        >
          <T>Publish to use this graph in new chats. Existing chats keep their team.</T>
        </p>
      ) : newer ? (
        <p
          className="flex items-center gap-2 border-b bg-info/8 px-3 py-1.5 text-xs text-info-foreground"
          role="note"
        >
          <CircleAlertIcon aria-hidden className="size-3.5" />
          {gt`v${{ version: summary.version }} was published elsewhere. Publishing asks before replacing it.`}
        </p>
      ) : null}
      {session.review === undefined || session.base === null ? null : (
        <p
          className="flex items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
          role="note"
        >
          <HistoryIcon aria-hidden className="size-3.5" />
          {gt`Reviewing a finished run of v${{ version: session.base.version }}. The editor sees its steps and how they ended, not the messages. Only Apply changes this draft.`}
        </p>
      )}

      {comparing && !simulating && !previewing && (
        <TeamFlowComparison
          key={proposal.id}
          environmentId={environmentId}
          before={session.draft}
          after={proposal.graph}
          changes={changes}
          index={changeIndex}
          side={compareSide}
          onSide={showSide}
          onLocate={locateChange}
        />
      )}
      <div className="flex min-h-0 flex-1 flex-col @3xl:flex-row">
        <TeamFlowCanvas
          className={cn(
            "min-h-0 min-w-0 flex-1",
            paneOpen &&
              (pane === "chat"
                ? "max-h-[clamp(7rem,100%_-_24rem,42%)] @3xl:max-h-none"
                : "max-h-[47%] @3xl:max-h-none"),
          )}
          graph={shownGraph}
          subflowId={subflowId}
          viewKey={
            previewing ? `v${preview}` : comparing ? `proposal-${proposal.id}-${compareSide}` : ""
          }
          label={gt`Team graph`}
          selectedNodeId={selectedNode?.id ?? null}
          selectedEdgeIndex={selection?.type === "edge" ? selection.index : null}
          onSelectNode={selectNode}
          onSelectEdge={(index) => openSettingsFor({ type: "edge", index })}
          onOpenNode={(nodeId) => {
            const node = scope.nodes.find((candidate) => candidate.id === nodeId);
            if (node?.kind === "subflow" && node.subflowId !== undefined) {
              setSubflowId(node.subflowId);
              setSelection(null);
              return;
            }
            openSettingsFor({ type: "node", id: nodeId });
          }}
          {...(edit === undefined
            ? {}
            : {
                onMoveNode: (nodeId: string, position: { x: number; y: number }) =>
                  edit((graph) => moveNode(graph, subflowId, nodeId, position)),
                onConnect: (from: string, to: string) =>
                  edit((graph) => connect(graph, subflowId, from, to, "next")),
                onAddAfter: (nodeId: string) => add("agent", nodeId),
              })}
          progress={simulating ? simulation.progress : (progress ?? null)}
          marks={marks}
          spotNodeId={spot}
          describeAgent={(agent) => models.describe(agent.modelSelection).name}
          topStart={
            <>
              {currentSubflow === undefined ? null : (
                <nav
                  aria-label={gt`Where you are`}
                  className="flex items-center gap-1 rounded-lg border bg-background px-1 py-0.5 text-xs shadow-xs"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setSubflowId(null)}
                  >
                    {shownGraph.name}
                  </Button>
                  <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />
                  <span className="px-1 font-medium">{currentSubflow.name}</span>
                </nav>
              )}
              {previewing ? (
                <Badge variant="info">{gt`Viewing v${{ version: preview }}`}</Badge>
              ) : simulating ? (
                <Badge variant="warning">
                  <FlaskConicalIcon aria-hidden />
                  <T>Simulation</T>
                </Badge>
              ) : null}
            </>
          }
          {...(marks
            ? {
                topEnd: (
                  <Badge variant={compareSide === "after" ? "success" : "warning"}>
                    {compareSide === "after" ? <T>Proposed graph</T> : <T>Current draft</T>}
                  </Badge>
                ),
              }
            : shownGraph.budget !== undefined && subflowId === null
              ? {
                  topEnd: (
                    <Badge variant="outline">
                      {gt`Pauses after ${{ tokens: shownGraph.budget.tokens.toLocaleString() }} tokens`}
                    </Badge>
                  ),
                }
              : {})}
        />

        {paneOpen ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={gt`Side panel width`}
            aria-valuemin={PANE_MIN}
            aria-valuemax={PANE_MAX}
            aria-valuenow={paneWidth}
            tabIndex={0}
            className="hidden w-1.5 shrink-0 cursor-col-resize border-s bg-border/30 outline-none hover:bg-info/30 focus-visible:bg-info/40 @3xl:block"
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              resize.current = { x: event.clientX, width: paneWidth, pointerId: event.pointerId };
            }}
            onPointerMove={(event) => {
              const start = resize.current;
              if (start === null || start.pointerId !== event.pointerId) return;
              const width = Math.round(
                Math.min(PANE_MAX, Math.max(PANE_MIN, start.width + start.x - event.clientX)),
              );
              rememberedPaneWidth = width;
              setPaneWidth(width);
            }}
            onPointerUp={() => {
              resize.current = null;
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const width = Math.min(
                PANE_MAX,
                Math.max(PANE_MIN, paneWidth + (event.key === "ArrowLeft" ? 24 : -24)),
              );
              rememberedPaneWidth = width;
              setPaneWidth(width);
            }}
          />
        ) : null}
        {/* Collapsed, the panel stays mounted so the chat keeps its text and request. */}
        <aside
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col border-t @3xl:w-(--pane) @3xl:flex-none @3xl:border-t-0",
            !paneOpen && "hidden",
          )}
          style={{ "--pane": `${paneWidth}px` } as CSSProperties}
          aria-label={gt`Side panel`}
        >
          {pane === "simulation" && simulated !== null ? (
            <TeamFlowSimulationPanel
              graph={simulated}
              label={gt`${{ team: simulated.name }} · ${{ version: simulationLabel }}`}
              simulation={simulation}
              onExit={() => {
                setSimulated(null);
                simulation.reset();
                setPane("chat");
              }}
            />
          ) : (
            <div className="@container/pane-tabs shrink-0 border-b px-3 py-2">{paneTabs}</div>
          )}
          {/* Another tab only hides the chat, so its typed text and scroll place stay. */}
          <div className={cn("flex min-h-0 flex-1 flex-col", pane !== "chat" && "hidden")}>
            {agentChat ? (
              <TeamFlowAgentChat
                environmentId={environmentId}
                session={session}
                subflowId={subflowId}
                selection={selection}
                {...(readOnlyReason === undefined ? {} : { readOnlyReason })}
                compareSide={compareSide}
                changes={changes}
                currentChange={changes[changeIndex]}
                onProposal={showProposal}
                onLocateChange={locateChange}
                {...(seed === undefined ? {} : { seedRequest: seed })}
              />
            ) : (
              <p className="p-3 text-sm text-muted-foreground">
                <T>
                  The editor assistant isn't connected here. Edit the graph on the canvas or in
                  Settings.
                </T>
              </p>
            )}
          </div>
          {pane === "settings" ? (
            <TeamFlowInspector
              environmentId={environmentId}
              flowId={session.flowId}
              migratingTeamId={session.migration?.id}
              graph={shownGraph}
              subflowId={subflowId}
              selection={selection}
              issues={publishIssues ?? issues}
              {...(edit === undefined ? {} : { onEdit: edit })}
              onSelect={setSelection}
              onOpenSubflow={(next) => {
                setSubflowId(next);
                setSelection(null);
              }}
              onFocusIssue={(issue) => locate(issueTarget(issue))}
            />
          ) : pane === "history" ? (
            <section
              className="grid min-h-0 flex-1 content-start gap-2 overflow-y-auto p-3"
              aria-label={gt`Versions`}
            >
              <p className="text-xs text-muted-foreground">
                <T>
                  Each publish keeps the versions before it. A thread keeps the version it was
                  started on until you update it.
                </T>
              </p>
              {history.data === null && history.error !== null ? (
                <div className="grid justify-items-start gap-1.5" role="alert">
                  <p className="text-xs text-destructive">
                    {gt`Couldn't load the versions: ${{ error: history.error }}`}
                  </p>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => history.refresh()}
                  >
                    <T context="verb, loads again">Try again</T>
                  </Button>
                </div>
              ) : history.data === null ? (
                <Spinner size="sm" tone="muted" />
              ) : (
                <ol className="grid gap-1.5">
                  {history.data.versions.map((version) => (
                    <li
                      key={version.version}
                      className={cn(
                        "grid gap-1.5 rounded-lg border p-2.5",
                        preview === version.version && "border-info",
                      )}
                    >
                      <div className="flex items-center gap-1.5">
                        <Badge variant="outline">v{version.version}</Badge>
                        <span className="min-w-0 flex-1 truncate text-sm">{version.name}</span>
                        {version.version === history.data!.summary.version ? (
                          <span className="text-xs text-muted-foreground">
                            <T context="the newest version of a team">Latest</T>
                          </span>
                        ) : null}
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {new Date(version.publishedAt).toLocaleString()}
                      </span>
                      {preview === version.version && previewQuery.error !== null ? (
                        <p className="text-xs text-destructive" role="alert">
                          {gt`Couldn't load v${{ version: version.version }}: ${{ error: previewQuery.error }}`}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap gap-1.5">
                        {preview === version.version ? (
                          <>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={previewVersion == null || readOnlyReason !== undefined}
                              onClick={() =>
                                previewVersion != null && takeAsDraft(previewVersion.graph)
                              }
                            >
                              <T>Use as the draft</T>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={previewVersion == null}
                              onClick={() =>
                                previewVersion != null && duplicate(previewVersion.graph)
                              }
                            >
                              <CopyIcon aria-hidden />
                              <T>New team from it</T>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => setPreview(null)}
                            >
                              <T>Back to the draft</T>
                            </Button>
                          </>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={comparing || simulating}
                            onClick={() => {
                              setSubflowId(null);
                              setSelection(null);
                              setPreview(version.version);
                            }}
                          >
                            <T context="verb, shows an old version">View</T>
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          ) : null}
        </aside>
      </div>

      <AlertDialog
        open={conflict !== null}
        onOpenChange={(open) => (open ? undefined : setConflict(null))}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`v${{ version: conflict ?? 0 }} was published while you edited`}</AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Your draft is kept. Publish it as the next version anyway, or look at the newer
                version first.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="outline"
              onClick={() => {
                const version = conflict;
                setConflict(null);
                setPane("history");
                setPaneOpen(true);
                if (version !== null) setPreview(version);
              }}
            >
              {gt`View v${{ version: conflict ?? 0 }}`}
            </Button>
            <Button onClick={() => void publish(conflict ?? undefined)}>
              {gt`Publish as v${{ version: (conflict ?? 0) + 1 }}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <AlertDialog
        open={confirmReplace !== null}
        onOpenChange={(open) => (open ? undefined : setConfirmReplace(null))}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Replace your unpublished changes?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The draft becomes this version. Undo brings your changes back.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              onClick={() => {
                if (confirmReplace !== null) replaceTeamFlowDraft(draftKey, confirmReplace);
                setConfirmReplace(null);
                setPreview(null);
              }}
            >
              <T>Replace the draft</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <AlertDialog
        open={dropping !== null}
        onOpenChange={(open) => (open ? undefined : setDropping(null))}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {dropping === "revert" && session.base !== null ? (
                gt`Revert to v${{ version: session.base.version }}?`
              ) : (
                <T>Discard this draft?</T>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dropping === "revert" ? (
                <T>
                  Your unpublished changes are replaced by the last published version. Undo brings
                  them back while the editor is open.
                </T>
              ) : (
                <T>
                  This permanently removes this draft and its chat. Published versions are kept.
                </T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant={dropping === "discard" ? "destructive" : "default"} onClick={forget}>
              {dropping === "revert" ? (
                <T>Revert the draft</T>
              ) : (
                <T context="verb, deletes an unpublished draft">Discard</T>
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

const diffCache = new WeakMap<TeamFlow, WeakMap<TeamFlow, ReadonlyArray<TeamFlowChange>>>();

/** The proposal's changes, computed once per pair of graphs. */
function diffFor(before: TeamFlow, after: TeamFlow) {
  let inner = diffCache.get(before);
  if (inner === undefined) {
    inner = new WeakMap();
    diffCache.set(before, inner);
  }
  let found = inner.get(after);
  if (found === undefined) {
    found = diffTeamFlows(before, after);
    inner.set(after, found);
  }
  return found;
}

/** Below everything, where a step added with nothing selected doesn't cover another. */
function freePosition(scope: ReturnType<typeof scopeOf>) {
  const positions = scope === undefined ? [] : [...layoutScope(scope).values()];
  const lowest = Math.max(0, ...positions.map((position) => position.y));
  return { x: 0, y: lowest + 132 };
}

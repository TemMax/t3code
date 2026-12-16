import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type TeamFlow,
  type TeamFlowNode,
  type TeamFlowProposalTurn,
  type TeamFlowRunEvidence,
  isTextOnlyTeamFlowAgent,
  teamFlowExecutionEscalations,
  validateTeamFlow,
} from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import {
  ArrowUpIcon,
  CheckIcon,
  CircleAlertIcon,
  GitCompareArrowsIcon,
  MessageSquareTextIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  ScanIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { TeamModelField } from "../settings/AgentTeamDialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { teamFlowNodeIcon } from "./TeamFlowCanvas";
import { issueStepName } from "./TeamFlowInspector";
import {
  addTeamFlowChat,
  editTeamFlowDraft,
  getTeamFlowDraft,
  nextTeamFlowRequestId,
  setTeamFlowEditorModel,
  setTeamFlowProposal,
  type TeamFlowChatEntry,
  type TeamFlowDraftSession,
} from "./teamFlowDrafts";
import {
  diffTeamFlows,
  teamFlowChangeKey,
  isTeamFlowGraph,
  sameTeamFlow,
  sameTeamFlowContent,
  type TeamFlowChange,
} from "./teamFlowEditor.logic";
import { useIssueExplanation } from "./useIssueExplanation";
import { TEAM_FLOW_EDITOR_DRIVERS, useTeamFlowModels } from "./useTeamFlowModels";

/** What the editor assistant gets: the draft as it stands and a proposal being refined. */
export interface TeamFlowProposeRequest {
  readonly request: string;
  /** The draft, with every change the person applied. */
  readonly graph: TeamFlow;
  /** The proposal on screen that the person hasn't applied, when the request refines it. */
  readonly proposal?: TeamFlow;
  /** Earlier messages of this chat, oldest first. */
  readonly history: ReadonlyArray<TeamFlowProposalTurn>;
  /** The finished run the draft was opened to review. */
  readonly evidence?: TeamFlowRunEvidence;
  readonly projectId?: ProjectId;
  readonly selectedNodeId?: string;
  /** The subflow open on the canvas, when the request is about one. */
  readonly subflowId?: string;
  /** The model the person chose for the assistant. */
  readonly modelSelection: ModelSelection;
  readonly signal: AbortSignal;
}

export interface TeamFlowProposeReply {
  readonly explanation: string;
  /** Absent when the assistant only answers. Nothing changes until the person applies it. */
  readonly graph?: TeamFlow;
}

export type TeamFlowProposeHandler = (
  request: TeamFlowProposeRequest,
) => Promise<TeamFlowProposeReply>;

export interface TeamFlowChatProps {
  readonly environmentId: EnvironmentId;
  readonly session: TeamFlowDraftSession;
  readonly subflowId: string | null;
  readonly selectedNode: TeamFlowNode | null;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onPropose?: TeamFlowProposeHandler;
  /** Why the draft can't change here; the chat then only reads. */
  readonly readOnlyReason?: string;
  readonly compareSide: "before" | "after";
  readonly onCompareSideChange: (side: "before" | "after") => void;
  readonly onLocateChange: (change: TeamFlowChange) => void;
  /** A request to start the composer with, as from a run's review. */
  readonly seedRequest?: string;
}

function useDescribeChange(environmentId: EnvironmentId) {
  const gt = useGT();
  const models = useTeamFlowModels(environmentId);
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
      case "execution":
        return gt({ context: "changed field of a team agent" })`how it works`;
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
            change.fields.includes("execution"),
        };
      }
      case "edge": {
        const graph = change.change === "removed" ? before : after;
        const route = `${stepName(change.subflowId, change.edge.from, graph)} → ${stepName(change.subflowId, change.edge.to, graph)}`;
        return {
          title: route,
          detail:
            change.change === "added"
              ? gt`New connection`
              : change.change === "removed"
                ? gt`Connection removed`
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

/**
 * The editor chat. Requests go to `onPropose`, which the caller wires to the real assistant;
 * a reply's graph is only shown on the canvas until the person applies it.
 */
export function TeamFlowChat({
  environmentId,
  session,
  subflowId,
  selectedNode,
  onSelectNode,
  onPropose,
  readOnlyReason,
  compareSide,
  onCompareSideChange,
  onLocateChange,
  seedRequest,
}: TeamFlowChatProps) {
  const gt = useGT();
  const models = useTeamFlowModels(environmentId);
  const describeChange = useDescribeChange(environmentId);
  const [text, setText] = useState(seedRequest ?? "");
  const [initialModel] = useState(() => models.editorModel());
  const model = session.editorModel ?? initialModel;
  const [pending, setPending] = useState<{
    readonly id: number;
    readonly controller: AbortController;
  } | null>(null);
  const latestRequest = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  const explainIssue = useIssueExplanation();
  const proposal = session.proposal;
  const changes = proposal === null ? [] : diffTeamFlows(session.draft, proposal.graph);
  const issues = proposal === null ? [] : validateTeamFlow(proposal.graph);
  // The server refuses these too; an older one may not, so Apply checks again.
  const widens =
    proposal !== null && teamFlowExecutionEscalations(session.draft, proposal.graph).length > 0;
  const stale = proposal !== null && !sameTeamFlow(session.draft, proposal.against);
  const available = onPropose !== undefined && readOnlyReason === undefined;

  // The studio keeps the chat mounted while its panel shows another tab or is hidden, so this
  // runs only when the studio itself closes: its request is abandoned instead of landing later.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight request on disposal
  useEffect(() => () => inFlight.current?.abort(), []);

  const send = async () => {
    const request = text.trim();
    if (request === "" || onPropose === undefined || model === null || pending !== null) return;
    const id = nextTeamFlowRequestId();
    latestRequest.current = id;
    const controller = new AbortController();
    const against = session.draft;
    const history = session.chat.flatMap((entry): TeamFlowProposalTurn[] =>
      entry.role === "person"
        ? [{ role: "user", text: entry.text }]
        : entry.role === "assistant"
          ? [{ role: "assistant", text: entry.text }]
          : [],
    );
    setText("");
    inFlight.current = controller;
    setPending({ id, controller });
    addTeamFlowChat(session.key, {
      role: "person",
      text: request,
      ...(selectedNode === null ? {} : { stepName: selectedNode.name }),
    });
    const finish = () => {
      if (inFlight.current === controller) inFlight.current = null;
      setPending((current) => (current?.id === id ? null : current));
    };
    try {
      const reply = await onPropose({
        request,
        graph: against,
        ...(proposal === null ? {} : { proposal: proposal.graph }),
        history,
        ...(session.review === undefined
          ? {}
          : {
              evidence: session.review.evidence,
              ...(session.review.projectId === undefined
                ? {}
                : { projectId: session.review.projectId }),
            }),
        ...(selectedNode === null ? {} : { selectedNodeId: selectedNode.id }),
        ...(subflowId === null ? {} : { subflowId }),
        modelSelection: model,
        signal: controller.signal,
      });
      finish();
      if (latestRequest.current !== id || controller.signal.aborted) return;
      const explanation = typeof reply.explanation === "string" ? reply.explanation.trim() : "";
      if (explanation !== "")
        addTeamFlowChat(session.key, { role: "assistant", text: explanation.slice(0, 4000) });
      const current = getTeamFlowDraft(session.key);
      if (current === undefined) return;
      if (!sameTeamFlow(current.draft, against)) {
        addTeamFlowChat(session.key, { role: "note", note: "stale" });
        return;
      }
      if (reply.graph === undefined) return;
      if (!isTeamFlowGraph(reply.graph)) {
        addTeamFlowChat(session.key, { role: "note", note: "invalid" });
        return;
      }
      if (sameTeamFlowContent(reply.graph, current.draft)) {
        setTeamFlowProposal(session.key, null);
        return;
      }
      setTeamFlowProposal(session.key, { id, explanation, graph: reply.graph, against });
      onCompareSideChange("after");
    } catch (error) {
      finish();
      if (latestRequest.current !== id) return;
      addTeamFlowChat(
        session.key,
        controller.signal.aborted
          ? { role: "note", note: "cancelled" }
          : {
              role: "note",
              note: "failed",
              ...(error instanceof Error && error.message !== ""
                ? { detail: error.message.slice(0, 300) }
                : {}),
            },
      );
    }
  };

  const apply = () => {
    const current = getTeamFlowDraft(session.key);
    if (current?.proposal == null) return;
    const { proposal: shown } = current;
    if (
      !sameTeamFlow(current.draft, shown.against) ||
      validateTeamFlow(shown.graph).length > 0 ||
      teamFlowExecutionEscalations(current.draft, shown.graph).length > 0
    )
      return;
    const count = diffTeamFlows(current.draft, shown.graph).length;
    if (count === 0) return;
    editTeamFlowDraft(session.key, () => shown.graph);
    setTeamFlowProposal(session.key, null);
    addTeamFlowChat(session.key, { role: "note", note: "applied", detail: String(count) });
  };
  const reject = () => {
    setTeamFlowProposal(session.key, null);
    addTeamFlowChat(session.key, { role: "note", note: "rejected" });
  };

  const noteText = (entry: Extract<TeamFlowChatEntry, { role: "note" }>) => {
    switch (entry.note) {
      case "applied":
        return gt`Applied to the draft. Undo brings the previous draft back.`;
      case "rejected":
        return gt`Proposal rejected. The draft is unchanged.`;
      case "stale":
        return gt`The draft changed while the editor worked, so its proposal was dropped. Ask again.`;
      case "invalid":
        return gt`The editor sent a graph T3 Code can't read, so nothing was proposed.`;
      case "cancelled":
        return gt`Stopped. Nothing changed.`;
      case "failed":
        return entry.detail === undefined
          ? gt`The editor couldn't answer. Nothing changed.`
          : gt`The editor couldn't answer: ${{ detail: entry.detail }}`;
    }
  };

  const chips = (
    subflowId === null
      ? session.draft.nodes
      : (session.draft.subflows?.find((s) => s.id === subflowId)?.nodes ?? [])
  )
    .filter((node) => node.kind !== "start")
    .slice(0, 8);

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={gt`Editor chat`}>
      <div
        className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-3"
        aria-live="polite"
      >
        <span key={`${session.chat.length}:${proposal?.id ?? ""}`} ref={scrollLogToEnd} hidden />
        {session.chat.length === 0 ? (
          <div className="grid gap-2 text-sm text-muted-foreground">
            <p className="flex items-start gap-2">
              <MessageSquareTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
              {available ? (
                <T>
                  Describe a change, such as another review or a different model for one step. You
                  see it on the graph before anything changes.
                </T>
              ) : readOnlyReason !== undefined ? (
                <span>{readOnlyReason}</span>
              ) : (
                <T>
                  The editor assistant isn't connected here. Edit the graph on the canvas or in
                  Settings.
                </T>
              )}
            </p>
            {available && selectedNode === null && chips.length > 0 ? (
              <div className="grid gap-1.5">
                <span className="text-xs">
                  <T>Pick a step to ask about it:</T>
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {chips.map((node) => {
                    const Icon = teamFlowNodeIcon(node);
                    return (
                      <Button
                        key={node.id}
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onSelectNode(node.id)}
                      >
                        <Icon aria-hidden />
                        {node.name}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {session.chat.map((entry) =>
          entry.role === "person" ? (
            <div
              key={entry.id}
              className="ms-auto grid max-w-[92%] gap-1 rounded-2xl rounded-br-sm bg-muted px-3 py-2 text-sm wrap-anywhere"
            >
              {entry.stepName === undefined ? null : (
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <ScanIcon aria-hidden className="size-3" />
                  {entry.stepName}
                </span>
              )}
              <span className="whitespace-pre-wrap">{entry.text}</span>
            </div>
          ) : entry.role === "assistant" ? (
            <div key={entry.id} className="grid gap-1 text-sm">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Editor</T>
              </span>
              <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
            </div>
          ) : (
            <p
              key={entry.id}
              className={cn(
                "flex items-start gap-1.5 text-xs",
                entry.note === "applied" ? "text-success-foreground" : "text-muted-foreground",
              )}
            >
              {entry.note === "applied" ? (
                <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              ) : (
                <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              )}
              {noteText(entry)}
            </p>
          ),
        )}
        {pending === null ? null : (
          <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
            <Spinner size="sm" tone="muted" />
            <T>The editor is working on it…</T>
          </p>
        )}
        {proposal === null ? null : (
          <section
            className="grid gap-2 rounded-xl border border-success/40 bg-success/5 p-2.5"
            aria-label={gt`Proposal`}
          >
            <div className="flex items-center gap-1.5">
              <GitCompareArrowsIcon aria-hidden className="size-4 text-success" />
              <span className="flex-1 text-sm font-medium">
                <T>Proposal</T>
              </span>
              <span className="text-xs text-muted-foreground">
                {gt`${plural(
                  { count: changes.length },
                  {
                    one: part`${{ count: changes.length }} change`,
                    other: part`${{ count: changes.length }} changes`,
                  },
                )}`}
              </span>
            </div>
            <ToggleGroup
              aria-label={gt`Compare`}
              value={[compareSide]}
              onValueChange={(values) => {
                const side = values[0];
                if (side === "before" || side === "after") onCompareSideChange(side);
              }}
            >
              <ToggleGroupItem value="before" size="xs">
                <T context="the graph before a proposal">Before</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="after" size="xs">
                <T context="the graph after a proposal">After</T>
              </ToggleGroupItem>
            </ToggleGroup>
            <ul className="grid gap-1">
              {changes.map((change) => {
                const description = describeChange(change, session.draft, proposal.graph);
                return (
                  <li key={teamFlowChangeKey(change)}>
                    <button
                      type="button"
                      className="flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-start hover:bg-accent"
                      onClick={() => onLocateChange(change)}
                    >
                      {description.tone === "removed" ? (
                        <MinusIcon
                          aria-hidden
                          className="mt-0.5 size-3.5 shrink-0 text-destructive"
                        />
                      ) : description.tone === "added" ? (
                        <PlusIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                      ) : (
                        <PencilIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info" />
                      )}
                      <span className="grid min-w-0 flex-1">
                        <span className="truncate text-sm">{description.title}</span>
                        <span
                          className={cn(
                            "text-xs wrap-anywhere",
                            description.sensitive ? "text-warning" : "text-muted-foreground",
                          )}
                        >
                          {description.detail}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {issues.length === 0 ? null : (
              <div
                className="grid gap-1 rounded-md bg-warning/8 p-2 text-xs text-warning-foreground"
                role="alert"
              >
                <span className="font-medium">
                  <T>This proposal can't be applied yet:</T>
                </span>
                <ul className="list-disc ps-4">
                  {issues.slice(0, 5).map((issue) => {
                    const where = issueStepName(proposal.graph, issue);
                    return (
                      <li key={`${issue.code}:${issue.path}:${issue.message}`}>
                        {where === undefined
                          ? explainIssue(issue)
                          : gt`${{ step: where }}: ${{ problem: explainIssue(issue) }}`}
                      </li>
                    );
                  })}
                </ul>
                <span>
                  <T>Ask the editor to fix it, or reject it.</T>
                </span>
              </div>
            )}
            {widens ? (
              <p className="text-xs text-warning-foreground" role="alert">
                <T>
                  This proposal adds or widens a script or a text-only step. Only you can make that
                  change, in the editor.
                </T>
              </p>
            ) : null}
            {stale ? (
              <p className="text-xs text-warning-foreground" role="alert">
                <T>The draft changed since this proposal. Reject it and ask again.</T>
              </p>
            ) : changes.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>Nothing here changes what the team does, so there is nothing to apply.</T>
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="flex-1"
                disabled={
                  issues.length > 0 ||
                  widens ||
                  stale ||
                  changes.length === 0 ||
                  readOnlyReason !== undefined
                }
                onClick={apply}
              >
                <CheckIcon aria-hidden />
                <T>Apply to draft</T>
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={reject}>
                <T context="verb, declines a proposal">Reject</T>
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>Send another message to refine it. Only Apply changes the draft.</T>
            </p>
          </section>
        )}
      </div>

      <form
        className="m-3 mt-0 grid gap-2 rounded-xl border bg-background p-2 shadow-xs"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {selectedNode === null ? null : (
          <div className="flex items-center gap-1">
            <span className="flex min-w-0 flex-1 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs">
              <ScanIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{selectedNode.name}</span>
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Ask about the whole team`}
              onClick={() => onSelectNode(null)}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        )}
        <Textarea
          unstyled
          rows={2}
          value={text}
          maxLength={2000}
          disabled={!available}
          aria-label={gt`Request for the team editor`}
          placeholder={
            proposal !== null
              ? gt`Refine the proposal…`
              : selectedNode !== null
                ? gt`What should change in this step?`
                : gt`What should change in the team?`
          }
          className="[&_textarea]:max-h-40 [&_textarea]:resize-none"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-1.5">
          {available ? (
            <div className="min-w-0 flex-1">
              <TeamModelField
                environmentId={environmentId}
                label={gt`Editor model`}
                selection={model}
                hiddenModels="unusable"
                drivers={TEAM_FLOW_EDITOR_DRIVERS}
                onChange={(selection) => setTeamFlowEditorModel(session.key, selection)}
              />
            </div>
          ) : (
            <span className="flex-1" />
          )}
          {pending === null ? (
            <Button
              type="submit"
              size="icon-sm-pill"
              aria-label={gt`Send to the editor`}
              disabled={!available || text.trim() === "" || model === null}
            >
              <ArrowUpIcon aria-hidden />
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-sm-pill"
              variant="outline"
              aria-label={gt`Stop the editor`}
              onClick={() => pending.controller.abort()}
            >
              <SquareIcon aria-hidden />
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

function scrollLogToEnd(element: HTMLElement | null) {
  const log = element?.parentElement;
  log?.scrollTo({ top: log.scrollHeight });
}

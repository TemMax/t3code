import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type TeamFlow,
  type TeamFlowProposalInput,
  type TeamFlowProposalTurn,
  type TeamFlowRunEvidence,
  type UploadChatImageAttachment,
  teamFlowExecutionEscalations,
  validateTeamFlow,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  GitCompareArrowsIcon,
  MessageSquareTextIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  ScanIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useDescribeChange } from "./TeamFlowComparison";
import { teamFlowNodeIcon } from "./TeamFlowCanvas";
import { issueStepName, type TeamFlowSelection } from "./TeamFlowInspector";
import {
  addTeamFlowChat,
  editTeamFlowDraft,
  getTeamFlowDraft,
  nextTeamFlowRequestId,
  setTeamFlowEditorModel,
  setTeamFlowProposal,
  teamFlowChatHistory,
  type TeamFlowChatEntry,
  type TeamFlowDraftSession,
} from "./teamFlowDrafts";
import {
  diffTeamFlows,
  teamFlowChangeKey,
  isTeamFlowGraph,
  sameTeamFlow,
  scopeOf,
  type TeamFlowChange,
} from "./teamFlowEditor.logic";
import { useIssueExplanation } from "./useIssueExplanation";
import { TeamFlowComposer, type EditorImage } from "./TeamFlowComposer";
import { useTeamFlowModels } from "./useTeamFlowModels";

/** What the editor assistant gets: the draft as it stands and a proposal being refined. */
export interface TeamFlowProposeRequest extends Pick<
  TeamFlowProposalInput,
  "selectedAgentId" | "selectedNodeId" | "selectedEdgeIndex" | "compareSide" | "subflowId"
> {
  readonly request: string;
  readonly images?: ReadonlyArray<UploadChatImageAttachment>;
  /** The draft, with every change the person applied. */
  readonly graph: TeamFlow;
  /** The proposal on screen that the person hasn't applied, when the request refines it. */
  readonly proposal?: TeamFlow;
  /** Earlier messages of this chat, oldest first. */
  readonly history: ReadonlyArray<TeamFlowProposalTurn>;
  /** The finished run the draft was opened to review. */
  readonly evidence?: TeamFlowRunEvidence;
  readonly projectId?: ProjectId;
  /** The model the person chose for the assistant. */
  readonly modelSelection: ModelSelection;
  readonly signal: AbortSignal;
}

export interface TeamFlowProposeReply {
  readonly explanation: string;
  readonly unchanged?: true;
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
  readonly selection: TeamFlowSelection;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onPropose?: TeamFlowProposeHandler;
  /** Why the draft can't change here; the chat then only reads. */
  readonly readOnlyReason?: string;
  readonly compareSide: "before" | "after";
  readonly changes: readonly TeamFlowChange[];
  readonly currentChange: TeamFlowChange | undefined;
  readonly onProposal: (graph: TeamFlow | undefined) => void;
  readonly onLocateChange: (change: TeamFlowChange) => void;
  /** A request to start the composer with, as from a run's review. */
  readonly seedRequest?: string;
}

function chatFocus(graph: TeamFlow, subflowId: string | null, selection: TeamFlowSelection) {
  const scope = scopeOf(graph, subflowId);
  if (!selection || !scope) return;
  switch (selection.type) {
    case "agent": {
      const agent = graph.agents.find((a) => a.id === selection.id);
      return (
        agent && { type: selection.type, label: agent.name, input: { selectedAgentId: agent.id } }
      );
    }
    case "node": {
      const node = scope.nodes.find((n) => n.id === selection.id);
      return node && { type: selection.type, label: node.name, input: { selectedNodeId: node.id } };
    }
    case "edge": {
      const edge = scope.edges[selection.index];
      if (!edge) return;
      const name = (id: string) => scope.nodes.find((n) => n.id === id)?.name ?? id;
      return {
        type: selection.type,
        label: `${name(edge.from)} → ${name(edge.to)}`,
        input: { selectedEdgeIndex: selection.index },
      };
    }
  }
}

function changedText(change: TeamFlowChange, before: TeamFlow, after: TeamFlow) {
  if (change.type === "team" && change.field === "description")
    return [before.description, after.description];
  if (change.type === "node" && change.fields.includes("task"))
    return [change.before?.task, change.after?.task];
  if (change.type === "agent" && change.fields.includes("instructions"))
    return [change.before?.instructions, change.after?.instructions];
  return undefined;
}

function EditorWorking({ model, startedAt }: { model: string; startedAt: number }) {
  const m = useMessages();
  const elapsed = useNowSecond() - startedAt;
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
      <Spinner size="sm" tone="muted" />
      <span className="min-w-0 truncate">
        <T>The editor is working on it…</T>
      </span>
      <span className="shrink-0">{model}</span>
      {elapsed >= 1000 && (
        <span aria-hidden className="ms-auto shrink-0 tabular-nums">
          {formatDuration(elapsed, m)}
        </span>
      )}
    </div>
  );
}

/**
 * The editor chat. Requests go to `onPropose`, which the caller wires to the real assistant;
 * a reply's graph is only shown on the canvas until the person applies it.
 */
export function TeamFlowChat({
  environmentId,
  session,
  subflowId,
  selection,
  onSelectNode,
  onPropose,
  readOnlyReason,
  compareSide,
  changes,
  currentChange,
  onProposal,
  onLocateChange,
  seedRequest,
}: TeamFlowChatProps) {
  const gt = useGT();
  const models = useTeamFlowModels(environmentId);
  const describeChange = useDescribeChange(environmentId);
  const model = session.editorModel ?? models.editorModel();
  const [pending, setPending] = useState<{
    readonly id: number;
    readonly controller: AbortController;
    readonly startedAt: number;
    readonly model: string;
  } | null>(null);
  const latestRequest = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  const explainIssue = useIssueExplanation();
  const proposal = session.proposal;
  const issues = proposal === null ? [] : validateTeamFlow(proposal.graph);
  // The server refuses these too; an older one may not, so Apply checks again.
  const widens =
    proposal !== null && teamFlowExecutionEscalations(session.draft, proposal.graph).length > 0;
  const stale = proposal !== null && !sameTeamFlow(session.draft, proposal.against);
  const preview = stale ? null : proposal;
  const visible = preview && compareSide === "after" ? preview.graph : session.draft;
  const scope = scopeOf(visible, subflowId);
  const focus = chatFocus(visible, subflowId, selection);
  const available = onPropose !== undefined && readOnlyReason === undefined;

  // The studio keeps the chat mounted while its panel shows another tab or is hidden, so this
  // runs only when the studio itself closes: its request is abandoned instead of landing later.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight request on disposal
  useEffect(() => () => inFlight.current?.abort(), []);

  const send = async (request: string, images: ReadonlyArray<EditorImage>) => {
    if (!available || model === null || inFlight.current) return false;
    const id = nextTeamFlowRequestId();
    latestRequest.current = id;
    const controller = new AbortController();
    const against = session.draft;
    const history = teamFlowChatHistory(session.chat);
    const modelName = models.describe(model).name;
    inFlight.current = controller;
    setPending({ id, controller, startedAt: Date.now(), model: modelName });
    addTeamFlowChat(session.key, {
      role: "person",
      text: request,
      ...(images.length && {
        thumbnails: images.map(({ attachment, thumbnail }) => ({
          id: attachment.id,
          name: attachment.name,
          src: thumbnail,
        })),
      }),
      ...(focus && { focusLabel: focus.label }),
      ...(preview && { compareSide }),
    });
    const finish = () => {
      if (inFlight.current === controller) inFlight.current = null;
      setPending((current) => (current?.id === id ? null : current));
    };
    try {
      const reply = await onPropose({
        request,
        ...(images.length && { images: images.map(({ attachment }) => attachment) }),
        graph: against,
        ...(preview === null ? {} : { proposal: preview.graph, compareSide }),
        history,
        ...(session.review === undefined
          ? {}
          : {
              evidence: session.review.evidence,
              ...(session.review.projectId === undefined
                ? {}
                : { projectId: session.review.projectId }),
            }),
        ...focus?.input,
        ...(subflowId === null || !scope ? {} : { subflowId }),
        modelSelection: model,
        signal: controller.signal,
      });
      finish();
      if (latestRequest.current !== id || controller.signal.aborted) return false;
      const explanation = typeof reply.explanation === "string" ? reply.explanation.trim() : "";
      const current = getTeamFlowDraft(session.key);
      if (current === undefined) return true;
      if (!sameTeamFlow(current.draft, against) || current.proposal !== proposal) {
        addTeamFlowChat(session.key, { role: "note", note: "stale" });
      } else if (
        explanation === "" ||
        (reply.graph !== undefined && !isTeamFlowGraph(reply.graph))
      ) {
        addTeamFlowChat(session.key, { role: "note", note: "invalid" });
      } else if (
        reply.unchanged ||
        (reply.graph !== undefined &&
          (diffTeamFlows(against, reply.graph).length === 0 ||
            (preview && diffTeamFlows(preview.graph, reply.graph).length === 0)))
      ) {
        addTeamFlowChat(session.key, { role: "note", note: "unchanged" });
      } else {
        const answerId = addTeamFlowChat(session.key, {
          role: "assistant",
          model: modelName,
          text: explanation.slice(0, 4000),
        });
        if (reply.graph !== undefined) {
          setTeamFlowProposal(session.key, {
            id: answerId,
            explanation,
            graph: reply.graph,
            against,
          });
          onProposal(reply.graph);
        }
      }
      return true;
    } catch (error) {
      finish();
      if (latestRequest.current !== id) return false;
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
      return false;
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
    onProposal(shown.graph);
    addTeamFlowChat(session.key, { role: "note", note: "applied", proposalId: shown.id });
  };
  const reject = () => {
    setTeamFlowProposal(session.key, null);
    onProposal(undefined);
    if (proposal)
      addTeamFlowChat(session.key, { role: "note", note: "rejected", proposalId: proposal.id });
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
      case "unchanged":
        return gt`The assistant returned the same graph. There are no new changes to apply.`;
      case "cancelled":
        return gt`Stopped. Nothing changed.`;
      case "failed":
        return entry.detail === undefined
          ? gt`The editor couldn't answer. Nothing changed.`
          : gt`The editor couldn't answer: ${{ detail: entry.detail }}`;
    }
  };

  const chips = (scope?.nodes ?? []).filter((node) => node.kind !== "start").slice(0, 8);

  const renderEntry = (entry: TeamFlowChatEntry) =>
    entry.role === "person" ? (
      <div
        key={entry.id}
        className="ms-auto grid max-w-[92%] gap-1 rounded-2xl rounded-br-sm bg-muted px-3 py-2 text-sm wrap-anywhere"
      >
        {entry.focusLabel === undefined && entry.compareSide === undefined ? null : (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <ScanIcon aria-hidden className="size-3" />
            {entry.compareSide === "before" && <T context="the graph before a proposal">Before</T>}
            {entry.compareSide === "after" && <T context="the graph after a proposal">After</T>}
            {entry.compareSide && entry.focusLabel && " · "}
            {entry.focusLabel}
          </span>
        )}
        {entry.thumbnails && (
          <div className="flex flex-wrap gap-1">
            {entry.thumbnails.map(({ id, name, src }) =>
              src ? (
                <img key={id} alt={name} src={src} className="size-14 rounded-lg object-cover" />
              ) : (
                <span key={id} className="truncate text-xs text-muted-foreground">
                  {name}
                </span>
              ),
            )}
          </div>
        )}
        <span className="whitespace-pre-wrap">{entry.text}</span>
      </div>
    ) : entry.role === "assistant" ? (
      <div key={entry.id} className="grid min-w-0 gap-1 text-sm">
        <span className="text-xs font-medium text-muted-foreground">{entry.model}</span>
        <ChatMarkdown
          text={entry.text}
          cwd={undefined}
          parseRawHtml={false}
          renderInsights={false}
          previewMarkdownFences={false}
        />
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
    );
  // A later answer or failure must not look like the source of a still-pending preview.
  const proposalIndex =
    proposal === null
      ? session.chat.length
      : session.chat.findIndex((entry) => entry.id === proposal.id) + 1;

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={gt`Editor chat`}>
      <div
        className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-3"
        aria-live="polite"
      >
        {session.chat.length > 0 && (
          <span
            key={`${session.chat.at(-1)?.id}:${proposal?.id ?? ""}`}
            ref={followLatestReply}
            hidden
          />
        )}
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
            {available && !focus && chips.length > 0 ? (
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
        {session.chat.slice(0, proposalIndex).map(renderEntry)}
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
            <ul className="grid gap-1">
              {changes.map((change) => {
                const description = describeChange(change, session.draft, proposal.graph);
                const text = changedText(change, session.draft, proposal.graph);
                const oldName =
                  (change.type === "node" || change.type === "agent") &&
                  change.fields.includes("name")
                    ? change.before?.name
                    : undefined;
                return (
                  <li key={teamFlowChangeKey(change)}>
                    <button
                      type="button"
                      aria-current={currentChange === change ? "true" : undefined}
                      className="flex w-full cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-start hover:bg-accent aria-current:bg-accent/70"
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
                        <span className="text-sm wrap-anywhere">
                          {oldName ? `${oldName} → ${description.title}` : description.title}
                        </span>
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
                    {text && (
                      <div className="ms-7 grid max-h-40 gap-1 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere">
                        {text[0] && (
                          <del className="rounded bg-destructive/10 p-1.5 text-muted-foreground">
                            {text[0]}
                          </del>
                        )}
                        {text[1] && (
                          <ins className="rounded bg-success/10 p-1.5 no-underline">{text[1]}</ins>
                        )}
                      </div>
                    )}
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
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="flex-1"
                disabled={
                  pending !== null ||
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
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending !== null}
                onClick={reject}
              >
                <T context="verb, declines a proposal">Reject</T>
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>Send another message to refine it. Only Apply changes the draft.</T>
            </p>
          </section>
        )}
        {session.chat.slice(proposalIndex).map(renderEntry)}
        {pending && <EditorWorking model={pending.model} startedAt={pending.startedAt} />}
      </div>

      <TeamFlowComposer
        environmentId={environmentId}
        available={available}
        seedRequest={seedRequest}
        model={model}
        onModelChange={(selection) => setTeamFlowEditorModel(session.key, selection)}
        focus={focus}
        onClearFocus={() => onSelectNode(null)}
        refining={proposal !== null && !stale}
        pendingId={pending?.id}
        onStop={() => pending?.controller.abort()}
        onSend={send}
      />
    </section>
  );
}

function followLatestReply(element: HTMLElement | null) {
  const log = element?.parentElement;
  if (!log) return;
  // Restoring attachments after a failed or stopped request shrinks the log after the reply lands.
  const unobserve = observeResize(log, () => log.scrollTo({ top: log.scrollHeight }));
  const stop = () => {
    unobserve();
    log.removeEventListener("scroll", onScroll);
  };
  const onScroll = () => {
    if (log.scrollTop + log.clientHeight < log.scrollHeight - 1) stop();
  };
  log.addEventListener("scroll", onScroll);
  return stop;
}

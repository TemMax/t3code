import { boardCardsRefreshKey, layoutBoard } from "@t3tools/client-runtime/state/thread-board";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2BoardCardStage } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShells } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTime } from "../RelativeTime";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { BoardCard } from "./BoardCard";
import { boardVisitKey, presentBoardTopic, resolveBoardLeadShell } from "./boardPanel.logic";

const STAGE_HEADER_CLASS =
  "flex items-center gap-2 border-y border-border bg-muted/30 px-4 py-1.5 text-xs font-medium text-muted-foreground";

export function BoardPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | undefined;
}) {
  const { threadRef, cwd } = props;
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, threadId } = threadRef;
  const shells = useQuietThreadShells();
  const shellById = new Map(
    shells.filter((shell) => shell.environmentId === environmentId).map((s) => [s.id, s]),
  );
  const leadShell = resolveBoardLeadShell(shells, environmentId, threadId);
  const boardUpdatedAt = leadShell?.boardUpdatedAt ?? null;
  const board = useEnvironmentQuery(
    orchestrationEnvironment.threadBoard({ environmentId, input: { threadId } }),
  );
  const refreshBoard = board.refresh;
  const visitBoard = useAtomCommand(threadEnvironment.visitBoard, { reportFailure: false });

  // The first load's watermark outlives the visit it triggers, so topics stay marked while open.
  const [watermark, setWatermark] = useState<{ readonly viewedAt: string | null } | null>(null);
  if (watermark === null && board.data !== null) setWatermark({ viewedAt: board.data.viewedAt });

  const members =
    leadShell === null
      ? []
      : shells.filter(
          (shell) =>
            shell.environmentId === environmentId && shell.groupParentThreadId === leadShell.id,
        );
  const refreshKey = JSON.stringify([boardUpdatedAt, boardCardsRefreshKey(members)]);
  const lastRefreshedFor = useRef(refreshKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server read when an agent posts or a worker's card changes, which only the shell reports
  useEffect(() => {
    if (lastRefreshedFor.current === refreshKey) return;
    lastRefreshedFor.current = refreshKey;
    refreshBoard();
  }, [refreshKey, refreshBoard]);

  const leadThreadId = board.data?.leadThreadId ?? null;
  const visitKey = board.data === null ? null : boardVisitKey(board.data.topics);
  const lastVisitKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server the board was seen, once per opening and per batch of new topics
  useEffect(() => {
    if (leadThreadId === null || visitKey === null || lastVisitKey.current === visitKey) return;
    lastVisitKey.current = visitKey;
    void visitBoard({
      environmentId,
      input: { threadId: leadThreadId, viewedAt: new Date().toISOString() },
    });
  }, [environmentId, leadThreadId, visitBoard, visitKey]);

  if (board.data === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {board.error ?? (board.isPending ? gt`Loading board…` : null)}
      </p>
    );
  }
  const layout = layoutBoard(board.data);
  if (
    board.data.topics.length === 0 &&
    (layout === null || layout.stages.every((s) => s.cards.length === 0))
  ) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <T>No topics yet. Agents in this group post their current state here.</T>
      </p>
    );
  }
  const viewedAt = watermark?.viewedAt ?? board.data.viewedAt;

  const renderTopic = (topic: (typeof board.data.topics)[number], showAuthor: boolean) => {
    const presentation = presentBoardTopic(topic, viewedAt, messages);
    const editor = showAuthor ? (shellById.get(topic.lastEditorThreadId) ?? null) : null;
    const status = editor ? resolveThreadStatusPill({ thread: editor }) : null;
    return (
      <>
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate text-sm font-medium">{topic.title}</h3>
          {presentation.updated ? (
            <Badge variant="info" size="sm">
              {gt({ context: "badge on a changed board topic" })`Updated`}
            </Badge>
          ) : null}
        </div>
        <ChatMarkdown
          text={topic.text}
          cwd={cwd}
          environmentId={environmentId}
          threadRef={threadRef}
          isStreaming={false}
        />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <RelativeTime timestamp={topic.updatedAt} />
          {editor ? (
            <span className="inline-flex min-w-0 max-w-56 items-center gap-1.5">
              <span
                role="img"
                aria-label={status ? messages(status.label) : gt({ context: "agent status" })`Idle`}
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  status?.dotClass ?? "bg-muted-foreground/40",
                  status?.pulse ? "motion-safe:animate-status-pulse" : "",
                )}
              />
              <span className="truncate">{editor.title}</span>
            </span>
          ) : null}
          {presentation.editedLabel ? <span>{presentation.editedLabel}</span> : null}
          {showAuthor && presentation.authorLeft ? (
            <span>
              <T>Author left the group</T>
            </span>
          ) : null}
        </div>
      </>
    );
  };
  const topicLabel = (topic: (typeof board.data.topics)[number]) =>
    gt`${{ title: topic.title }} board topic`;
  const noteItem = (topic: (typeof board.data.topics)[number]) => (
    <li key={topic.id} className="flex flex-col gap-2 px-4 py-3" aria-label={topicLabel(topic)}>
      {renderTopic(topic, true)}
    </li>
  );

  if (layout === null) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ul className="flex flex-col divide-y divide-border">{board.data.topics.map(noteItem)}</ul>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {layout.stages
        .filter(({ cards }) => cards.length > 0)
        .map(({ stage, cards }) => {
          const header = <StageHeader stage={stage} count={cards.length} />;
          const list = (
            <ul className="flex flex-col divide-y divide-border">
              {cards.map(({ card, topics }) => (
                <BoardCard
                  key={card.threadId}
                  environmentId={environmentId}
                  viewThreadRef={threadRef}
                  card={card}
                >
                  {topics.map((topic) => (
                    <div
                      key={topic.id}
                      role="group"
                      className="flex flex-col gap-2"
                      aria-label={topicLabel(topic)}
                    >
                      {renderTopic(topic, false)}
                    </div>
                  ))}
                </BoardCard>
              ))}
            </ul>
          );
          return stage === "done" ? (
            <CollapsibleStage key={stage} header={header}>
              {list}
            </CollapsibleStage>
          ) : (
            <section key={stage}>
              <h2 className={STAGE_HEADER_CLASS}>{header}</h2>
              {list}
            </section>
          );
        })}
      {layout.notes.length > 0 ? (
        <section>
          <h2 className={STAGE_HEADER_CLASS}>
            <T>Group notes</T>
          </h2>
          <ul className="flex flex-col divide-y divide-border">{layout.notes.map(noteItem)}</ul>
        </section>
      ) : null}
    </div>
  );
}

function StageHeader(props: {
  readonly stage: OrchestrationV2BoardCardStage;
  readonly count: number;
}) {
  const gt = useGT();
  const label = {
    needs_you: gt({ context: "board stage for workers that need the user" })`Waiting for you`,
    in_progress: gt({ context: "board stage for workers that are working" })`In progress`,
    done: gt({ context: "board stage for finished workers" })`Done`,
  }[props.stage];
  return (
    <>
      <span>{label}</span>
      <span className="tabular-nums">{props.count}</span>
    </>
  );
}

function CollapsibleStage(props: { readonly header: ReactNode; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section>
      <h2>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className={cn(
            STAGE_HEADER_CLASS,
            "w-full cursor-pointer text-left hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", open ? "rotate-90" : "")}
          />
          {props.header}
        </button>
      </h2>
      {open ? props.children : null}
    </section>
  );
}

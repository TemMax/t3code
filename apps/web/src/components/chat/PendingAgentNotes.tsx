import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";
import { useGT, part, plural } from "gt-react";
import { BotIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useQuietThreadShells } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import ChatMarkdown from "../ChatMarkdown";
import { InlineButton } from "../ui/button";
import { presentPendingAgentNotes } from "./pendingAgentNotes.logic";
import { FoldedMessageHeader } from "./TimelineUserMessageRow";

/** Notes other agents left for this thread, folded to one row until the next turn takes them. */
export function PendingAgentNotes(props: {
  readonly threadRef: ScopedThreadRef;
  readonly count: number;
  readonly updatedAt: string | null;
  readonly cwd: string | undefined;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="chat-content-lane pb-4">
      <div className="flex w-full min-w-0 flex-col rounded-2xl bg-message text-sm">
        <FoldedMessageHeader
          icon={BotIcon}
          label={gt`${plural({ count: props.count }, { one: part`Agents · ${{ count: props.count }} message`, other: part`Agents · ${{ count: props.count }} messages` })}`}
          fitLabel
          summary=""
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
        />
        {expanded ? (
          <PendingAgentNotesBody
            threadRef={props.threadRef}
            updatedAt={props.updatedAt}
            cwd={props.cwd}
            onOpenThread={props.onOpenThread}
          />
        ) : null}
      </div>
    </div>
  );
}

function PendingAgentNotesBody(props: {
  readonly threadRef: ScopedThreadRef;
  readonly updatedAt: string | null;
  readonly cwd: string | undefined;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const { threadRef, updatedAt } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const shells = useQuietThreadShells();
  const query = useEnvironmentQuery(
    orchestrationEnvironment.threadNotes({ environmentId, input: { threadId } }),
  );
  const refreshNotes = query.refresh;

  const lastRefreshedFor = useRef(updatedAt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server read when an agent adds or the next turn takes notes, which only the shell reports
  useEffect(() => {
    if (lastRefreshedFor.current === updatedAt) return;
    lastRefreshedFor.current = updatedAt;
    refreshNotes();
  }, [updatedAt, refreshNotes]);

  if (query.data === null) {
    return query.error === null ? null : (
      <p className="px-3 pb-3 text-muted-foreground">{query.error}</p>
    );
  }
  const notes = query.data.notes;
  const titleById = new Map(
    shells.filter((shell) => shell.environmentId === environmentId).map((s) => [s.id, s.title]),
  );
  const { groups } = presentPendingAgentNotes({ notes, titleOf: (id) => titleById.get(id) });
  const agentLabel = gt({ context: "sender of a message from another agent" })`Agent`;

  return (
    <ul className="flex max-h-96 flex-col gap-3 overflow-auto px-3 pb-3">
      {groups.map((group) => (
        <li key={group.key} className="flex min-w-0 flex-col gap-1">
          <NoteSender
            title={group.title ?? agentLabel}
            threadId={group.senderThreadId}
            linkedEnvironmentId={linkedEnvironmentOf(notes, group.senderThreadId)}
            onOpenThread={props.onOpenThread}
          />
          {keyedTexts(group.texts).map(({ key, text }) => (
            <ChatMarkdown
              key={key}
              text={text}
              cwd={props.cwd}
              environmentId={environmentId}
              threadRef={threadRef}
              isStreaming={false}
            />
          ))}
        </li>
      ))}
    </ul>
  );
}

// Two notes can carry the same text, so a repeat counts up to stay unique.
function keyedTexts(texts: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return texts.map((text) => {
    const occurrence = seen.get(text) ?? 0;
    seen.set(text, occurrence + 1);
    return { key: `${occurrence}:${text}`, text };
  });
}

function linkedEnvironmentOf(
  notes: ReadonlyArray<OrchestrationV2ThreadNote>,
  senderThreadId: ThreadId | undefined,
) {
  return senderThreadId === undefined
    ? undefined
    : notes.find((note) => note.linkedSender?.threadId === senderThreadId)?.linkedSender
        ?.environmentId;
}

function NoteSender(props: {
  readonly title: string;
  readonly threadId: ThreadId | undefined;
  readonly linkedEnvironmentId: EnvironmentId | undefined;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const { threadId, linkedEnvironmentId, onOpenThread } = props;
  // Only an environment this client is connected to can open the sender's thread there.
  const linkedEnvironment = useEnvironment(linkedEnvironmentId ?? null);
  if (threadId === undefined || (linkedEnvironmentId !== undefined && linkedEnvironment === null)) {
    return <span className="truncate font-medium text-muted-foreground">{props.title}</span>;
  }
  return (
    <InlineButton
      tone="muted"
      className="w-fit max-w-full"
      onClick={() => onOpenThread(threadId, linkedEnvironmentId)}
    >
      {props.title}
    </InlineButton>
  );
}

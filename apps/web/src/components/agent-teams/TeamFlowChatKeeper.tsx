import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTeamFlowDrafts } from "./teamFlowDrafts";

/** Reading the watch is what tells the server an editor still holds the chat's draft. */
function HeldChat(props: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) {
  useAtomValue(
    serverEnvironment.teamFlowEditorWatch({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  return null;
}

/**
 * Ties each editor chat's thread to its draft for as long as the page lives: a draft kept after
 * the studio closes keeps its chat, and a draft that is discarded or ends its chat deletes the
 * thread at once. A window that just closes leaves the deletion to the server.
 */
export function TeamFlowChatKeeper() {
  const chats = [...useTeamFlowDrafts().values()].flatMap((session) =>
    session.agentChat === undefined
      ? []
      : [{ environmentId: session.environmentId, threadId: session.agentChat.threadId }],
  );
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const held = useRef(new Map<ThreadId, EnvironmentId>());
  // The list is rebuilt each render, so the effect follows its text.
  const chatsJson = JSON.stringify(chats);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deletes on the server the threads whose drafts this page dropped
  useEffect(() => {
    const now = new Map(
      (JSON.parse(chatsJson) as typeof chats).map((chat) => [chat.threadId, chat.environmentId]),
    );
    for (const [threadId, environmentId] of held.current) {
      if (now.has(threadId)) continue;
      void deleteThread({ environmentId, input: { threadId } });
    }
    held.current = now;
  }, [chatsJson, deleteThread]);
  return chats.map((chat) => <HeldChat key={chat.threadId} {...chat} />);
}

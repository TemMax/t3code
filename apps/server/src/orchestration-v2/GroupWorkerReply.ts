import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

const REPLY_CHARACTER_LIMIT = 2_000;

/** A group worker's run reply as its lead reads it: the last non-blank assistant text, capped. */
export const groupWorkerReply = (
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "text" | "createdAt">>,
  limit = REPLY_CHARACTER_LIMIT,
): string => {
  const reply =
    messages
      .toSorted((a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt))
      .findLast((message) => message.text.trim().length > 0)
      ?.text.trim() ?? "(no reply)";
  return reply.length > limit
    ? `${reply.slice(0, limit)}…\nRead the rest with t3_thread_read.`
    : reply;
};

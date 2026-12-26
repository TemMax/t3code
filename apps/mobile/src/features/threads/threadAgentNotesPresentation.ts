import { groupPendingNotes } from "@t3tools/client-runtime/state/thread-notes";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";

export function presentThreadAgentNotes(input: {
  readonly notes: ReadonlyArray<OrchestrationV2ThreadNote>;
  readonly titleOf: (id: ThreadId) => string | undefined;
}) {
  return {
    count: input.notes.length,
    groups: groupPendingNotes(input.notes).map((group) => ({
      key: group.senderKey,
      title:
        (group.senderThreadId === undefined ? undefined : input.titleOf(group.senderThreadId)) ??
        group.linkedTitle ??
        null,
      senderThreadId: group.senderThreadId,
      texts: group.notes.map((note) => note.text),
    })),
  };
}

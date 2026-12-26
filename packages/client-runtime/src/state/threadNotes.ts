import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";

export function pendingNoteCountOf(
  thread: { readonly pendingNoteCount?: number | undefined } | null | undefined,
): number {
  return thread?.pendingNoteCount ?? 0;
}

export interface PendingNoteGroup {
  readonly senderKey: string;
  readonly senderThreadId: ThreadId | undefined;
  readonly linkedTitle: string | undefined;
  readonly notes: ReadonlyArray<OrchestrationV2ThreadNote>;
}

// A linked sender lives in another environment, so its thread id alone does not name it.
function senderKeyOf(note: OrchestrationV2ThreadNote): string {
  if (note.linkedSender) return `${note.linkedSender.environmentId}:${note.linkedSender.threadId}`;
  return note.senderThreadId ?? "";
}

export function groupPendingNotes(
  notes: ReadonlyArray<OrchestrationV2ThreadNote>,
): ReadonlyArray<PendingNoteGroup> {
  const groups: Array<{
    senderKey: string;
    senderThreadId: ThreadId | undefined;
    linkedTitle: string | undefined;
    notes: Array<OrchestrationV2ThreadNote>;
  }> = [];
  for (const note of notes) {
    const senderKey = senderKeyOf(note);
    const last = groups.at(-1);
    if (last && last.senderKey === senderKey) {
      last.notes.push(note);
      continue;
    }
    groups.push({
      senderKey,
      senderThreadId: note.linkedSender?.threadId ?? note.senderThreadId,
      linkedTitle: note.linkedSender?.title,
      notes: [note],
    });
  }
  return groups;
}

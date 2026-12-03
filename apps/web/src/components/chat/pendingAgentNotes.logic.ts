import { groupPendingNotes } from "@t3tools/client-runtime/state/thread-notes";
import type { OrchestrationV2ThreadNote, ThreadId } from "@t3tools/contracts";

export function presentPendingAgentNotes(input: {
  readonly notes: ReadonlyArray<OrchestrationV2ThreadNote>;
  readonly titleOf: (id: ThreadId) => string | undefined;
}): {
  readonly count: number;
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly title: string | null;
    readonly senderThreadId: ThreadId | undefined;
    readonly texts: ReadonlyArray<string>;
  }>;
} {
  return {
    count: input.notes.length,
    groups: groupPendingNotes(input.notes).map((group) => ({
      key: `${group.senderKey}:${group.notes[0]?.id ?? ""}`,
      title:
        (group.senderThreadId === undefined
          ? undefined
          : input.titleOf(group.senderThreadId)?.trim()) ||
        group.linkedTitle?.trim() ||
        null,
      senderThreadId: group.senderThreadId,
      texts: group.notes.map((note) => note.text),
    })),
  };
}

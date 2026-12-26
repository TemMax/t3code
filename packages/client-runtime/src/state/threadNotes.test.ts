import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { groupPendingNotes, pendingNoteCountOf } from "./threadNotes.ts";

function note(id: string, sender?: string): OrchestrationV2ThreadNote {
  return {
    id,
    threadId: ThreadId.make("target"),
    ...(sender ? { senderThreadId: ThreadId.make(sender) } : {}),
    text: id,
    createdAt: "2026-11-18T10:00:00.000Z",
    deliveredRunId: null,
    deliveredAt: null,
  };
}

describe("threadNotes", () => {
  it("counts zero without the field", () => {
    expect(pendingNoteCountOf({})).toBe(0);
    expect(pendingNoteCountOf(null)).toBe(0);
    expect(pendingNoteCountOf(undefined)).toBe(0);
    expect(pendingNoteCountOf({ pendingNoteCount: 3 })).toBe(3);
  });

  it("groups consecutive notes by sender and keeps order", () => {
    const groups = groupPendingNotes([
      note("1", "a"),
      note("2", "a"),
      note("3", "b"),
      note("4", "a"),
    ]);
    expect(groups.map((group) => group.notes.map((n) => n.id))).toEqual([["1", "2"], ["3"], ["4"]]);
    expect(groups.map((group) => group.senderThreadId)).toEqual(["a", "b", "a"]);
  });

  it("keeps a linked sender apart from a local thread with the same id", () => {
    const linked: OrchestrationV2ThreadNote = {
      ...note("2", "a"),
      linkedSender: {
        environmentId: EnvironmentId.make("env-b"),
        threadId: ThreadId.make("a"),
        title: "Remote",
      },
    };
    const groups = groupPendingNotes([note("1", "a"), linked]);
    expect(groups).toHaveLength(2);
    expect(groups[1]?.linkedTitle).toBe("Remote");
  });
});

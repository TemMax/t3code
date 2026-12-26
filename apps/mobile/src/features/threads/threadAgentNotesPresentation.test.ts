import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadAgentNotes } from "./threadAgentNotesPresentation";

function note(id: string, sender?: string): OrchestrationV2ThreadNote {
  return {
    id,
    threadId: ThreadId.make("target"),
    ...(sender ? { senderThreadId: ThreadId.make(sender) } : {}),
    text: `text ${id}`,
    createdAt: "2026-11-18T10:00:00.000Z",
    deliveredRunId: null,
    deliveredAt: null,
  };
}

describe("presentThreadAgentNotes", () => {
  it("counts and groups notes by sender", () => {
    const presentation = presentThreadAgentNotes({
      notes: [note("1", "a"), note("2", "a"), note("3", "b")],
      titleOf: (id) => `title ${id}`,
    });
    expect(presentation.count).toBe(3);
    expect(presentation.groups).toEqual([
      {
        key: "a",
        title: "title a",
        senderThreadId: ThreadId.make("a"),
        texts: ["text 1", "text 2"],
      },
      { key: "b", title: "title b", senderThreadId: ThreadId.make("b"), texts: ["text 3"] },
    ]);
  });

  it("falls back to the linked title, then null", () => {
    const linked: OrchestrationV2ThreadNote = {
      ...note("2", "x"),
      linkedSender: {
        environmentId: EnvironmentId.make("env-2"),
        threadId: ThreadId.make("x"),
        title: "Linked title",
      },
    };
    const presentation = presentThreadAgentNotes({
      notes: [linked, note("3", "c"), note("4")],
      titleOf: () => undefined,
    });
    expect(presentation.groups.map((group) => group.title)).toEqual(["Linked title", null, null]);
    expect(presentation.groups.map((group) => group.senderThreadId)).toEqual([
      ThreadId.make("x"),
      ThreadId.make("c"),
      undefined,
    ]);
  });
});

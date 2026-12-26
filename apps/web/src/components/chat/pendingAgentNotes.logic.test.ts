import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "vite-plus/test";

import { presentPendingAgentNotes } from "./pendingAgentNotes.logic";

const note = (
  id: string,
  senderThreadId: string | undefined,
  linkedTitle?: string,
): OrchestrationV2ThreadNote => ({
  id,
  threadId: ThreadId.make("receiver"),
  ...(senderThreadId === undefined ? {} : { senderThreadId: ThreadId.make(senderThreadId) }),
  ...(linkedTitle === undefined
    ? {}
    : {
        linkedSender: {
          environmentId: EnvironmentId.make("remote"),
          threadId: ThreadId.make(senderThreadId ?? "linked"),
          title: linkedTitle,
        },
      }),
  text: `text ${id}`,
  createdAt: "2026-12-03T00:00:00.000Z",
  deliveredRunId: null,
  deliveredAt: null,
});

it("counts and groups notes by sender", () => {
  const presented = presentPendingAgentNotes({
    notes: [note("1", "a"), note("2", "a"), note("3", "b")],
    titleOf: (id) => (id === "a" ? "Alpha" : undefined),
  });
  expect(presented.count).toBe(3);
  expect(presented.groups).toMatchObject([
    { title: "Alpha", senderThreadId: "a", texts: ["text 1", "text 2"] },
    { title: null, senderThreadId: "b", texts: ["text 3"] },
  ]);
  expect(new Set(presented.groups.map((group) => group.key)).size).toBe(2);
});

it("falls back to the linked title, then null", () => {
  const presented = presentPendingAgentNotes({
    notes: [note("1", "remote-thread", "Remote title"), note("2", undefined)],
    titleOf: () => undefined,
  });
  expect(presented.groups.map((group) => group.title)).toEqual(["Remote title", null]);
});

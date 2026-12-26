import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  boardVisitKey,
  presentBoardCard,
  presentBoardTopic,
  presentPendingRequest,
  presentPullRequestWord,
  resolveBoardLeadShell,
  threadHasBoard,
} from "./boardPanel.logic";

const env = EnvironmentId.make("env-a");
const earlier = "2026-11-18T10:00:00.000Z";
const later = "2026-11-18T10:05:00.000Z";

function shell(id: string, groupParentThreadId?: string) {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    createdAt: earlier,
    ...(groupParentThreadId ? { groupParentThreadId: ThreadId.make(groupParentThreadId) } : {}),
  };
}

const topic = (overrides: Partial<Parameters<typeof presentBoardTopic>[0]> = {}) => ({
  editCount: 0,
  updatedAt: later,
  authorInGroup: true,
  ...overrides,
});

describe("presentBoardTopic", () => {
  it.each([
    [0, null],
    [1, "edited 1 time"],
    [3, "edited 3 times"],
  ])("edit count %i reads %s", (editCount, label) => {
    expect(presentBoardTopic(topic({ editCount }), null).editedLabel).toBe(label);
  });

  it.each([
    ["never viewed", null, true],
    ["edited after the watermark", earlier, true],
    ["edited at the watermark", later, false],
    ["edited before the watermark", "2026-11-18T10:10:00.000Z", false],
  ])("updated badge: %s", (_, viewedAt, updated) => {
    expect(presentBoardTopic(topic(), viewedAt).updated).toBe(updated);
  });

  it("flags a topic whose author left the group", () => {
    expect(presentBoardTopic(topic({ authorInGroup: false }), later).authorLeft).toBe(true);
    expect(presentBoardTopic(topic(), later).authorLeft).toBe(false);
  });
});

describe("board lead", () => {
  const shells = [shell("lead"), shell("worker", "lead"), shell("solo")];

  it("resolves the lead shell from the lead, a worker, and nothing for an ungrouped thread", () => {
    expect(resolveBoardLeadShell(shells, env, ThreadId.make("worker"))?.id).toBe("lead");
    expect(resolveBoardLeadShell(shells, env, ThreadId.make("lead"))?.id).toBe("lead");
    expect(resolveBoardLeadShell(shells, env, ThreadId.make("solo"))).toBeNull();
    expect(threadHasBoard(shells, env, ThreadId.make("worker"))).toBe(true);
    expect(threadHasBoard(shells, env, ThreadId.make("solo"))).toBe(false);
  });
});

describe("boardVisitKey", () => {
  it("changes for a new or edited topic", () => {
    const base = boardVisitKey([{ updatedAt: earlier }]);
    expect(boardVisitKey([{ updatedAt: earlier }])).toBe(base);
    expect(boardVisitKey([{ updatedAt: earlier }, { updatedAt: earlier }])).not.toBe(base);
    expect(boardVisitKey([{ updatedAt: later }])).not.toBe(base);
  });
});

describe("board card presentation", () => {
  it("names every card state", () => {
    expect(
      (["working", "needs_input", "done", "failed", "stopped", "idle"] as const).map(
        (state) => presentBoardCard({ state, pendingRequestKind: null }).stateLabel,
      ),
    ).toEqual(["Working", "Needs input", "Done", "Failed", "Stopped", "Not started"]);
  });

  it("a card question gives its text and the answer label", () => {
    const asked = presentBoardCard({
      state: "needs_input",
      pendingRequestKind: null,
      question: { askedOf: "lead", text: "Which base branch?" },
    });
    expect(asked.questionText).toBe("Which base branch?");
    expect(asked.stateLabel).toBe("Waiting on lead");
    expect(asked.pendingLabel).toBeNull();
  });

  it("a question asked of the user still reads as needing input", () => {
    const asked = presentBoardCard({
      state: "needs_input",
      pendingRequestKind: null,
      question: { askedOf: "user", text: "Which base branch?" },
    });
    expect(asked.stateLabel).toBe("Needs input");
    expect(asked.pendingLabel).toBe(presentPendingRequest("user_input"));
  });

  it("a card without a question shows no question line", () => {
    const plain = presentBoardCard({ state: "working", pendingRequestKind: "command" });
    expect(plain.questionText).toBeNull();
    expect(plain.pendingLabel).toBe("waiting for approval");
    expect(
      presentBoardCard({ state: "working", pendingRequestKind: null }).pendingLabel,
    ).toBeNull();
  });

  it("words a pull request by merged, draft, review and checks in that order", () => {
    const word = (overrides: Partial<Parameters<typeof presentPullRequestWord>[0]> = {}) =>
      presentPullRequestWord({
        state: "open",
        isDraft: false,
        reviewDecision: null,
        checksState: null,
        ...overrides,
      });
    const everything = {
      isDraft: true,
      reviewDecision: "changes-requested",
      checksState: "failing",
    } as const;
    expect(word({ ...everything, state: "merged" })).toBe("merged");
    expect(word({ ...everything, state: "closed" })).toBe("closed");
    expect(word(everything)).toBe("draft");
    expect(word({ ...everything, isDraft: false })).toBe("changes requested");
    expect(word({ ...everything, isDraft: false, reviewDecision: "approved" })).toBe("approved");
    expect(word({ ...everything, isDraft: false, reviewDecision: "review-required" })).toBe(
      "checks failing",
    );
    expect(word({ checksState: "pending" })).toBe("checks running");
    expect(word({ checksState: "passing" })).toBe("open");
    expect(word({ state: null, ...everything })).toBeNull();
  });

  it("a pending command is an approval, a user_input an answer", () => {
    expect(presentPendingRequest(null)).toBeNull();
    for (const kind of ["command", "file-read", "file-change", "permission"] as const) {
      expect(presentPendingRequest(kind)).toBe("waiting for approval");
    }
    for (const kind of [
      "user_input",
      "mcp-elicitation",
      "dynamic_tool_call",
      "auth_refresh",
    ] as const) {
      expect(presentPendingRequest(kind)).toBe("waiting for an answer");
    }
  });
});

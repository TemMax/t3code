import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  boardCardWaitsOnLead,
  presentBoardCardPending,
  presentBoardCardPullRequest,
  presentBoardCardQuestion,
  presentBoardCardState,
  presentBoardTopic,
  resolveBoardLeadShell,
} from "./threadBoardPresentation";

const environmentId = EnvironmentId.make("env-1");
const shell = (id: string, groupParentThreadId: string | null = null) => ({
  environmentId,
  id: ThreadId.make(id),
  groupParentThreadId: groupParentThreadId === null ? null : ThreadId.make(groupParentThreadId),
  createdAt: "2026-01-01T00:00:00.000Z",
});

const topic = (overrides: Partial<Parameters<typeof presentBoardTopic>[0]> = {}) => ({
  editCount: 0,
  updatedAt: "2026-06-01T00:00:00.000Z",
  authorInGroup: true,
  ...overrides,
});

describe("presentBoardTopic", () => {
  it.each([
    [0, null],
    [1, "edited 1 time"],
    [3, "edited 3 times"],
  ])("labels %i edits", (editCount, editedLabel) => {
    expect(presentBoardTopic(topic({ editCount }), null).editedLabel).toBe(editedLabel);
  });

  it.each([
    ["no watermark", null, true],
    ["equal timestamp", "2026-06-01T00:00:00.000Z", false],
    ["later edit", "2026-05-31T00:00:00.000Z", true],
  ])("updated with %s", (_name, viewedAt, updated) => {
    expect(presentBoardTopic(topic(), viewedAt).updated).toBe(updated);
  });

  it("flags a topic whose author left the group", () => {
    expect(presentBoardTopic(topic({ authorInGroup: false }), null).authorLeft).toBe(true);
    expect(presentBoardTopic(topic(), null).authorLeft).toBe(false);
  });
});

describe("resolveBoardLeadShell", () => {
  const shells = [shell("lead"), shell("worker", "lead"), shell("solo")];

  it("returns the lead for the lead and for a worker", () => {
    expect(resolveBoardLeadShell(shells, environmentId, ThreadId.make("lead"))?.id).toBe("lead");
    expect(resolveBoardLeadShell(shells, environmentId, ThreadId.make("worker"))?.id).toBe("lead");
  });

  it("returns null for an ungrouped thread", () => {
    expect(resolveBoardLeadShell(shells, environmentId, ThreadId.make("solo"))).toBeNull();
  });
});

describe("board card words", () => {
  it("names every card state", () => {
    expect(
      (["working", "needs_input", "done", "failed", "stopped", "idle"] as const).map((state) =>
        presentBoardCardState(state),
      ),
    ).toEqual(["Working", "Needs input", "Done", "Failed", "Stopped", "Not started"]);
  });

  it("words a pull request by merged, draft, review and checks in that order", () => {
    const pullRequest = (
      overrides: Partial<Parameters<typeof presentBoardCardPullRequest>[0]> = {},
    ) =>
      presentBoardCardPullRequest({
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
    expect(pullRequest({ ...everything, state: "merged" })).toBe("merged");
    expect(pullRequest({ ...everything, state: "closed" })).toBe("closed");
    expect(pullRequest(everything)).toBe("draft");
    expect(pullRequest({ ...everything, isDraft: false })).toBe("changes requested");
    expect(pullRequest({ ...everything, isDraft: false, reviewDecision: "approved" })).toBe(
      "approved",
    );
    expect(pullRequest({ checksState: "failing", reviewDecision: "review-required" })).toBe(
      "checks failing",
    );
    expect(pullRequest({ checksState: "pending" })).toBe("checks running");
    expect(pullRequest({ checksState: "passing" })).toBe("open");
    expect(pullRequest({ state: null })).toBeNull();
  });

  it("a pending command is an approval, a user_input an answer", () => {
    expect(presentBoardCardPending(null)).toBeNull();
    for (const kind of ["command", "file-read", "file-change", "permission"] as const) {
      expect(presentBoardCardPending(kind)).toBe("waiting for approval");
    }
    expect(presentBoardCardPending("user_input")).toBe("waiting for an answer");
    expect(presentBoardCardPending("dynamic_tool_call")).toBe("waiting for an answer");
  });

  it("a card question gives its text and the answer label", () => {
    const card = { question: { text: "Which branch?", askedOf: "lead" as const } };
    expect(presentBoardCardQuestion(card)).toBe("Which branch?");
    expect(presentBoardCardPending(null, undefined, true)).toBe("waiting for an answer");
  });

  it("a worker's question to its lead names the lead, not the user", () => {
    const question = { text: "Which branch?", askedOf: "lead" as const };
    const card = { state: "needs_input" as const, pendingRequestKind: null, question };
    expect(boardCardWaitsOnLead(card)).toBe(true);
    expect(presentBoardCardState(card.state, undefined, true)).toBe("Waiting on lead");
    expect(boardCardWaitsOnLead({ ...card, question: { ...question, askedOf: "user" } })).toBe(
      false,
    );
    expect(boardCardWaitsOnLead({ ...card, pendingRequestKind: "user_input" })).toBe(false);
  });

  it("a card without a question shows no question line", () => {
    expect(presentBoardCardQuestion({})).toBeNull();
    expect(presentBoardCardPending(null)).toBeNull();
    expect(presentBoardCardPending("user_input")).toBe("waiting for an answer");
  });
});

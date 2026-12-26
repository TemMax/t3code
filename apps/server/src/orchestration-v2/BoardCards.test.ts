import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { boardCardBrief, boardCardOf, boardCardQuestion, boardCardStage } from "./BoardCards.ts";
import { groupSummaryMember } from "./GroupTurnSummary.ts";
import { v2PullRequestThread } from "../../testkit/PullRequestFixtures.ts";

const shellWith = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  pullRequests: ReadonlyArray<ThreadPullRequestLink> = [],
): OrchestrationV2ThreadShell => ({
  ...v2PullRequestThread({
    id: ThreadId.make("thread-worker"),
    projectId: ProjectId.make("project-1"),
    title: "Fix the flaky test",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    latestUserMessageAt: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
  }),
  ...overrides,
});

const link = (
  number: number,
  snapshot: ThreadPullRequestLink["snapshot"],
  source: ThreadPullRequestLink["source"] = "agent",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  source,
  linkedAt: "2026-12-01T10:00:00.000Z",
  snapshot,
  stack: null,
});

const pendingRequest = (kind: "user_input" | "permission" | "dynamic_tool_call") => ({
  id: RuntimeRequestId.make("request-1"),
  kind,
  createdAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
});

it.each([
  ["needs_input", false, false, false, false, "needs_you"],
  ["needs_input", false, false, false, true, "in_progress"],
  ["failed", false, false, false, false, "needs_you"],
  ["stopped", false, false, false, false, "needs_you"],
  ["working", false, false, false, false, "in_progress"],
  ["idle", false, false, false, false, "in_progress"],
  ["done", false, false, true, false, "in_progress"],
  ["done", false, false, false, false, "done"],
  ["needs_input", true, false, false, false, "done"],
  ["needs_input", true, false, false, true, "done"],
  ["failed", false, true, false, false, "done"],
  ["working", true, false, false, false, "done"],
  ["done", true, false, true, false, "done"],
] as const)(
  "%s, settled %s, archived %s, open pull request %s, waiting on its lead only %s lands in %s",
  (state, settled, archived, hasOpenPullRequest, waitsOnLeadOnly, stage) => {
    expect(boardCardStage({ state, settled, archived, hasOpenPullRequest, waitsOnLeadOnly })).toBe(
      stage,
    );
  },
);

const prSnapshot = (state: "open" | "merged") => ({
  state,
  title: "Fix the flaky test",
  headBranch: "fix/flaky",
  baseBranch: "main",
  isDraft: false,
  updatedAt: null,
  syncedAt: "2026-12-01T10:00:00.000Z",
  reviewDecision: null,
  checksState: null,
});

it("a finished worker's stage follows its pull request", () => {
  const stageWith = (pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
    boardCardOf({
      shell: shellWith({ status: "completed" }, pullRequests),
      firstUserMessageText: null,
    }).stage;
  expect(stageWith([link(1, prSnapshot("open"))])).toBe("in_progress");
  expect(stageWith([link(1, prSnapshot("merged"))])).toBe("done");
  expect(stageWith([link(1, null)])).toBe("done");
  expect(stageWith([link(1, prSnapshot("open"), "stack-dismissed")])).toBe("done");
});

it("settling or archiving a worker moves its card to done", () => {
  const settled = boardCardOf({
    shell: shellWith({ status: "failed", settledOverride: "settled" }),
    firstUserMessageText: null,
  });
  expect([settled.state, settled.stage]).toEqual(["failed", "done"]);
  const archived = boardCardOf({
    shell: shellWith({
      status: "failed",
      archivedAt: DateTime.makeUnsafe("2026-12-02T10:00:00.000Z"),
    }),
    firstUserMessageText: null,
  });
  expect([archived.state, archived.stage, archived.archived]).toEqual(["failed", "done", true]);
});

it("a question makes the card need input and carries its text", () => {
  const card = boardCardOf({
    shell: shellWith({ status: "completed" }),
    firstUserMessageText: null,
    question: { askedOf: "lead", text: "Which base branch?" },
  });
  expect(card.state).toBe("needs_input");
  expect(card.question).toEqual({ askedOf: "lead", text: "Which base branch?" });
  expect(card.pendingRequestKind).toBeNull();
});

it("a question to the lead is in progress; one to the user or a request waits for the user", () => {
  const cardOf = (shell: Parameters<typeof shellWith>[0], askedOf: "lead" | "user" = "lead") =>
    boardCardOf({
      shell: shellWith(shell),
      firstUserMessageText: null,
      question: { askedOf, text: "Which base branch?" },
    });
  const toLead = cardOf({ status: "completed" });
  expect([toLead.state, toLead.stage]).toEqual(["needs_input", "in_progress"]);
  const toUser = cardOf(
    { status: "waiting", pendingRuntimeRequest: pendingRequest("user_input") },
    "user",
  );
  expect([toUser.state, toUser.stage]).toEqual(["needs_input", "needs_you"]);
  const toLeadWithRequest = cardOf({
    status: "waiting",
    pendingRuntimeRequest: pendingRequest("permission"),
  });
  expect([
    toLeadWithRequest.state,
    toLeadWithRequest.stage,
    toLeadWithRequest.pendingRequestKind,
  ]).toEqual(["needs_input", "needs_you", "permission"]);
});

it("a question to the lead does not hide a working, failed or settled worker", () => {
  const cardOf = (shell: Parameters<typeof shellWith>[0]) =>
    boardCardOf({
      shell: shellWith(shell),
      firstUserMessageText: null,
      question: { askedOf: "lead", text: "Which base branch?" },
    });
  expect([cardOf({ status: "running" }).state, cardOf({ status: "running" }).question]).toEqual([
    "working",
    null,
  ]);
  expect(cardOf({ status: "failed" }).state).toBe("failed");
  const settled = cardOf({ status: "completed", settledOverride: "settled" });
  expect([settled.state, settled.stage, settled.question]).toEqual(["done", "done", null]);
});

it("cuts a long question to the limit", () => {
  const card = boardCardOf({
    shell: shellWith(),
    firstUserMessageText: null,
    question: { askedOf: "user", text: "q".repeat(400) },
  });
  expect(card.question?.text).toHaveLength(300);
  expect(card.question?.text.endsWith("…")).toBe(true);
});

it("a blank question is no question", () => {
  const card = boardCardOf({
    shell: shellWith({ status: "completed" }),
    firstUserMessageText: null,
    question: { askedOf: "lead", text: "   " },
  });
  expect(card.question).toBeNull();
  expect([card.state, card.stage]).toEqual(["done", "done"]);
  expect(boardCardQuestion(null)).toBeNull();
  expect(boardCardQuestion({ askedOf: "user", text: "  Ship it?\n" })).toEqual({
    askedOf: "user",
    text: "Ship it?",
  });
});

it("cuts a long brief to the limit", () => {
  const brief = boardCardBrief(`  ${"x".repeat(700)}  `);
  expect(brief).toHaveLength(600);
  expect(brief?.endsWith("…")).toBe(true);
  expect(boardCardBrief(`  ${"y".repeat(600)}\n`)).toBe("y".repeat(600));
});

it("a thread without a user message has no brief", () => {
  expect(boardCardOf({ shell: shellWith(), firstUserMessageText: null }).brief).toBeNull();
  expect(boardCardBrief(" \n ")).toBeNull();
});

it("takes pull request state from the snapshot", () => {
  const shell = shellWith({}, [
    link(42, {
      state: "open",
      title: "Fix the flaky test",
      headBranch: "fix/flaky",
      baseBranch: "main",
      isDraft: true,
      updatedAt: null,
      syncedAt: "2026-12-01T10:00:00.000Z",
      reviewDecision: "approved",
      checksState: "pending",
    }),
    link(43, null),
    link(44, null, "stack-dismissed"),
  ]);
  expect(boardCardOf({ shell, firstUserMessageText: "Fix it." }).pullRequests).toEqual([
    {
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      state: "open",
      isDraft: true,
      reviewDecision: "approved",
      checksState: "pending",
    },
    {
      number: 43,
      url: "https://github.com/acme/app/pull/43",
      state: null,
      isDraft: false,
      reviewDecision: null,
      checksState: null,
    },
  ]);
});

it("names the pending request only while input is needed", () => {
  const waiting = boardCardOf({
    shell: shellWith({ status: "running", pendingRuntimeRequest: pendingRequest("user_input") }),
    firstUserMessageText: null,
  });
  expect([waiting.state, waiting.stage, waiting.pendingRequestKind]).toEqual([
    "needs_input",
    "needs_you",
    "user_input",
  ]);
  const working = boardCardOf({
    shell: shellWith({
      status: "running",
      pendingRuntimeRequest: pendingRequest("dynamic_tool_call"),
    }),
    firstUserMessageText: null,
  });
  expect([working.state, working.stage, working.pendingRequestKind]).toEqual([
    "working",
    "in_progress",
    null,
  ]);
});

it("a finished turn with awaited background work needs the user only for a marked wait", () => {
  const command = { taskId: "task-1", kind: "command", awaited: true } as const;
  const waiting = boardCardOf({
    shell: shellWith({
      status: "completed",
      pendingBackgroundTasks: [{ ...command, needsUserAction: true }],
    }),
    firstUserMessageText: null,
  });
  expect([waiting.state, waiting.stage, waiting.pendingRequestKind]).toEqual([
    "needs_input",
    "needs_you",
    null,
  ]);
  const held = boardCardOf({
    shell: shellWith({
      status: "completed",
      pendingBackgroundTasks: [command],
    }),
    firstUserMessageText: null,
  });
  expect([held.state, held.stage]).toEqual(["working", "in_progress"]);
  const unheld = boardCardOf({
    shell: shellWith({
      status: "completed",
      pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
    }),
    firstUserMessageText: null,
  });
  expect([unheld.state, unheld.stage]).toEqual(["done", "done"]);
});

it("the lead's context and the card agree on a worker held by background work", () => {
  const shell = shellWith({
    status: "completed",
    pendingBackgroundTasks: [{ taskId: "task-1", kind: "command", awaited: true }],
  });
  const question = { askedOf: "lead", text: "Which base branch?" } as const;
  const card = boardCardOf({ shell, firstUserMessageText: null, question });
  const member = groupSummaryMember(shell, Date.parse("2026-12-01T10:00:00.000Z"), question);
  expect([card.state, card.stage]).toEqual(["working", "in_progress"]);
  expect(member.state).toBe("working");
});

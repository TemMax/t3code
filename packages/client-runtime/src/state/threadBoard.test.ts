import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2BoardCard,
  OrchestrationV2BoardCardStage,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { scopeThreadShell } from "./models.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  BOARD_STAGE_ORDER,
  boardCardsRefreshKey,
  boardHasUpdates,
  type BoardLeadShell,
  layoutBoard,
  resolveBoardLeadKey,
  topicUpdatedSince,
} from "./threadBoard.ts";
import type { ThreadGroupCandidate } from "./threadGroups.ts";

const env = EnvironmentId.make("env-a");
const earlier = "2026-11-18T10:00:00.000Z";
const later = "2026-11-18T10:05:00.000Z";

function thread(id: string, groupParentThreadId?: string): ThreadGroupCandidate {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    createdAt: earlier,
    ...(groupParentThreadId ? { groupParentThreadId: ThreadId.make(groupParentThreadId) } : {}),
  };
}

describe("threadBoard", () => {
  it.each<[string, BoardLeadShell, boolean]>([
    ["no board fields", {}, false],
    ["never viewed, no topics", { boardUpdatedAt: later, boardViewedAt: null }, false],
    ["never viewed, with topics", { boardTopicCount: 2, boardUpdatedAt: later }, true],
    ["no updates yet", { boardTopicCount: 0, boardUpdatedAt: null, boardViewedAt: later }, false],
    ["viewed at the last update", { boardUpdatedAt: later, boardViewedAt: later }, false],
    ["viewed after the last update", { boardUpdatedAt: earlier, boardViewedAt: later }, false],
    ["updated after the last view", { boardUpdatedAt: later, boardViewedAt: earlier }, true],
  ])("boardHasUpdates: %s", (_, shell, expected) => {
    expect(boardHasUpdates(shell)).toBe(expected);
  });

  it.each<[string, string | null, boolean]>([
    ["null watermark", null, true],
    ["equal timestamps", later, false],
    ["later edit", earlier, true],
  ])("topicUpdatedSince: %s", (_, viewedAt, expected) => {
    expect(topicUpdatedSince({ updatedAt: later }, viewedAt)).toBe(expected);
  });

  it("resolves the board lead for a lead, a worker and an ungrouped thread", () => {
    const shells = [thread("lead"), thread("worker", "lead"), thread("solo")];
    const leadKey = scopedThreadKey(scopeThreadRef(env, ThreadId.make("lead")));
    expect(resolveBoardLeadKey(shells, env, ThreadId.make("lead"))).toBe(leadKey);
    expect(resolveBoardLeadKey(shells, env, ThreadId.make("worker"))).toBe(leadKey);
    expect(resolveBoardLeadKey(shells, env, ThreadId.make("solo"))).toBeNull();
  });

  const card = (
    threadId: string,
    stage: OrchestrationV2BoardCardStage,
  ): OrchestrationV2BoardCard => ({
    threadId: ThreadId.make(threadId),
    title: threadId,
    brief: null,
    stage,
    state: "working",
    activity: null,
    pendingRequestKind: null,
    pullRequests: [],
    archived: false,
  });
  const topic = (id: string, authorThreadId: string) => ({
    id,
    authorThreadId: ThreadId.make(authorThreadId),
  });

  it("layoutBoard returns null without cards", () => {
    expect(layoutBoard({ topics: [topic("t1", "a")] })).toBeNull();
    expect(layoutBoard({ topics: [], cards: undefined })).toBeNull();
  });

  it("layoutBoard groups cards by stage and keeps order", () => {
    const layout = layoutBoard({
      topics: [],
      cards: [card("a", "done"), card("b", "needs_you"), card("c", "done"), card("d", "needs_you")],
    });
    expect(layout?.stages.map((s) => s.stage)).toEqual([...BOARD_STAGE_ORDER]);
    expect(layout?.stages.map((s) => s.cards.map((c) => c.card.threadId))).toEqual([
      ["b", "d"],
      [],
      ["a", "c"],
    ]);
    expect(layout?.notes).toEqual([]);
  });

  it("layoutBoard puts a worker's topic on its card and the rest in notes", () => {
    const topics = [topic("t1", "b"), topic("t2", "lead"), topic("t3", "a"), topic("t4", "b")];
    const layout = layoutBoard({ topics, cards: [card("a", "in_progress"), card("b", "done")] });
    const [needsYou, inProgress, done] = layout!.stages;
    expect(needsYou!.cards).toEqual([]);
    expect(inProgress!.cards[0]!.topics).toEqual([topics[2]]);
    expect(done!.cards[0]!.topics).toEqual([topics[0], topics[3]]);
    expect(layout!.notes).toEqual([topics[1]]);
  });

  const member = (id: string, patch: Partial<typeof v2ThreadShell> = {}) =>
    scopeThreadShell(env, { ...v2ThreadShell, id: ThreadId.make(id), ...patch });
  const prLink = (
    number: number,
    snapshot: Partial<NonNullable<ReturnType<typeof member>["pullRequests"][number]["snapshot"]>>,
  ): ReturnType<typeof member>["pullRequests"][number] => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "agent",
    linkedAt: earlier,
    stack: null,
    snapshot: {
      state: "open",
      title: "PR",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: earlier,
      ...snapshot,
    },
  });

  it("the refresh key ignores member order", () => {
    const a = member("a");
    const b = member("b", { title: "Other" });
    expect(boardCardsRefreshKey([a, b])).toBe(boardCardsRefreshKey([b, a]));
    const withPrs = member("c");
    const twoPrs = { ...withPrs, pullRequests: [prLink(1, {}), prLink(2, {})] };
    const swapped = { ...withPrs, pullRequests: [prLink(2, {}), prLink(1, {})] };
    expect(boardCardsRefreshKey([twoPrs])).toBe(boardCardsRefreshKey([swapped]));
  });

  it("the refresh key changes with status, pending request, activity, pull request state and membership", () => {
    const base = member("a");
    const keyOf = (patch: Partial<typeof base>) => boardCardsRefreshKey([{ ...base, ...patch }]);
    const baseKey = boardCardsRefreshKey([base]);

    expect(keyOf({ title: "Renamed" })).not.toBe(baseKey);
    expect(keyOf({ settledOverride: "settled" })).not.toBe(baseKey);
    expect(keyOf({ source: { ...base.source, status: "running" } })).not.toBe(baseKey);
    expect(
      keyOf({
        source: {
          ...base.source,
          pendingBackgroundTasks: [{ taskId: "task-1", kind: "command", awaited: true }],
        },
      }),
    ).not.toBe(baseKey);
    const waiting = { taskId: "task-1", kind: "command", awaited: true } as const;
    expect(
      keyOf({
        source: {
          ...base.source,
          pendingBackgroundTasks: [{ ...waiting, needsUserAction: true }],
        },
      }),
    ).not.toBe(keyOf({ source: { ...base.source, pendingBackgroundTasks: [waiting] } }));
    expect(
      keyOf({
        source: {
          ...base.source,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req-1"),
            kind: "command",
            createdAt: v2Now,
          },
        },
      }),
    ).not.toBe(baseKey);
    expect(
      keyOf({
        source: { ...base.source, groupReviewSummary: { status: "ready", text: "Review ready" } },
      }),
    ).not.toBe(baseKey);
    expect(keyOf({ activity: { phase: "implementing", label: "Editing" } })).not.toBe(baseKey);
    expect(keyOf({ activity: { phase: "testing", label: "Testing" } })).not.toBe(
      keyOf({ activity: { phase: "implementing", label: "Editing" } }),
    );
    expect(keyOf({ archivedAt: later })).not.toBe(baseKey);

    const withPr = (snapshot: Parameters<typeof prLink>[1]) =>
      keyOf({ pullRequests: [prLink(7, snapshot)] });
    expect(withPr({})).not.toBe(baseKey);
    expect(withPr({ state: "merged" })).not.toBe(withPr({}));
    expect(withPr({ isDraft: true })).not.toBe(withPr({}));
    expect(withPr({ reviewDecision: "approved" })).not.toBe(withPr({}));
    expect(withPr({ checksState: "failing" })).not.toBe(withPr({}));

    expect(boardCardsRefreshKey([base, member("b")])).not.toBe(baseKey);
    expect(boardCardsRefreshKey([])).not.toBe(baseKey);
  });
});

import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  groupSummaryMember,
  groupSummaryMemberState,
  groupTurnSummary,
  type GroupSummaryMember,
} from "./GroupTurnSummary.ts";

const lead: GroupSummaryMember = {
  threadId: ThreadId.make("lead"),
  title: "Ship groups",
  state: "working",
  settled: false,
  snoozed: false,
  question: null,
  openPullRequests: [],
};
const worker1: GroupSummaryMember = {
  threadId: ThreadId.make("worker-1"),
  title: "Server side",
  state: "working",
  settled: false,
  snoozed: false,
  question: null,
  openPullRequests: [],
};
const worker2: GroupSummaryMember = {
  threadId: ThreadId.make("worker-2"),
  title: "Mobile side",
  state: "needs input",
  settled: true,
  snoozed: false,
  question: null,
  openPullRequests: [],
};

it("renders the lead first and marks the caller", () => {
  expect(
    groupTurnSummary({
      self: worker2.threadId,
      lead,
      workers: [worker1, worker2],
      boardChanges: [],
    }).text,
  ).toBe(`T3 group "Ship groups" (you are a worker):
- Ship groups (lead): working
- Server side: working
- Mobile side (you): needs input, settled
A worker's message to its lead is a note read at the lead's next turn; mode "ask" is a question that starts a turn. Read details with t3_thread_read.`);
  expect(
    groupTurnSummary({ self: lead.threadId, lead, workers: [worker1], boardChanges: [] })
      .text.split("\n")
      .slice(0, 2),
  ).toEqual([`T3 group "Ship groups" (you are the lead):`, "- Ship groups (lead, you): working"]);
});

it("restores all review decisions in a new context and otherwise reports only changed workers", () => {
  const ready = { ...worker1, review: "PR #42 · review ready" };
  const input = { self: lead.threadId, lead, workers: [ready, worker2], boardChanges: [] };
  const first = groupTurnSummary(input);
  const updated = groupTurnSummary({
    ...input,
    previousMembers: first.memberLines,
    workers: [{ ...ready, review: "PR #42 · review accepted" }, worker2],
  });
  expect(first.text).toContain("workerThreadId worker-1");
  expect(first.text).toContain("Mobile side");
  expect(updated.fingerprint).not.toBe(first.fingerprint);
  expect(updated.text).toContain("review accepted");
  expect(updated.text).not.toContain("Mobile side");
  expect(groupTurnSummary(input).text).toBe(first.text);
});

it("lists board changes after the members and fingerprints them", () => {
  const change = (topicId: string, updatedAt: string, title: string, editorTitle: string) => ({
    topicId,
    updatedAt,
    title,
    editorTitle,
  });
  const summary = (boardChanges: Parameters<typeof groupTurnSummary>[0]["boardChanges"]) =>
    groupTurnSummary({ self: worker1.threadId, lead, workers: [worker1], boardChanges });
  const changes = [
    change("api", "2026-11-18T12:00:00.000Z", "API shape", "Ship groups"),
    change("risks", "2026-11-18T11:00:00.000Z", "Risks", "Mobile side"),
  ];

  expect(summary(changes).text).toBe(`T3 group "Ship groups" (you are a worker):
- Ship groups (lead): working
- Server side (you): working
Board updates: "API shape" by Ship groups; "Risks" by Mobile side
Read the board with t3_thread_board.
A worker's message to its lead is a note read at the lead's next turn; mode "ask" is a question that starts a turn. Read details with t3_thread_read.`);
  expect(summary([]).text).not.toContain("Board updates");
  expect(summary([]).text).not.toContain("t3_thread_board");
  expect(summary(changes).fingerprint).not.toBe(summary([]).fingerprint);
  expect(
    summary([{ ...changes[0]!, updatedAt: "2026-11-18T12:30:00.000Z" }, changes[1]!]).fingerprint,
  ).not.toBe(summary(changes).fingerprint);
});

it("keeps the fingerprint stable when only timestamps change", () => {
  const at = (iso: string) => DateTime.makeUnsafe(iso);
  const nowMs = DateTime.toEpochMillis(at("2026-11-18T12:00:00Z"));
  const shell = (stamp: string) => ({
    id: worker1.threadId,
    title: worker1.title,
    status: "completed" as const,
    pendingRuntimeRequest: null,
    settledOverride: null,
    snoozedUntil: at("2026-11-19T00:00:00Z"),
    snoozedAt: at(stamp),
    latestRunCompletedAt: at(stamp),
    pendingGuestMessageCount: 0,
  });
  const fingerprint = (stamp: string) =>
    groupTurnSummary({
      self: worker1.threadId,
      lead,
      workers: [groupSummaryMember(shell(stamp), nowMs)],
      boardChanges: [],
    }).fingerprint;

  expect(groupSummaryMember(shell("2026-11-18T10:00:00Z"), nowMs).snoozed).toBe(true);
  expect(fingerprint("2026-11-18T11:00:00Z")).toBe(fingerprint("2026-11-18T10:00:00Z"));
  expect(
    groupTurnSummary({
      self: worker1.threadId,
      lead,
      workers: [{ ...groupSummaryMember(shell("2026-11-18T10:00:00Z"), nowMs), state: "failed" }],
      boardChanges: [],
    }).fingerprint,
  ).not.toBe(fingerprint("2026-11-18T10:00:00Z"));
});

it.each([
  { status: "idle", pending: null, state: "idle" },
  { status: "preparing", pending: null, state: "working" },
  { status: "queued", pending: null, state: "working" },
  { status: "starting", pending: null, state: "working" },
  { status: "running", pending: null, state: "working" },
  { status: "waiting", pending: null, state: "done" },
  { status: "completed", pending: null, state: "done" },
  { status: "failed", pending: null, state: "failed" },
  { status: "interrupted", pending: null, state: "stopped" },
  { status: "cancelled", pending: null, state: "stopped" },
  { status: "rolled_back", pending: null, state: "stopped" },
  { status: "running", pending: "command", state: "needs input" },
  { status: "running", pending: "permission", state: "needs input" },
  { status: "waiting", pending: "user_input", state: "needs input" },
  { status: "running", pending: "dynamic_tool_call", state: "working" },
] as const)(
  "maps a $status run with a $pending request to $state",
  ({ status, pending, state }) => {
    expect(
      groupSummaryMemberState({
        status,
        pendingRuntimeRequest:
          pending === null
            ? null
            : {
                id: RuntimeRequestId.make("request"),
                kind: pending,
                createdAt: DateTime.makeUnsafe("2026-11-18T12:00:00Z"),
              },
      }),
    ).toBe(state);
  },
);

const shellFor = (
  pullRequests: ReadonlyArray<{ number: number; state: string; source?: string }>,
) => ({
  id: worker1.threadId,
  title: "B",
  status: "completed" as const,
  pendingRuntimeRequest: null,
  settledOverride: null,
  snoozedUntil: null,
  snoozedAt: null,
  latestRunCompletedAt: null,
  pendingGuestMessageCount: 0,
  pullRequests: pullRequests.map(
    (pr) =>
      ({
        number: pr.number,
        source: pr.source ?? "agent",
        snapshot: { state: pr.state },
      }) as unknown as NonNullable<
        Parameters<typeof groupSummaryMember>[0]["pullRequests"]
      >[number],
  ),
});
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-18T12:00:00Z"));
const memberB = (
  pullRequests: Parameters<typeof shellFor>[0] = [],
  question?: Parameters<typeof groupSummaryMember>[2],
) => ({ ...groupSummaryMember(shellFor(pullRequests), NOW, question), title: "B" });
const render = (self: ThreadId, worker: GroupSummaryMember) =>
  groupTurnSummary({ self, lead, workers: [worker], boardChanges: [] });
const CLOSING = "A worker's message to its lead is a note";
const ASK_LINE =
  "Ask the user all open questions above in one message, then answer each worker with t3_thread_send.";

it("renders a worker's question to its lead for the lead and for a worker", () => {
  const worker = memberB([], { askedOf: "lead", text: "Which base branch?" });
  expect(render(lead.threadId, worker).text.split("\n")).toContain(
    '- B: needs input, asks you: "Which base branch?"',
  );
  expect(render(worker1.threadId, worker).text.split("\n")).toContain(
    '- B (you): needs input, asks the lead: "Which base branch?"',
  );
  expect(render(worker2.threadId, worker).text.split("\n")).toContain(
    '- B: needs input, asks the lead: "Which base branch?"',
  );
});

it("renders a question asked of the user", () => {
  const worker = memberB([], { askedOf: "user", text: "Deploy to prod?" });
  expect(render(lead.threadId, worker).text.split("\n")).toContain(
    '- B: needs input, asks the user: "Deploy to prod?"',
  );
});

it("keeps a working worker's state beside its question and drops a settled worker's", () => {
  const asked = { askedOf: "lead", text: "Which base branch?" } as const;
  const working = {
    ...groupSummaryMember({ ...shellFor([]), status: "running" }, NOW, asked),
    title: "B",
  };
  expect(render(lead.threadId, working).text.split("\n")).toContain(
    '- B: working, asks you: "Which base branch?"',
  );
  expect(groupSummaryMember({ ...shellFor([]), status: "failed" }, NOW, asked).question).toBeNull();
  const settled = {
    ...groupSummaryMember({ ...shellFor([]), settledOverride: "settled" }, NOW, asked),
    title: "B",
  };
  expect(settled.question).toBeNull();
  expect(render(lead.threadId, settled).text).not.toContain(ASK_LINE);
  const toUser = memberB([], { askedOf: "user", text: "Deploy to prod?" });
  expect(render(lead.threadId, toUser).text).not.toContain(ASK_LINE);
});

it("renders open pull requests on a finished worker", () => {
  const lines = (worker: GroupSummaryMember) => render(lead.threadId, worker).text.split("\n");
  expect(lines(memberB([{ number: 12, state: "open" }]))).toContain("- B: done, PR #12 open");
  expect(
    lines(
      memberB([
        { number: 15, state: "open" },
        { number: 12, state: "open" },
        { number: 9, state: "merged" },
        { number: 3, state: "open", source: "stack-dismissed" },
      ]),
    ),
  ).toContain("- B: done, PRs #12, #15 open");
  expect(lines(memberB([{ number: 12, state: "merged" }]))).toContain("- B: done");
});

it("names open pull requests whatever the worker's state", () => {
  const line = (status: "running" | "failed" | "interrupted") =>
    render(lead.threadId, {
      ...groupSummaryMember({ ...shellFor([{ number: 12, state: "open" }]), status }, NOW),
      title: "B",
    }).text.split("\n");
  expect(line("running")).toContain("- B: working, PR #12 open");
  expect(line("failed")).toContain("- B: failed, PR #12 open");
  expect(line("interrupted")).toContain("- B: stopped, PR #12 open");
});

it("the lead sees when a worker's background wait needs the user", () => {
  const task = { taskId: "task-1", kind: "command", awaited: true } as const;
  const summary = (needsUserAction: boolean) =>
    render(
      lead.threadId,
      groupSummaryMember(
        {
          ...shellFor([]),
          pendingBackgroundTasks: [needsUserAction ? { ...task, needsUserAction: true } : task],
        },
        NOW,
      ),
    );
  const waiting = summary(true);
  const working = summary(false);
  expect(waiting.text).toContain("- B: needs input");
  expect(working.text).toContain("- B: working");
  expect(waiting.fingerprint).not.toBe(working.fingerprint);
});

it("a worker held by background work is working, as on the board", () => {
  const held = (awaited: boolean) => ({
    ...shellFor([]),
    pendingBackgroundTasks: [
      awaited
        ? { taskId: "task-1", kind: "command" as const, awaited: true as const }
        : { taskId: "task-1", kind: "command" as const },
    ],
  });
  const asked = { askedOf: "lead", text: "Which base branch?" } as const;
  const line = (awaited: boolean) =>
    render(lead.threadId, {
      ...groupSummaryMember(held(awaited), NOW, asked),
      title: "B",
    }).text.split("\n");
  expect(groupSummaryMember(held(true), NOW).state).toBe("working");
  expect(line(true)).toContain('- B: working, asks you: "Which base branch?"');
  expect(groupSummaryMember(held(false), NOW).state).toBe("done");
  expect(line(false)).toContain('- B: needs input, asks you: "Which base branch?"');
});

it("tells the lead to ask open questions in one message", () => {
  const asked = memberB([], { askedOf: "lead", text: "Which base branch?" });
  const forLead = render(lead.threadId, asked).text.split("\n");
  expect(forLead[forLead.indexOf(ASK_LINE) + 1]?.startsWith(CLOSING)).toBe(true);
  expect(render(worker1.threadId, asked).text).not.toContain(ASK_LINE);
  expect(render(lead.threadId, memberB()).text).not.toContain(ASK_LINE);
});

it("the fingerprint changes with a question and with a pull request closing", () => {
  const fingerprint = (worker: GroupSummaryMember) => render(lead.threadId, worker).fingerprint;
  const open = memberB([{ number: 12, state: "open" }]);
  expect(fingerprint(open)).not.toBe(fingerprint(memberB([{ number: 12, state: "merged" }])));
  const base = fingerprint(memberB());
  const toLead = fingerprint(memberB([], { askedOf: "lead", text: "Which?" }));
  expect(toLead).not.toBe(base);
  expect(toLead).not.toBe(fingerprint(memberB([], { askedOf: "user", text: "Which?" })));
  expect(toLead).not.toBe(fingerprint(memberB([], { askedOf: "lead", text: "Where?" })));
});

it("cuts a long question to 200 characters", () => {
  const long = memberB([], { askedOf: "user", text: `  ${"a".repeat(300)}\n\n b  ` });
  expect(long.question?.text).toBe(`${"a".repeat(199)}…`);
  expect(memberB([], { askedOf: "user", text: " Which \n  base\tbranch? " }).question?.text).toBe(
    "Which base branch?",
  );
  expect(memberB([], { askedOf: "user", text: "a".repeat(200) }).question?.text).toBe(
    "a".repeat(200),
  );
  const blank = memberB([], { askedOf: "user", text: " \n " });
  expect(blank.question).toBeNull();
  expect(blank.state).toBe("done");
});

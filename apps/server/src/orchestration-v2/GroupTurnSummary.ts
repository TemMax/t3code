import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { isSnoozed } from "./ProjectionStore.ts";

export type GroupSummaryState = "working" | "needs input" | "done" | "failed" | "stopped" | "idle";

export interface GroupSummaryMember {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly state: GroupSummaryState;
  readonly settled: boolean;
  readonly snoozed: boolean;
  readonly question: { readonly askedOf: "user" | "lead"; readonly text: string } | null;
  readonly openPullRequests: ReadonlyArray<number>;
}

const QUESTION_TEXT_LIMIT = 200;

const NEEDS_INPUT_REQUEST_KINDS: ReadonlySet<string> = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
  "user_input",
]);

export function groupSummaryMemberState(
  thread: Pick<OrchestrationV2ThreadShell, "status" | "pendingRuntimeRequest">,
): GroupSummaryState {
  if (
    thread.pendingRuntimeRequest !== null &&
    NEEDS_INPUT_REQUEST_KINDS.has(thread.pendingRuntimeRequest.kind)
  ) {
    return "needs input";
  }
  switch (thread.status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
      return "working";
    case "waiting":
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "stopped";
    case "idle":
      return "idle";
  }
}

export function groupMemberWorkState(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >,
): GroupSummaryState {
  const tasks = thread.pendingBackgroundTasks ?? [];
  if (backgroundWorkNeedsUserAction(tasks)) return "needs input";
  const state = groupSummaryMemberState(thread);
  // A finished turn that left a command or subagent running is still at work, as in the sidebar.
  return state === "done" && backgroundWorkHoldsCompletion(tasks) ? "working" : state;
}

export function groupSummaryMember(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "title"
    | "status"
    | "pendingRuntimeRequest"
    | "pendingBackgroundTasks"
    | "settledOverride"
    | "snoozedUntil"
    | "snoozedAt"
    | "latestRunCompletedAt"
    | "pendingGuestMessageCount"
    | "pullRequests"
  >,
  nowMs: number,
  asked?: { readonly askedOf: "user" | "lead"; readonly text: string },
): GroupSummaryMember {
  const collapsed = asked?.text.replace(/\s+/g, " ").trim() ?? "";
  const ownState = groupMemberWorkState(thread);
  const settled = thread.settledOverride === "settled";
  // A settled worker's question is closed; a failed one did not stop to ask its lead.
  const question =
    asked === undefined ||
    collapsed === "" ||
    settled ||
    (asked.askedOf === "lead" && ownState === "failed")
      ? null
      : {
          askedOf: asked.askedOf,
          text:
            collapsed.length > QUESTION_TEXT_LIMIT
              ? `${collapsed.slice(0, QUESTION_TEXT_LIMIT - 1)}…`
              : collapsed,
        };
  return {
    threadId: thread.id,
    title: thread.title,
    // The lead turn a question starts runs while its worker is still writing its closing line.
    state: question === null || ownState === "working" ? ownState : "needs input",
    settled,
    snoozed: isSnoozed(thread, nowMs),
    question,
    openPullRequests: (thread.pullRequests ?? [])
      .filter((link) => link.source !== "stack-dismissed" && link.snapshot?.state === "open")
      .map((link) => link.number)
      .toSorted((a, b) => a - b),
  };
}

export interface GroupBoardChange {
  readonly topicId: string;
  readonly updatedAt: string;
  readonly title: string;
  readonly editorTitle: string;
}

export function groupTurnSummary(input: {
  readonly self: ThreadId;
  readonly lead: GroupSummaryMember;
  readonly workers: ReadonlyArray<GroupSummaryMember>;
  readonly boardChanges: ReadonlyArray<GroupBoardChange>;
}): { readonly text: string; readonly fingerprint: string } {
  const { self, lead, workers, boardChanges } = input;
  const isLead = lead.threadId === self;
  const line = (member: GroupSummaryMember, marks: ReadonlyArray<string>) => {
    const label = marks.length === 0 ? "" : ` (${marks.join(", ")})`;
    const ask =
      member.question === null
        ? ""
        : `, asks ${
            member.question.askedOf === "user" ? "the user" : isLead ? "you" : "the lead"
          }: "${member.question.text}"`;
    const pullRequests =
      member.openPullRequests.length === 0
        ? ""
        : `, ${member.openPullRequests.length === 1 ? "PR" : "PRs"} ${member.openPullRequests
            .map((number) => `#${number}`)
            .join(", ")} open`;
    const flags = [member.settled ? ", settled" : "", member.snoozed ? ", snoozed" : ""].join("");
    return `- ${member.title}${label}: ${member.state}${ask}${pullRequests}${flags}`;
  };
  const you = (member: GroupSummaryMember) => (member.threadId === self ? ["you"] : []);
  const text = [
    `T3 group "${lead.title}" (you are ${isLead ? "the lead" : "a worker"}):`,
    line(lead, ["lead", ...you(lead)]),
    ...workers.map((worker) => line(worker, you(worker))),
    ...(boardChanges.length === 0
      ? []
      : [
          `Board updates: ${boardChanges
            .map((change) => `"${change.title}" by ${change.editorTitle}`)
            .join("; ")}`,
          "Read the board with t3_thread_board.",
        ]),
    // The user answers a worker's own request in that worker's thread; a message cannot.
    ...(isLead && workers.some((worker) => worker.question?.askedOf === "lead")
      ? [
          "Ask the user all open questions above in one message, then answer each worker with t3_thread_send.",
        ]
      : []),
    "A worker's message to its lead is a note read at the lead's next turn; mode \"ask\" is a question that starts a turn. Read details with t3_thread_read.",
  ].join("\n");
  const fingerprint = JSON.stringify([
    self,
    ...[lead, ...workers].map((member) => [
      member.threadId,
      member.title,
      member.state,
      member.settled,
      member.snoozed,
      member.question?.askedOf ?? null,
      member.question?.text ?? null,
      member.openPullRequests,
    ]),
    ...boardChanges.map((change) => [change.topicId, change.updatedAt]),
  ]);
  return { text, fingerprint };
}

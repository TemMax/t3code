import {
  BOARD_CARD_BRIEF_MAX,
  type OrchestrationV2BoardCard,
  type OrchestrationV2BoardCardStage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { groupSummaryMemberState, type GroupSummaryState } from "./GroupTurnSummary.ts";

const STAGE_BY_STATE: Record<GroupSummaryState, OrchestrationV2BoardCardStage> = {
  "needs input": "needs_you",
  failed: "needs_you",
  working: "in_progress",
  idle: "in_progress",
  done: "done",
  stopped: "done",
};

export function boardCardStage(state: GroupSummaryState): OrchestrationV2BoardCardStage {
  return STAGE_BY_STATE[state];
}

export function boardCardBrief(text: string | null): string | null {
  const trimmed = text?.trim() ?? "";
  if (trimmed.length === 0) return null;
  if (trimmed.length <= BOARD_CARD_BRIEF_MAX) return trimmed;
  return `${trimmed.slice(0, BOARD_CARD_BRIEF_MAX - 1)}…`;
}

export function boardCardOf(input: {
  readonly shell: OrchestrationV2ThreadShell;
  readonly firstUserMessageText: string | null;
}): OrchestrationV2BoardCard {
  const { shell } = input;
  const turnState = groupSummaryMemberState(shell);
  // A finished turn that left a command or subagent running is still at work, as in the sidebar.
  const summaryState =
    turnState === "done" && backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
      ? "working"
      : turnState;
  const state = summaryState === "needs input" ? "needs_input" : summaryState;
  return {
    threadId: shell.id,
    title: shell.title,
    brief: boardCardBrief(input.firstUserMessageText),
    stage: boardCardStage(summaryState),
    state,
    activity:
      shell.activity == null ? null : { phase: shell.activity.phase, label: shell.activity.label },
    pendingRequestKind:
      state === "needs_input" ? (shell.pendingRuntimeRequest?.kind ?? null) : null,
    pullRequests: (shell.pullRequests ?? [])
      .filter((link) => link.source !== "stack-dismissed")
      .map((link) => ({
        number: link.number,
        url: link.url,
        state: link.snapshot?.state ?? null,
        isDraft: link.snapshot?.isDraft ?? false,
        reviewDecision: link.snapshot?.reviewDecision ?? null,
        checksState: link.snapshot?.checksState ?? null,
      })),
    archived: shell.archivedAt !== null,
  };
}

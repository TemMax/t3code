import {
  BOARD_CARD_BRIEF_MAX,
  BOARD_CARD_QUESTION_MAX,
  type OrchestrationV2BoardCard,
  type OrchestrationV2BoardCardQuestion,
  type OrchestrationV2BoardCardStage,
  type OrchestrationV2BoardCardState,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

import { groupMemberWorkState } from "./GroupTurnSummary.ts";
import type { GroupMemberQuestion } from "./ProjectionStore.ts";

export function boardCardStage(input: {
  readonly state: OrchestrationV2BoardCardState;
  readonly settled: boolean;
  readonly archived: boolean;
  readonly hasOpenPullRequest: boolean;
  readonly reviewPending?: boolean;
  readonly waitsOnLeadOnly: boolean;
}): OrchestrationV2BoardCardStage {
  if (input.settled || input.archived) return "done";
  switch (input.state) {
    case "needs_input":
      return input.waitsOnLeadOnly ? "in_progress" : "needs_you";
    case "failed":
    case "stopped":
      return "needs_you";
    case "working":
    case "idle":
      return "in_progress";
    case "done":
      return input.hasOpenPullRequest || input.reviewPending ? "in_progress" : "done";
  }
}

export function boardCardBrief(text: string | null): string | null {
  const trimmed = text?.trim() ?? "";
  if (trimmed.length === 0) return null;
  if (trimmed.length <= BOARD_CARD_BRIEF_MAX) return trimmed;
  return `${trimmed.slice(0, BOARD_CARD_BRIEF_MAX - 1)}…`;
}

export function boardCardQuestion(
  question: Pick<GroupMemberQuestion, "askedOf" | "text"> | null | undefined,
): OrchestrationV2BoardCardQuestion | null {
  const text = question?.text.trim() ?? "";
  if (question == null || text.length === 0) return null;
  return {
    askedOf: question.askedOf,
    text:
      text.length <= BOARD_CARD_QUESTION_MAX
        ? text
        : `${text.slice(0, BOARD_CARD_QUESTION_MAX - 1)}…`,
  };
}

export function boardCardOf(input: {
  readonly shell: OrchestrationV2ThreadShell;
  readonly firstUserMessageText: string | null;
  readonly question?: Pick<GroupMemberQuestion, "askedOf" | "text"> | null;
}): OrchestrationV2BoardCard {
  const { shell } = input;
  const summaryState = groupMemberWorkState(shell);
  const settled = shell.settledOverride === "settled";
  // A settled worker's question is closed; one still working or failed did not stop to ask its lead.
  const question =
    settled ||
    shell.archivedAt !== null ||
    (input.question?.askedOf === "lead" &&
      (summaryState === "working" || summaryState === "failed"))
      ? null
      : boardCardQuestion(input.question);
  const state: OrchestrationV2BoardCardState =
    question !== null || summaryState === "needs input" ? "needs_input" : summaryState;
  const pullRequests = (shell.pullRequests ?? [])
    .filter((link) => link.source !== "stack-dismissed")
    .map((link) => ({
      number: link.number,
      url: link.url,
      state: link.snapshot?.state ?? null,
      isDraft: link.snapshot?.isDraft ?? false,
      reviewDecision: link.snapshot?.reviewDecision ?? null,
      checksState: link.snapshot?.checksState ?? null,
    }));
  const archived = shell.archivedAt !== null;
  return {
    threadId: shell.id,
    title: shell.title,
    brief: shell.groupReviewSummary
      ? boardCardBrief(
          [shell.groupReviewSummary.text, input.firstUserMessageText].filter(Boolean).join("\n"),
        )
      : boardCardBrief(input.firstUserMessageText),
    stage: boardCardStage({
      state,
      settled,
      archived,
      hasOpenPullRequest: pullRequests.some((pullRequest) => pullRequest.state === "open"),
      reviewPending:
        shell.groupReviewSummary !== undefined &&
        !["accepted", "merged"].includes(shell.groupReviewSummary.status),
      // The lead answers it; a request to the user in the worker's own thread still needs them.
      waitsOnLeadOnly: question?.askedOf === "lead" && summaryState !== "needs input",
    }),
    state,
    activity:
      shell.activity == null ? null : { phase: shell.activity.phase, label: shell.activity.label },
    pendingRequestKind:
      state === "needs_input" ? (shell.pendingRuntimeRequest?.kind ?? null) : null,
    pullRequests,
    archived,
    question,
  };
}

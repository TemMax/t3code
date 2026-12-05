import { msg } from "gt-react";
import { resolveBoardLeadKey, topicUpdatedSince } from "@t3tools/client-runtime/state/thread-board";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadGroupCandidate } from "@t3tools/client-runtime/state/thread-groups";
import type {
  EnvironmentId,
  OrchestrationV2BoardCard,
  OrchestrationV2BoardCardPullRequest,
  OrchestrationV2BoardTopic,
  ThreadId,
} from "@t3tools/contracts";

import { m, type MessageResolver } from "~/i18n/messages";

export type BoardTopicInput = Pick<OrchestrationV2BoardTopic, "editCount" | "updatedAt"> & {
  readonly authorInGroup: boolean;
};

export interface BoardTopicPresentation {
  readonly editedLabel: string | null;
  readonly updated: boolean;
  readonly authorLeft: boolean;
}

export function presentBoardTopic(
  topic: BoardTopicInput,
  viewedAt: string | null,
  resolve: MessageResolver = m,
): BoardTopicPresentation {
  return {
    editedLabel:
      topic.editCount > 0
        ? resolve(
            msg("{count, plural, one {edited {count} time} other {edited {count} times}}", {
              count: topic.editCount,
            }),
          )
        : null,
    updated: topicUpdatedSince(topic, viewedAt),
    authorLeft: !topic.authorInGroup,
  };
}

export function resolveBoardLeadShell<T extends ThreadGroupCandidate>(
  shells: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): T | null {
  const leadKey = resolveBoardLeadKey(shells, environmentId, threadId);
  if (leadKey === null) return null;
  return (
    shells.find(
      (shell) => scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)) === leadKey,
    ) ?? null
  );
}

export function threadHasBoard(
  shells: ReadonlyArray<ThreadGroupCandidate>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): boolean {
  return resolveBoardLeadKey(shells, environmentId, threadId) !== null;
}

/** Changes when a topic is added or edited; a removal alone does not warrant a new visit. */
export function boardVisitKey(topics: ReadonlyArray<Pick<OrchestrationV2BoardTopic, "updatedAt">>) {
  let latest = 0;
  for (const topic of topics) latest = Math.max(latest, Date.parse(topic.updatedAt) || 0);
  return `${topics.length}:${latest}`;
}

export const BOARD_BRIEF_CLAMP_CHARS = 140;

const CARD_STATE_DOT = {
  working: "bg-sky-500 dark:bg-sky-300/80",
  needs_input: "bg-indigo-500 dark:bg-indigo-300/90",
  done: "bg-emerald-500 dark:bg-emerald-300/90",
  failed: "bg-red-500 dark:bg-red-300/90",
  stopped: "bg-muted-foreground",
  idle: "bg-muted-foreground/40",
} satisfies Record<OrchestrationV2BoardCard["state"], string>;

export interface BoardCardPresentation {
  readonly stateLabel: string;
  readonly dotClass: string;
  readonly pulse: boolean;
  readonly pendingLabel: string | null;
  readonly questionText: string | null;
}

export function presentBoardCard(
  card: Pick<OrchestrationV2BoardCard, "state" | "pendingRequestKind" | "question">,
  resolve: MessageResolver = m,
): BoardCardPresentation {
  const stateLabel = {
    working: resolve(msg("Working", { $context: "board card state" })),
    needs_input: resolve(msg("Needs input", { $context: "board card state" })),
    done: resolve(msg("Done", { $context: "board card state" })),
    failed: resolve(msg("Failed", { $context: "board card state" })),
    stopped: resolve(msg("Stopped", { $context: "board card state" })),
    idle: resolve(msg("Not started", { $context: "board card state" })),
  }[card.state];
  // A worker's question is the lead's to answer, so the card names the lead, not the user.
  const waitsOnLead =
    card.state === "needs_input" &&
    card.question?.askedOf === "lead" &&
    card.pendingRequestKind === null;
  return {
    stateLabel: waitsOnLead
      ? resolve(
          msg("Waiting on lead", {
            $context: "board card state: a worker agent waits for its group lead's answer",
          }),
        )
      : stateLabel,
    dotClass: CARD_STATE_DOT[card.state],
    pulse: card.state === "working",
    pendingLabel:
      presentPendingRequest(card.pendingRequestKind, resolve) ??
      (card.question && !waitsOnLead
        ? resolve(msg("waiting for an answer", { $context: "board card, agent waits on a reply" }))
        : null),
    questionText: card.question?.text ?? null,
  };
}

export function presentPendingRequest(
  kind: OrchestrationV2BoardCard["pendingRequestKind"],
  resolve: MessageResolver = m,
): string | null {
  if (kind === null) return null;
  const approval =
    kind === "command" || kind === "file-read" || kind === "file-change" || kind === "permission";
  return approval
    ? resolve(msg("waiting for approval", { $context: "board card, agent waits on a permission" }))
    : resolve(msg("waiting for an answer", { $context: "board card, agent waits on a reply" }));
}

/** One word for a pull request: lifecycle first, then draft, review, checks; open when nothing else. */
export function presentPullRequestWord(
  pullRequest: Pick<
    OrchestrationV2BoardCardPullRequest,
    "state" | "isDraft" | "reviewDecision" | "checksState"
  >,
  resolve: MessageResolver = m,
): string | null {
  if (pullRequest.state === null) return null;
  if (pullRequest.state === "merged")
    return resolve(msg("merged", { $context: "pull request state on a board card" }));
  if (pullRequest.state === "closed")
    return resolve(msg("closed", { $context: "pull request state on a board card" }));
  if (pullRequest.isDraft)
    return resolve(msg("draft", { $context: "pull request state on a board card" }));
  if (pullRequest.reviewDecision === "changes-requested")
    return resolve(msg("changes requested", { $context: "pull request state on a board card" }));
  if (pullRequest.reviewDecision === "approved")
    return resolve(msg("approved", { $context: "pull request state on a board card" }));
  if (pullRequest.checksState === "failing")
    return resolve(msg("checks failing", { $context: "pull request state on a board card" }));
  if (pullRequest.checksState === "pending")
    return resolve(msg("checks running", { $context: "pull request state on a board card" }));
  return resolve(msg("open", { $context: "pull request state on a board card" }));
}

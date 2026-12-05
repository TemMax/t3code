import { resolveThreadGroupFor } from "@t3tools/client-runtime/state/thread-groups";
import { topicUpdatedSince } from "@t3tools/client-runtime/state/thread-board";
import type {
  EnvironmentId,
  OrchestrationV2BoardCard,
  OrchestrationV2BoardTopic,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface BoardTopicPresentation {
  readonly editedLabel: string | null;
  readonly updated: boolean;
  readonly authorLeft: boolean;
}

export function presentBoardTopic(
  topic: Pick<OrchestrationV2BoardTopic, "editCount" | "updatedAt"> & {
    readonly authorInGroup: boolean;
  },
  viewedAt: string | null,
  resolve: MessageResolver = m,
): BoardTopicPresentation {
  return {
    editedLabel:
      topic.editCount === 0
        ? null
        : resolve(
            msg("{count, plural, one {edited {count} time} other {edited {count} times}}", {
              count: topic.editCount,
            }),
          ),
    updated: topicUpdatedSince(topic, viewedAt),
    authorLeft: !topic.authorInGroup,
  };
}

/** The group lead's shell for a lead or a worker; null when the thread is not in a group. */
export function resolveBoardLeadShell<
  T extends Parameters<typeof resolveThreadGroupFor>[0][number],
>(shells: ReadonlyArray<T>, environmentId: EnvironmentId, threadId: ThreadId): T | null {
  return resolveThreadGroupFor(shells, environmentId, threadId)?.parent ?? null;
}

/** A worker's question is the lead's to answer, so the card names the lead, not the user. */
export function boardCardWaitsOnLead(
  card: Pick<OrchestrationV2BoardCard, "state" | "pendingRequestKind" | "question">,
): boolean {
  return (
    card.state === "needs_input" &&
    card.question?.askedOf === "lead" &&
    card.pendingRequestKind === null
  );
}

export function presentBoardCardState(
  state: OrchestrationV2BoardCard["state"],
  resolve: MessageResolver = m,
  waitsOnLead = false,
): string {
  if (waitsOnLead) {
    return resolve(
      msg("Waiting on lead", {
        $context: "board card state: a worker agent waits for its group lead's answer",
      }),
    );
  }
  switch (state) {
    case "working":
      return resolve(msg("Working", { $context: "board card state" }));
    case "needs_input":
      return resolve(msg("Needs input", { $context: "board card state" }));
    case "done":
      return resolve(msg("Done", { $context: "board card state" }));
    case "failed":
      return resolve(msg("Failed", { $context: "board card state" }));
    case "stopped":
      return resolve(msg("Stopped", { $context: "board card state" }));
    case "idle":
      return resolve(msg("Not started", { $context: "board card state" }));
  }
}

export function presentBoardCardPending(
  kind: OrchestrationV2BoardCard["pendingRequestKind"],
  resolve: MessageResolver = m,
  hasQuestion = false,
): string | null {
  if (kind === null) return hasQuestion ? resolve(msg("waiting for an answer")) : null;
  switch (kind) {
    case "command":
    case "file-read":
    case "file-change":
    case "permission":
      return resolve(msg("waiting for approval"));
    default:
      return resolve(msg("waiting for an answer"));
  }
}

export function presentBoardCardQuestion(
  card: Pick<OrchestrationV2BoardCard, "question">,
): string | null {
  return card.question?.text ?? null;
}

export function presentBoardCardPullRequest(
  pullRequest: Pick<
    OrchestrationV2BoardCard["pullRequests"][number],
    "state" | "isDraft" | "reviewDecision" | "checksState"
  >,
  resolve: MessageResolver = m,
): string | null {
  if (pullRequest.state === null) return null;
  if (pullRequest.state === "merged") return resolve(msg("merged", { $context: "pull request" }));
  if (pullRequest.state === "closed") return resolve(msg("closed", { $context: "pull request" }));
  if (pullRequest.isDraft) return resolve(msg("draft", { $context: "pull request" }));
  if (pullRequest.reviewDecision === "changes-requested") return resolve(msg("changes requested"));
  if (pullRequest.reviewDecision === "approved") return resolve(msg("approved"));
  if (pullRequest.checksState === "failing") return resolve(msg("checks failing"));
  if (pullRequest.checksState === "pending") return resolve(msg("checks running"));
  return resolve(msg("open", { $context: "pull request" }));
}

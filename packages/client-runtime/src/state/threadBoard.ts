import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2BoardCard,
  OrchestrationV2BoardCardStage,
  OrchestrationV2BoardTopic,
} from "@t3tools/contracts/orchestrationV2";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { resolveThreadGroupFor, type ThreadGroupCandidate } from "./threadGroups.ts";

export interface BoardLeadShell {
  readonly boardTopicCount?: number;
  readonly boardUpdatedAt?: string | null;
  readonly boardViewedAt?: string | null;
}

// IsoDateTime is a plain string on the wire, so compare instants rather than text.
const isAfter = (a: string, b: string) => Date.parse(a) > Date.parse(b);

export function resolveBoardLeadKey<T extends ThreadGroupCandidate>(
  shells: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string | null {
  const group = resolveThreadGroupFor(shells, environmentId, threadId);
  return group === null ? null : scopedThreadKey(scopeThreadRef(environmentId, group.parent.id));
}

export function boardHasUpdates(leadShell: BoardLeadShell): boolean {
  const updatedAt = leadShell.boardUpdatedAt ?? null;
  const viewedAt = leadShell.boardViewedAt ?? null;
  if (updatedAt === null) return false;
  if (viewedAt === null) return (leadShell.boardTopicCount ?? 0) > 0;
  return isAfter(updatedAt, viewedAt);
}

export function topicUpdatedSince(
  topic: Pick<OrchestrationV2BoardTopic, "updatedAt">,
  viewedAt: string | null,
): boolean {
  return viewedAt === null || isAfter(topic.updatedAt, viewedAt);
}

export const BOARD_STAGE_ORDER = ["needs_you", "in_progress", "done"] as const;

export function layoutBoard<T extends { readonly authorThreadId: ThreadId }>(board: {
  readonly topics: ReadonlyArray<T>;
  readonly cards?: ReadonlyArray<OrchestrationV2BoardCard> | undefined;
}): {
  readonly stages: ReadonlyArray<{
    readonly stage: OrchestrationV2BoardCardStage;
    readonly cards: ReadonlyArray<{
      readonly card: OrchestrationV2BoardCard;
      readonly topics: ReadonlyArray<T>;
    }>;
  }>;
  readonly notes: ReadonlyArray<T>;
} | null {
  const { cards } = board;
  if (cards === undefined) return null;
  const topicsByCard = new Map<ThreadId, T[]>(cards.map((card) => [card.threadId, []]));
  const notes: T[] = [];
  for (const topic of board.topics) {
    const onCard = topicsByCard.get(topic.authorThreadId);
    if (onCard === undefined) notes.push(topic);
    else onCard.push(topic);
  }
  return {
    stages: BOARD_STAGE_ORDER.map((stage) => ({
      stage,
      cards: cards
        .filter((card) => card.stage === stage)
        .map((card) => ({ card, topics: topicsByCard.get(card.threadId) ?? [] })),
    })),
    notes,
  };
}

// Takes the shell the apps hold: status and the pending request live on `source`.
export function boardCardsRefreshKey(
  members: ReadonlyArray<{
    readonly id: ThreadId;
    readonly title: string;
    readonly source: {
      readonly status: string;
      readonly pendingRuntimeRequest?: { readonly id: string } | null | undefined;
      readonly groupReviewSummary?: { readonly text: string } | undefined;
      readonly pendingBackgroundTasks?:
        | ReadonlyArray<{
            readonly taskId: string;
            readonly awaited?: boolean | undefined;
            readonly needsUserAction?: boolean | undefined;
          }>
        | undefined;
    };
    readonly activity?: { readonly phase: string; readonly label: string } | null | undefined;
    readonly pullRequests?:
      | ReadonlyArray<{
          readonly number: number;
          readonly snapshot: {
            readonly state: string;
            readonly isDraft: boolean;
            readonly reviewDecision?: string | null | undefined;
            readonly checksState?: string | null | undefined;
          } | null;
        }>
      | undefined;
    readonly archivedAt?: unknown;
    readonly settledOverride?: string | null | undefined;
  }>,
): string {
  return JSON.stringify(
    members
      .map((member) => [
        member.id,
        member.title,
        member.source.status,
        member.source.pendingRuntimeRequest?.id ?? null,
        member.source.groupReviewSummary?.text ?? null,
        (member.source.pendingBackgroundTasks ?? []).map((task) => [
          task.taskId,
          task.awaited === true,
          task.needsUserAction === true,
        ]),
        member.activity?.phase ?? null,
        member.activity?.label ?? null,
        (member.pullRequests ?? [])
          .map((pr) => [
            pr.number,
            pr.snapshot?.state ?? null,
            pr.snapshot?.isDraft ?? null,
            pr.snapshot?.reviewDecision ?? null,
            pr.snapshot?.checksState ?? null,
          ])
          .sort((a, b) => (a[0] as number) - (b[0] as number)),
        member.archivedAt ?? null,
        member.settledOverride ?? null,
      ])
      .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0)),
  );
}

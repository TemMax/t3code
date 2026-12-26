import { MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  TEAM_FLOW_APPROVAL_REASON,
  teamFlowApprovalRequestId,
} from "@t3tools/contracts/orchestrationV2";
import { type TeamFlowTransition, teamFlowProgress } from "@t3tools/shared/teamFlowRuntime";
import type * as DateTime from "effect/DateTime";

type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;
type Event = Omit<OrchestrationV2DomainEvent, "id">;

const answerId = (runId: string) => `team-flow:${runId}:answer`;
const noticeId = (runId: string) => `team-flow:${runId}:notice`;
const approvalItemId = (runId: string, key: string) => `team-flow:${runId}:approval:${key}`;

/**
 * The events one applied team flow input writes on its parent thread: the run's new state, the
 * approvals that open or close, why it paused itself, and at the end its answer or why it stopped.
 */
export function teamFlowRunEvents(input: {
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
  readonly attempt: OrchestrationV2RunAttempt | undefined;
  readonly transition: TeamFlowTransition;
  /** The run's pending approval requests. */
  readonly requests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly approvalItems: ReadonlyArray<ApprovalItem>;
  readonly nextOrdinal: number;
  readonly now: DateTime.Utc;
}): ReadonlyArray<Event> {
  const { run, rootNode, attempt, transition, now } = input;
  const nodeId = rootNode?.id ?? run.rootNodeId;
  const base = {
    threadId: run.threadId,
    runId: run.id,
    ...(nodeId === null ? {} : { nodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  let ordinal = input.nextOrdinal;
  const itemBase = (id: string) => ({
    id: TurnItemId.make(id),
    threadId: run.threadId,
    runId: run.id,
    nodeId,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: ordinal++,
    startedAt: now,
    updatedAt: now,
  });
  const events: Event[] = [];
  if (nodeId !== null) {
    for (const opened of transition.opened) {
      const requestId = teamFlowApprovalRequestId(run.id, opened.key);
      events.push({
        ...base,
        type: "runtime-request.updated",
        nodeId,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "permission",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: TEAM_FLOW_APPROVAL_REASON },
          createdAt: now,
          resolvedAt: null,
        },
      });
      events.push({
        ...base,
        type: "turn-item.updated",
        payload: {
          ...itemBase(approvalItemId(run.id, opened.key)),
          status: "waiting",
          title: opened.nodeName,
          completedAt: null,
          type: "approval_request",
          requestId,
          requestKind: "permission",
          prompt: opened.question,
        },
      });
    }
  }
  for (const closed of transition.closed) {
    const requestId = teamFlowApprovalRequestId(run.id, closed.key);
    const request = input.requests.find((candidate) => candidate.id === requestId);
    if (request !== undefined && request.status === "pending") {
      events.push({
        ...base,
        type: "runtime-request.updated",
        nodeId: request.nodeId,
        payload: {
          ...request,
          status: closed.outcome === "cancelled" ? "cancelled" : "resolved",
          resolvedAt: now,
          ...(closed.outcome === "cancelled"
            ? {}
            : { decision: closed.outcome === "accepted" ? "accept" : "decline" }),
        },
      });
    }
    const item = input.approvalItems.find((candidate) => candidate.requestId === requestId);
    if (item !== undefined && item.status === "waiting") {
      events.push({
        ...base,
        type: "turn-item.updated",
        payload: {
          ...item,
          status: closed.outcome === "accepted" ? "completed" : "cancelled",
          completedAt: now,
          updatedAt: now,
        },
      });
    }
  }
  const state = transition.state;
  const ended = transition.ended;
  const active =
    run.status === "running" || run.status === "starting" || run.status === "preparing";
  const status =
    ended === undefined || !active
      ? run.status
      : ended.status === "declined"
        ? "cancelled"
        : ended.status;
  if (ended !== undefined && active) {
    if (ended.status === "completed") {
      const messageId = MessageId.make(answerId(run.id));
      events.push({
        ...base,
        type: "message.updated",
        payload: {
          id: messageId,
          threadId: run.threadId,
          runId: run.id,
          nodeId,
          role: "assistant",
          text: ended.output,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      });
      events.push({
        ...base,
        type: "turn-item.updated",
        payload: {
          ...itemBase(answerId(run.id)),
          status: "completed",
          title: null,
          completedAt: now,
          type: "assistant_message",
          messageId,
          text: ended.output,
          streaming: false,
        },
      });
    } else {
      events.push({
        ...base,
        type: "turn-item.updated",
        payload: {
          ...itemBase(noticeId(run.id)),
          status: "completed",
          title: ended.status === "failed" ? "Team flow failed" : "Team flow stopped",
          completedAt: now,
          type: "system_notice",
          message: ended.reason,
          level: ended.status === "failed" ? "error" : "info",
        },
      });
    }
  }
  if (transition.budget !== undefined && active)
    events.push({
      ...base,
      type: "turn-item.updated",
      payload: {
        ...itemBase(`${noticeId(run.id)}:budget:${transition.budget.ceiling}`),
        status: "completed",
        title: "Team flow paused: token budget used",
        completedAt: now,
        type: "system_notice",
        message: transition.budget.notice,
        level: "warning",
      },
    });
  const settled = status !== run.status;
  events.push({
    ...base,
    type: "run.updated",
    payload: {
      ...run,
      status,
      ...(settled ? { completedAt: now } : {}),
      teamFlowRun: state,
      teamFlow: teamFlowProgress(state, run.id),
    },
  });
  if (settled && attempt !== undefined && rootNode !== undefined) {
    const attemptStatus = status === "failed" || status === "cancelled" ? status : "completed";
    events.push({
      ...base,
      type: "run-attempt.updated",
      nodeId: rootNode.id,
      payload: { ...attempt, status: attemptStatus, completedAt: now },
    });
    events.push({
      ...base,
      type: "node.updated",
      nodeId: rootNode.id,
      payload: { ...rootNode, status: attemptStatus, completedAt: now },
    });
  }
  return events;
}

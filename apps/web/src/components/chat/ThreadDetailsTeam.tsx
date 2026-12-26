import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentDetailPreview,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { AGENT_TEAM_ROLE_COPY, agentTeamsEnabled, teamFlowsEnabled } from "../../agentTeams";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import type { MessageResolver } from "../../i18n/messages";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useEnvironmentProviders } from "../../state/environments";
import { useQuietThreadProjection, useServerConfigs } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  currentTeamFlowRun,
  deriveTeamActivity,
  isTeamStepActive,
  type TeamAssignment,
  type TeamStep,
  type TeamStepIteration,
} from "./ThreadDetailsTeam.logic";
import { ThreadDetailsTeamFlow } from "./ThreadDetailsTeamFlow";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

type OpenSubagent = (threadId: ThreadId, intent: SideThreadOpenIntent) => void;

/**
 * What the thread's agent team is doing: a team flow run's graph and steps, or the tasks a lead
 * delegated.
 */
export function ThreadDetailsTeam({
  environmentId,
  threadId,
  compact,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact: boolean;
}) {
  const threadRef = scopeThreadRef(environmentId, threadId);
  const config = useServerConfigs().get(environmentId);
  const projection = useQuietThreadProjection(
    agentTeamsEnabled(config) ? threadRef : null,
  )?.projection;
  const teams = config?.settings.agentTeams;
  const providers = useEnvironmentProviders().get(environmentId);
  const navigate = useNavigate();
  const activity = projection ? deriveTeamActivity(projection) : [];
  const flowRun =
    projection && teamFlowsEnabled(config) ? currentTeamFlowRun(projection.runs) : null;
  const openSubagent: OpenSubagent = (childThreadId, intent) => {
    openSideThread({
      threadRef: scopeThreadRef(environmentId, childThreadId),
      panelRef: threadRef,
      intent,
      navigate: (ref) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    });
  };
  return (
    <>
      {flowRun === null ? null : (
        <ThreadDetailsTeamFlow
          key={`${environmentId}:${threadId}:${flowRun.runId}`}
          environmentId={environmentId}
          threadId={threadId}
          run={flowRun}
          compact={compact}
          onOpenStep={openSubagent}
        />
      )}
      {activity.map((assignment) => (
        <TeamAssignmentSection
          key={`${environmentId}:${threadId}:${assignment.taskRunId}`}
          assignment={assignment}
          teamName={teams?.find((team) => team.id === assignment.teamId)?.name}
          providers={providers}
          compact={compact}
          onOpen={openSubagent}
        />
      ))}
    </>
  );
}

function TeamAssignmentSection({
  assignment,
  teamName,
  providers,
  compact,
  onOpen,
}: {
  readonly assignment: TeamAssignment;
  /** Unknown once the team is deleted. */
  readonly teamName: string | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly compact: boolean;
  readonly onOpen: OpenSubagent;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { steps, waves, strategy } = assignment;
  const done = steps.filter((step) => step.current.task.status === "completed").length;
  const active = steps.filter(isTeamStepActive);
  const title = teamName ? gt`Agent team: ${{ team: teamName }}` : gt`Agent team`;
  const summary =
    steps.length > 0
      ? summarizeSubagentStatuses(
          steps.map((step) => step.current.task.status),
          m,
        )
      : assignment.leadActive
        ? gt`No tasks delegated yet`
        : gt`No tasks were delegated`;
  const count =
    steps.length > 0 ? (
      <span
        className={cn(
          "text-2xs font-medium tabular-nums",
          done === steps.length ? "text-success-foreground" : "text-muted-foreground",
        )}
      >
        {done}/{steps.length}
      </span>
    ) : null;

  if (compact) {
    return (
      <ThreadDetailsSection
        headingId={`thread-details-team-${assignment.taskRunId}-heading`}
        title={title}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
          <span className="max-w-1/2 shrink-0 truncate text-muted-foreground">
            {teamName ?? gt`Agent team`}
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground/80">
            {active[0] ? teamStepTitle(active[0], m) : summary}
          </span>
          {count}
        </div>
      </ThreadDetailsSection>
    );
  }

  const shownWaves = expanded
    ? waves
    : waves
        .map(({ wave, steps }) => ({ wave, steps: steps.filter(isTeamStepActive) }))
        .filter((wave) => wave.steps.length > 0);
  // Reversed, so a repeated key keeps the title of its first step.
  const titleByKey = new Map(
    steps
      .toReversed()
      .flatMap((step) => (step.key ? [[step.key, teamStepTitle(step, m)] as const] : [])),
  );
  const planned = waves.some(({ wave }) => wave !== null);
  return (
    <ThreadDetailsSection
      headingId={`thread-details-team-${assignment.taskRunId}-heading`}
      title={title}
      actions={
        steps.length > 0 ? (
          <Button
            variant="ghost-muted"
            size="micro"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? gt`Collapse team tasks, ${{ done }} of ${{ total: steps.length }} completed`
                : gt`Expand team tasks, ${{ done }} of ${{ total: steps.length }} completed`
            }
            onClick={() => setExpanded((value) => !value)}
          >
            {count}
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
            />
          </Button>
        ) : null
      }
    >
      <div
        data-thread-details-team-list
        className="flex max-h-[min(24rem,50dvh)] flex-col gap-1 overflow-y-auto text-xs"
      >
        {strategy ? (
          <p className="px-2.5 text-2xs wrap-anywhere text-muted-foreground">
            {gt`Strategy: ${{ strategy }}`}
          </p>
        ) : null}
        {!expanded ? <p className="px-2.5 text-muted-foreground">{summary}</p> : null}
        {shownWaves.map(({ wave, steps }) => (
          <div key={wave}>
            {planned ? (
              <h4 className="px-2.5 py-1 text-2xs font-medium text-muted-foreground">
                {wave === null ? gt`Not in a wave` : gt`Wave ${{ wave }}`}
              </h4>
            ) : null}
            <ul>
              {steps.map((step) => (
                <TeamStepRow
                  key={step.id}
                  step={step}
                  titleByKey={titleByKey}
                  providers={providers}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          </div>
        ))}
        {expanded && planned ? (
          <p className="px-2.5 pt-1 text-2xs text-muted-foreground">
            <T>The lead reports the waves, dependencies and reasons.</T>
          </p>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function teamStepTitle(step: TeamStep, m: MessageResolver) {
  const { task } = step.iterations[0]!;
  return task.title
    ? formatSubagentDisplayTitle(task.title)
    : (step.key ?? m(AGENT_TEAM_ROLE_COPY[task.role ?? "general"].label));
}

function iterationLabel(attempt: TeamStepIteration["attempt"], m: MessageResolver) {
  return attempt === null
    ? m(msg({ context: "a later message to a subagent that already worked" })`Follow-up`)
    : m(msg`Attempt ${{ attempt }}`);
}

function taskModels(
  task: OrchestrationV2Subagent,
  providers: ReadonlyArray<ServerProvider> | undefined,
  m: MessageResolver,
) {
  const provider = providers?.find((entry) => entry.instanceId === task.providerInstanceId);
  const label = (model: string | null) =>
    model === null ? null : resolveSubagentMetadata({ model, provider }, m).modelLabel;
  return {
    provider,
    assigned: label(task.modelSelection?.model ?? task.model),
    reported: isOrchestrationV2WorkActive(task.status) ? null : label(task.executedModel ?? null),
  };
}

function TeamStepRow({
  step,
  titleByKey,
  providers,
  onOpen,
}: {
  readonly step: TeamStep;
  readonly titleByKey: ReadonlyMap<string, string>;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly onOpen: OpenSubagent;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const { task, attempt } = step.current;
  const { provider, assigned, reported } = taskModels(task, providers, m);
  const labelled = step.iterations.length > 1 || attempt !== 1;
  const subtitle = [
    task.role ? m(AGENT_TEAM_ROLE_COPY[task.role].label) : null,
    reported ?? assigned,
    labelled ? iterationLabel(attempt, m) : null,
  ].filter((part) => part !== null);
  return (
    <li>
      <ThreadDetailsControl
        multiline
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <ThreadRelationshipIcon
          driver={provider?.driver ?? task.driver}
          provider={provider}
          status={task.status}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn("leading-4", open ? "whitespace-normal wrap-anywhere" : "truncate")}>
            {teamStepTitle(step, m)}
          </span>
          <span className="text-2xs leading-4 font-normal wrap-anywhere whitespace-normal text-muted-foreground">
            {subtitle.join(" · ")}
          </span>
        </span>
        <span
          className={cn(
            "text-2xs font-normal",
            task.status === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {threadRelationshipStatusLabel(task.status, m)}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 text-muted-foreground transition-transform", !open && "-rotate-90")}
        />
      </ThreadDetailsControl>
      {open ? (
        <ol className="flex flex-col gap-3 ps-9 pe-2.5 pt-1 pb-2">
          {step.iterations.map((iteration) => (
            <TeamIterationDetails
              key={iteration.task.id}
              iteration={iteration}
              labelled={labelled}
              titleByKey={titleByKey}
              providers={providers}
              onOpen={onOpen}
            />
          ))}
        </ol>
      ) : null}
    </li>
  );
}

function TeamIterationDetails({
  iteration: { task, attempt },
  labelled,
  titleByKey,
  providers,
  onOpen,
}: {
  readonly iteration: TeamStepIteration;
  readonly labelled: boolean;
  readonly titleByKey: ReadonlyMap<string, string>;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly onOpen: OpenSubagent;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const { assigned, reported } = taskModels(task, providers, m);
  const { teamStep } = task;
  const after = teamStep?.after?.map((key) => titleByKey.get(key) ?? key) ?? [];
  const active = isOrchestrationV2WorkActive(task.status);
  const text = subagentCardDetail(
    subagentDetailPreview({
      status: task.status,
      ...(active ? { progress: task.progress } : { result: task.result }),
    }),
  );
  const { childThreadId } = task;
  return (
    <li className="flex min-w-0 flex-col gap-1 wrap-anywhere text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 text-foreground/80">
          {labelled ? `${iterationLabel(attempt, m)} · ` : null}
          {threadRelationshipStatusLabel(task.status, m)}{" "}
          <AgentElapsed
            agent={{
              status: task.status,
              startedAt: task.startedAt ? DateTime.formatIso(task.startedAt) : null,
              completedAt: task.completedAt ? DateTime.formatIso(task.completedAt) : null,
            }}
            compact
          />
        </span>
        {childThreadId ? (
          <Button
            variant="ghost-muted"
            size="micro"
            {...trigger((intent) => onOpen(childThreadId, intent))}
          >
            {gt`Open subagent`}
          </Button>
        ) : null}
      </div>
      {teamStep?.reason ? <p>{gt`Lead's reason: ${{ reason: teamStep.reason }}`}</p> : null}
      {after.length > 0 ? <p>{gt`Uses results from: ${{ steps: after.join(", ") }}`}</p> : null}
      {assigned ? <p>{gt`Assigned model: ${{ model: assigned }}`}</p> : null}
      {reported ? <p>{gt`Model the provider reported: ${{ model: reported }}`}</p> : null}
      {task.teamTokenUsage ? (
        <p className="tabular-nums">
          {gt`Agent tokens · ${{ input: task.teamTokenUsage.inputTokens.toLocaleString(locale) }} in · ${{ output: task.teamTokenUsage.outputTokens.toLocaleString(locale) }} out`}
        </p>
      ) : !active ? (
        <p>{gt`Token count unavailable`}</p>
      ) : null}
      {text ? (
        <p>
          {active
            ? gt`Latest progress: ${{ text }}`
            : task.status === "failed"
              ? gt`Failure: ${{ text }}`
              : gt`Subagent's report: ${{ text }}`}
        </p>
      ) : task.status === "completed" ? (
        <p>{gt`The subagent left no report.`}</p>
      ) : null}
    </li>
  );
}

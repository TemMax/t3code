import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamFlow,
  TeamFlowRunStatus,
  TeamFlowStepProgress,
} from "@t3tools/contracts/teamFlow";
import { teamFlowRunEvidence } from "@t3tools/contracts/teamFlowProposal";
import {
  teamFlowAttemptUsage,
  teamFlowAttemptWork,
  teamFlowRunUsage,
  teamFlowUsageMetrics,
  type TeamFlowStepWork,
  type TeamFlowUsageTally,
} from "@t3tools/client-runtime/team-flows";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { useNavigate } from "@tanstack/react-router";
import { part as gtPart, plural, T, useGT, useLocale } from "gt-react";
import {
  ChevronDownIcon,
  CopyIcon,
  HandIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  ScanSearchIcon,
  SquareIcon,
} from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn, randomUUID } from "../../lib/utils";
import { teamFlowControl } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { TeamFlowCanvas, useTeamFlowStepStatusText } from "../agent-teams/TeamFlowCanvas";
import { useTeamFlowCatalog } from "../agent-teams/teamFlowCatalog";
import {
  createReviewDraft,
  createUnpublishedDraft,
  openTeamFlowStudio,
} from "../agent-teams/teamFlowDrafts";
import { useTeamFlowModels } from "../agent-teams/useTeamFlowModels";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  teamFlowStepNode,
  type TeamFlowControlAction,
  type TeamFlowRunView,
  type TeamFlowStepRow,
} from "./ThreadDetailsTeam.logic";

type OpenStep = (threadId: ThreadId, intent: SideThreadOpenIntent) => void;

function approvalInChat(requestId: string | undefined) {
  return requestId === undefined
    ? null
    : document.querySelector<HTMLElement>(`[data-team-approval="${CSS.escape(requestId)}"]`);
}

function useRunStatusText() {
  const gt = useGT();
  return (status: TeamFlowRunStatus) => {
    switch (status) {
      case "running":
        return gt({ context: "team flow run status" })`Running`;
      case "paused":
        return gt({ context: "team flow run status" })`Paused`;
      case "waiting-approval":
        return gt({ context: "team flow run status" })`Waiting for your approval`;
      case "completed":
        return gt({ context: "team flow run status" })`Finished`;
      case "failed":
        return gt({ context: "team flow run status" })`Failed`;
      case "cancelled":
        return gt({ context: "team flow run status" })`Stopped`;
    }
  };
}

/**
 * A team flow run of the thread: its pinned version's graph with each step's status, every
 * attempt, the controls while it runs, and a review in the editor once it ended.
 */
export function ThreadDetailsTeamFlow({
  environmentId,
  threadId,
  run,
  compact,
  onOpenStep,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly run: TeamFlowRunView;
  readonly compact: boolean;
  readonly onOpenStep: OpenStep;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const runStatusText = useRunStatusText();
  const statusText = useTeamFlowStepStatusText();
  const models = useTeamFlowModels(environmentId);
  const { progress } = run;
  // The run's own version: a newer one published since never redraws it.
  const version = useEnvironmentQuery(
    serverEnvironment.teamFlowVersion({
      environmentId,
      input: { id: progress.flowId, version: progress.version },
    }),
  );
  const graph = version.data?.graph ?? null;
  const summary = useTeamFlowCatalog(environmentId, true)?.find(
    (flow) => flow.id === progress.flowId,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canEditTeams = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const control = useAtomCommand(teamFlowControl);
  const [sending, setSending] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const name = graph?.name ?? summary?.name ?? progress.flowId;
  const title = gt`Agent team: ${{ team: name }} v${{ version: progress.version }}`;
  const stepName = (step: Pick<TeamFlowStepRow, "nodeId" | "subflowPath">) =>
    (graph === null ? undefined : teamFlowStepNode(graph, step)?.name) ?? step.nodeId;
  const active =
    run.steps.find((step) => step.latest.status === "waiting-approval") ??
    run.steps.find((step) => step.latest.status === "running");
  const count = (
    <span
      className={cn(
        "text-2xs font-medium tabular-nums",
        run.finished === run.steps.length && run.ended
          ? "text-success-foreground"
          : "text-muted-foreground",
      )}
    >
      {run.finished}/{run.steps.length}
    </span>
  );

  if (compact) {
    return (
      <ThreadDetailsSection
        headingId={`thread-details-team-flow-${run.runId}-heading`}
        title={title}
        showHeading={false}
        data-thread-details-compact-rows
      >
        <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
          <span className="max-w-1/2 shrink-0 truncate text-muted-foreground">
            {gt`${{ team: name }} v${{ version: progress.version }}`}
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground/80">
            {active === undefined ? runStatusText(progress.status) : stepName(active)}
          </span>
          {count}
        </div>
      </ThreadDetailsSection>
    );
  }

  const send = async (action: TeamFlowControlAction, stepKey?: string) => {
    if (!canOperate || sending !== null) return;
    setSending(stepKey ?? action);
    await control({
      environmentId,
      input: {
        type: "team-flow.control",
        commandId: CommandId.make(randomUUID()),
        threadId,
        runId: run.runId,
        action,
        ...(stepKey === undefined ? {} : { stepKey }),
      },
    });
    setSending(null);
  };

  const openInEditor = (key: string) => {
    openTeamFlowStudio(key);
    // An editor in its own window shows the draft there, and comes to the front by itself.
    if (useThreadPopoutStore.getState().teamEditor !== null) return;
    void navigate({ to: "/settings/agent-teams", search: { machine: environmentId } });
  };
  const review = () => {
    if (version.data == null) return;
    const step = run.steps.find((candidate) => candidate.id === selected);
    openInEditor(
      createReviewDraft(environmentId, version.data, {
        runId: run.runId,
        evidence: teamFlowRunEvidence(progress),
        ...(step === undefined || step.subflowPath.length > 0
          ? {}
          : { selectedNodeId: step.nodeId }),
        request:
          step === undefined
            ? gt`Look at how this run went and suggest what to change in the team.`
            : gt`Look at how ${{ step: stepName(step) }} went in this run and suggest what to change.`,
      }),
    );
  };
  const copy = (source: TeamFlow) =>
    openInEditor(
      createUnpublishedDraft(environmentId, {
        ...source,
        name: gt`${{ team: source.name.slice(0, 70) }} (copy)`,
      }),
    );

  const selectedTop = run.steps.find(
    (step) => step.id === selected && step.subflowPath.length === 0,
  );
  const waiting = run.steps.find((step) => step.latest.status === "waiting-approval");
  const canvas = (compactView: boolean, className: string) =>
    graph === null ? null : (
      <TeamFlowCanvas
        className={className}
        compact={compactView}
        graph={graph}
        viewKey={`${progress.flowId}@${progress.version}`}
        label={gt`Graph of this run`}
        progress={progress}
        selectedNodeId={selectedTop?.nodeId ?? null}
        onSelectNode={(nodeId) =>
          setSelected(
            nodeId === null
              ? null
              : (run.steps.find((step) => step.subflowPath.length === 0 && step.nodeId === nodeId)
                  ?.id ?? null),
          )
        }
        describeAgent={(agent) => models.describe(agent.modelSelection).name}
      />
    );
  const approvalNote = (onAnswer: () => void) =>
    waiting === undefined ? null : (
      <div className="mx-2.5 flex flex-col items-start gap-1.5 rounded-lg border border-warning/40 bg-warning/5 px-2.5 py-2">
        <p className="flex items-start gap-1.5 text-foreground/90">
          <HandIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warning" />
          <span className="min-w-0 wrap-anywhere">
            {gt`${{ step: stepName(waiting) }} waits for you. Approve or decline it in the chat.`}
          </span>
        </p>
        <Button size="xs" variant="outline" onClick={onAnswer}>
          <MessageSquareIcon aria-hidden />
          {gt`Answer in the chat`}
        </Button>
      </div>
    );
  const total = graph === null ? undefined : teamFlowRunUsage(progress, graph);
  const journal = (
    <>
      {total === undefined ? null : (
        <p className="px-2.5 wrap-anywhere text-muted-foreground" data-team-flow-usage="total">
          <span className="font-medium text-foreground/80">{gt`Total usage`}</span>{" "}
          <TeamFlowUsageText tally={total} />
        </p>
      )}
      {run.steps.length === 0 ? (
        <p className="px-2.5 text-muted-foreground">
          <T>No step has started yet.</T>
        </p>
      ) : (
        <ul aria-label={gt`Steps of this run`}>
          {run.steps.map((step) => (
            <TeamFlowStepItem
              key={step.id}
              step={step}
              name={stepName(step)}
              agent={(() => {
                const node = graph === null ? undefined : teamFlowStepNode(graph, step);
                if (node?.kind === "script" && node.script !== undefined) {
                  return gt`Script: ${{ path: node.script.path }}`;
                }
                const agent = graph?.agents.find((candidate) => candidate.id === node?.agentId);
                if (agent === undefined) return null;
                const described = `${agent.name} · ${models.describe(agent.modelSelection).name}`;
                return agent.execution === "text"
                  ? `${described} · ${gt({ context: "how a team step runs: one model reply, no tools" })`Text only`}`
                  : described;
              })()}
              work={teamFlowAttemptWork(graph, step)}
              graph={graph}
              selected={selected === step.id}
              statusText={statusText}
              canRetry={canOperate && step.retryable}
              retrying={sending === step.latest.key}
              onSelect={() => setSelected((current) => (current === step.id ? null : step.id))}
              onRetry={() => void send("retry", step.latest.key)}
              onOpenStep={onOpenStep}
            />
          ))}
        </ul>
      )}
      {run.actions.length > 0 && canOperate ? (
        <div className="flex flex-wrap gap-1.5 px-2.5">
          {run.actions.map((action) => (
            <Button
              key={action}
              size="xs"
              variant={action === "stop" ? "outline" : "secondary"}
              disabled={sending !== null}
              onClick={() => void send(action)}
            >
              {action === "pause" ? (
                <PauseIcon aria-hidden />
              ) : action === "resume" ? (
                <PlayIcon aria-hidden />
              ) : (
                <SquareIcon aria-hidden />
              )}
              {action === "pause" ? (
                <T context="verb, pauses a team run">Pause</T>
              ) : action === "resume" ? (
                <T context="verb, resumes a team run">Resume</T>
              ) : (
                <T context="verb, stops a team run">Stop</T>
              )}
            </Button>
          ))}
        </div>
      ) : null}
      {run.ended && canEditTeams && version.data != null ? (
        <div className="flex flex-wrap gap-1.5 px-2.5">
          <Button size="xs" variant="outline" onClick={review}>
            <ScanSearchIcon aria-hidden />
            <T>Review in the editor</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => copy(version.data!.graph)}>
            <CopyIcon aria-hidden />
            <T>Copy as a new team</T>
          </Button>
        </div>
      ) : null}
    </>
  );
  return (
    <ThreadDetailsSection
      headingId={`thread-details-team-flow-${run.runId}-heading`}
      title={title}
      actions={count}
    >
      <div
        data-thread-details-team-flow
        className="flex max-h-[min(36rem,70dvh)] flex-col gap-2 overflow-y-auto text-xs"
      >
        <div className="flex min-w-0 items-start gap-2 ps-2.5 pe-1">
          <p className="min-w-0 flex-1 py-1 wrap-anywhere text-muted-foreground" role="status">
            {runStatusText(progress.status)}
          </p>
          {graph === null ? null : (
            <TeamFlowRunDialog
              title={title}
              status={runStatusText(progress.status)}
              count={count}
              canvas={canvas(false, "min-h-0 max-md:border-b md:border-e")}
              approvalNote={approvalNote}
              approvalId={waiting?.latest.runtimeRequestId}
            >
              {journal}
            </TeamFlowRunDialog>
          )}
        </div>
        {approvalNote(() => approvalInChat(waiting?.latest.runtimeRequestId)?.focus())}
        {graph !== null ? (
          canvas(true, "mx-2.5 h-56 shrink-0 overflow-hidden rounded-lg border")
        ) : version.error !== null ? (
          <p className="px-2.5 text-destructive" role="alert">
            {gt`Couldn't load v${{ version: progress.version }} of this team: ${{ error: version.error }}`}
          </p>
        ) : (
          <span className="px-2.5">
            <Spinner size="sm" tone="muted" />
          </span>
        )}
        {journal}
      </div>
    </ThreadDetailsSection>
  );
}

/**
 * The run's graph at full size beside its journal. Only the open dialog mounts them, and the
 * selected step is the details panel's, so both views stay on the same step.
 */
function TeamFlowRunDialog({
  title,
  status,
  count,
  canvas,
  approvalNote,
  approvalId,
  children,
}: {
  readonly title: string;
  readonly status: string;
  readonly count: ReactNode;
  readonly canvas: ReactNode;
  readonly approvalNote: (onAnswer: () => void) => ReactNode;
  readonly approvalId: string | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const journalId = useId();
  const [open, setOpen] = useState(false);
  // Answering in the chat closes onto the approval card instead of this trigger.
  const [toApproval, setToApproval] = useState(false);
  const journalRef = useRef<HTMLElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setToApproval(false);
        setOpen(next);
      }}
    >
      <DialogTrigger render={<Button size="xs" variant="ghost" />}>
        <Maximize2Icon aria-hidden />
        {gt`Expand graph`}
      </DialogTrigger>
      <DialogPopup
        className="h-[min(48rem,calc(100dvh-2rem))] max-w-[min(80rem,calc(100vw-2rem))] overflow-hidden max-sm:h-[calc(100dvh-3rem)]"
        // The journal takes focus: a step of the graph could scroll the canvas under its viewport.
        initialFocus={() => journalRef.current?.querySelector<HTMLElement>("button") ?? true}
        finalFocus={() => (toApproval ? approvalInChat(approvalId) : null) ?? true}
      >
        <div className="flex min-w-0 flex-col gap-0.5 border-b py-3 ps-4 pe-12">
          <div className="flex min-w-0 items-baseline gap-2">
            <DialogTitle>{title}</DialogTitle>
            {count}
          </div>
          <DialogDescription>{status}</DialogDescription>
        </div>
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(10rem,1fr)_minmax(0,1fr)] md:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)] md:grid-rows-1">
          {canvas}
          <section
            ref={journalRef}
            aria-labelledby={journalId}
            className="flex min-h-0 flex-col gap-2 overflow-y-auto py-3 text-xs"
          >
            <h3 id={journalId} className="px-2.5 font-medium text-muted-foreground">
              {gt`Run journal`}
            </h3>
            {approvalNote(() => {
              setToApproval(true);
              setOpen(false);
            })}
            {children}
          </section>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function TeamFlowStepItem({
  step,
  name,
  agent,
  work,
  graph,
  selected,
  statusText,
  canRetry,
  retrying,
  onSelect,
  onRetry,
  onOpenStep,
}: {
  readonly step: TeamFlowStepRow;
  readonly name: string;
  readonly agent: string | null;
  readonly work: TeamFlowStepWork | undefined;
  readonly graph: TeamFlow | null;
  readonly selected: boolean;
  readonly statusText: (status: TeamFlowStepProgress["status"]) => string;
  readonly canRetry: boolean;
  readonly retrying: boolean;
  readonly onSelect: () => void;
  readonly onRetry: () => void;
  readonly onOpenStep: OpenStep;
}) {
  const gt = useGT();
  const { latest } = step;
  const stepTotal =
    step.attempts.length > 1 ? teamFlowRunUsage({ steps: step.attempts }, graph) : undefined;
  const subtitle = [
    agent,
    step.attempts.length > 1 || latest.attempt > 1
      ? gt`Attempt ${{ attempt: latest.attempt }}`
      : null,
    latest.branch === undefined ? null : gt`Branch: ${{ branch: latest.branch }}`,
  ].filter((part) => part !== null);
  return (
    <li>
      <ThreadDetailsControl multiline aria-expanded={selected} onClick={onSelect}>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn("leading-4", selected ? "whitespace-normal wrap-anywhere" : "truncate")}
          >
            {name}
          </span>
          {subtitle.length === 0 ? null : (
            <span className="text-2xs leading-4 font-normal wrap-anywhere whitespace-normal text-muted-foreground">
              {subtitle.join(" · ")}
            </span>
          )}
        </span>
        <span
          className={cn(
            "text-2xs font-normal",
            latest.status === "failed"
              ? "text-destructive"
              : latest.status === "waiting-approval" || latest.status === "exhausted"
                ? "text-warning-foreground"
                : "text-muted-foreground",
          )}
        >
          {statusText(latest.status)}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 text-muted-foreground transition-transform",
            !selected && "-rotate-90",
          )}
        />
      </ThreadDetailsControl>
      {selected ? (
        <ol
          className="flex flex-col gap-2 ps-4 pe-2.5 pt-1 pb-2"
          aria-label={gt`Attempts of ${{ step: name }}`}
        >
          {stepTotal === undefined ? null : (
            <li className="wrap-anywhere text-muted-foreground" data-team-flow-usage="step">
              <span className="text-foreground/80">{gt`All attempts`}</span>{" "}
              <TeamFlowUsageText tally={stepTotal} />
            </li>
          )}
          {step.attempts.map((attempt) => (
            <TeamFlowAttemptItem
              key={attempt.key}
              attempt={attempt}
              work={work}
              statusText={statusText}
              onOpenStep={onOpenStep}
            />
          ))}
          {canRetry ? (
            <li>
              <Button size="micro" variant="outline" disabled={retrying} onClick={onRetry}>
                {retrying ? <Spinner size="sm" /> : <RotateCcwIcon aria-hidden />}
                {gt`Retry ${{ step: name }}`}
              </Button>
            </li>
          ) : null}
        </ol>
      ) : null}
    </li>
  );
}

function TeamFlowAttemptItem({
  attempt,
  work,
  statusText,
  onOpenStep,
}: {
  readonly attempt: TeamFlowStepProgress;
  readonly work: TeamFlowStepWork | undefined;
  readonly statusText: (status: TeamFlowStepProgress["status"]) => string;
  readonly onOpenStep: OpenStep;
}) {
  const gt = useGT();
  const locale = useLocale();
  const trigger = useSideThreadTrigger();
  const started = attempt.startedAt === undefined ? Number.NaN : Date.parse(attempt.startedAt);
  const ended = attempt.completedAt === undefined ? Number.NaN : Date.parse(attempt.completedAt);
  const seconds = Math.round((ended - started) / 1000);
  const { threadId } = attempt;
  const usage = teamFlowAttemptUsage(attempt, work);
  return (
    <li className="flex min-w-0 flex-col gap-1 wrap-anywhere text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 text-foreground/80">
          {[
            gt`Attempt ${{ attempt: attempt.attempt }}`,
            statusText(attempt.status),
            ...(Number.isFinite(seconds) && seconds >= 0
              ? [gt`${{ seconds: seconds.toLocaleString(locale) }} s`]
              : []),
          ].join(" · ")}
        </span>
        {threadId === undefined ? null : (
          <Button
            variant="ghost-muted"
            size="micro"
            {...trigger((intent) => onOpenStep(threadId, intent))}
          >
            {gt`Open step`}
          </Button>
        )}
      </div>
      {usage === undefined ? null : (
        <p data-team-flow-usage="attempt">
          {work === "script" ? (
            gt({ context: "team usage: nothing was sent to a model" })`No model use`
          ) : (
            <TeamFlowUsageText tally={usage} />
          )}
        </p>
      )}
      {attempt.summary === undefined ? null : <p>{attempt.summary}</p>}
      {attempt.error === undefined ? null : (
        <p className="text-destructive">{gt`Error: ${{ error: attempt.error }}`}</p>
      )}
    </li>
  );
}

/**
 * Counts as providers reported them: a missing one is left out, never shown as zero. Cache reads
 * and writes are part of the input, so they read as its detail and are never added to it.
 */
function TeamFlowUsageText({ tally }: { readonly tally: TeamFlowUsageTally }) {
  const gt = useGT();
  const locale = useLocale();
  const metrics = teamFlowUsageMetrics(tally);
  const value = (metric: (typeof metrics)[number]["metric"]) =>
    metrics.find((candidate) => candidate.metric === metric)?.value;
  const count = (tokens: number) => tokens.toLocaleString(locale);
  if (
    tally.usage.requests === 0 &&
    !tally.partial &&
    metrics.every((metric) => metric.value === 0 && metric.metric !== "legacyTokens")
  ) {
    return <>{gt({ context: "team usage: nothing was sent to a model" })`No model use`}</>;
  }
  const input = value("inputTokens");
  const cached = value("cachedInputTokens");
  const cacheWrite = value("cacheCreationTokens");
  const output = value("outputTokens");
  const requests = value("requests");
  const legacy = value("legacyTokens");
  const cache = [
    cached === undefined
      ? null
      : gt({
          context: "team usage: input tokens read from the cache",
        })`${{ tokens: count(cached) }} cache read`,
    cacheWrite === undefined
      ? null
      : gt({
          context: "team usage: input tokens written to the cache",
        })`${{ tokens: count(cacheWrite) }} cache write`,
  ].filter((part) => part !== null);
  const parts = [
    ...(input === undefined
      ? cache
      : [
          cache.length === 0
            ? gt({
                context: "team usage: tokens sent to the model",
              })`${{ tokens: count(input) }} in`
            : gt({
                context:
                  "team usage: tokens sent to the model, then how many of them the cache read or wrote",
              })`${{ tokens: count(input) }} in, incl. ${{ cache: cache.join(", ") }}`,
        ]),
    ...(output === undefined
      ? []
      : [gt({ context: "team usage: tokens the model wrote" })`${{ tokens: count(output) }} out`]),
    ...(requests === undefined
      ? []
      : [
          gt`${plural(
            { count: requests },
            {
              one: gtPart`${{ requests: count(requests) }} model request`,
              other: gtPart`${{ requests: count(requests) }} model requests`,
            },
          )}`,
        ]),
    ...(legacy === undefined ? [] : [gt`${{ tokens: count(legacy) }} tokens`]),
  ];
  if (parts.length === 0) return <>{gt`Usage not reported`}</>;
  const usage = parts.join(" · ");
  // Some attempt or counter reported nothing: the real usage is at least this.
  return <>{tally.partial ? gt`${{ usage }} (incomplete)` : usage}</>;
}

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TeamFlowRunStatus, TeamFlowStepStatus } from "@t3tools/contracts/teamFlow";
import { msg, part as gtPart, plural } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { controlTeamFlow, useTeamFlowGraph } from "../../state/teamFlows.ts";
import {
  currentTeamFlowRun,
  teamFlowAttemptUsage,
  teamFlowAttemptWork,
  teamFlowRunUsage,
  teamFlowStepNode,
  teamFlowUsageMetrics,
  type TeamFlowControlAction,
  type TeamFlowRunView,
  type TeamFlowUsageTally,
} from "@t3tools/client-runtime/team-flows";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";

/**
 * apps/mobile's TeamFlowRunPanel: the thread's team flow run as a compact list of each step's
 * latest attempt, with the step's own thread to open. Authoring stays on web and desktop.
 */
export function TeamFlowRunPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperate: boolean;
}) {
  const ref = useMemo(
    () => ({ environmentId: props.environmentId, threadId: props.threadId }),
    [props.environmentId, props.threadId],
  );
  const structure = useAtomValue(environmentThreadDetails.quietThreadAtom(ref));
  const run = structure === null ? null : currentTeamFlowRun(structure.projection.runs);
  if (run === null) return null;
  return <TeamFlowRunRows key={run.runId} run={run} {...props} />;
}

function TeamFlowRunRows(props: {
  readonly run: TeamFlowRunView;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const { run } = props;
  const graph = useTeamFlowGraph(
    props.environmentId,
    expanded ? { flowId: run.progress.flowId, version: run.progress.version } : null,
  );

  const runStatusLabel: Record<TeamFlowRunStatus, string> = {
    running: m(msg({ context: "team flow run status" })`Running`),
    paused: m(msg({ context: "team flow run status" })`Paused`),
    "waiting-approval": m(msg({ context: "team flow run status" })`Waiting for you`),
    completed: m(msg({ context: "team flow run status" })`Done`),
    failed: m(msg({ context: "team flow run status" })`Failed`),
    cancelled: m(msg({ context: "team flow run status" })`Stopped`),
  };
  const stepStatusLabel: Record<TeamFlowStepStatus, string> = {
    pending: m(msg({ context: "team flow step status" })`Waiting`),
    running: m(msg({ context: "team flow step status" })`Running`),
    "waiting-approval": m(msg({ context: "team flow step status" })`Needs your decision`),
    completed: m(msg({ context: "team flow step status" })`Done`),
    failed: m(msg({ context: "team flow step status" })`Failed`),
    skipped: m(msg({ context: "team flow step status" })`Skipped`),
    cancelled: m(msg({ context: "team flow step status" })`Stopped`),
    exhausted: m(msg({ context: "team flow step status" })`Limit reached`),
  };
  const actionLabel: Record<TeamFlowControlAction, string> = {
    pause: m(msg({ context: "button: pause a team flow run" })`Pause`),
    resume: m(msg({ context: "button: resume a team flow run" })`Resume`),
    retry: m(msg({ context: "button: run a failed team step again" })`Retry`),
    stop: m(msg({ context: "button: stop a team flow run" })`Stop`),
  };
  const stepTone: Partial<Record<TeamFlowStepStatus, string>> = {
    running: theme.working,
    "waiting-approval": theme.warningForeground,
    failed: theme.danger,
    exhausted: theme.warningForeground,
    completed: theme.done,
  };

  const control = (action: TeamFlowControlAction, stepKey?: string) => {
    setBusy(true);
    void controlTeamFlow({
      environmentId: props.environmentId,
      threadId: props.threadId,
      runId: run.runId,
      action,
      ...(stepKey === undefined ? {} : { stepKey }),
    }).finally(() => setBusy(false));
  };
  const openStep = (threadId: ThreadId, title: string) => {
    if (openInspectorPreview !== null) {
      openInspectorPreview({ type: "thread", environmentId: props.environmentId, threadId, title });
      return;
    }
    navigation.push("Thread", {
      environmentId: props.environmentId,
      threadId,
      title,
      subtitle: "",
    });
  };

  const usage = (tally: TeamFlowUsageTally) => teamFlowUsageText(m, locale, tally);
  const total = graph === null ? undefined : teamFlowRunUsage(run.progress, graph);

  const status = runStatusLabel[run.progress.status];
  const summary = m(
    msg`Team v${{ version: run.progress.version }} · ${{ status }} · ${{ finished: run.finished }}/${{ total: run.steps.length }}`,
  );

  return (
    <View layout={{ gap: 6, paddingTop: 4, paddingBottom: 4, paddingLeft: 4 }}>
      <Pressable
        onPress={() => setExpanded((open) => !open)}
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, height: 28 }}
      >
        <Icon name="person.2" size={12} color={theme.muted} />
        <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
          {summary}
        </Text>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={10} color={theme.muted} />
      </Pressable>
      {expanded ? (
        <View layout={{ gap: 6 }}>
          {total === undefined ? null : (
            <Text fontSize={12} color={theme.muted}>
              {m(msg`Total: ${{ usage: usage(total) }}`)}
            </Text>
          )}
          <ScrollView
            contentInsetAdjustmentBehavior="never"
            isNestedScrollingEnabled
            layout={{ flex: undefined, maxHeight: 224 }}
          >
            <ScrollViewContent layout={{ gap: 6 }}>
              {[...run.steps].reverse().map((step) => {
                const name =
                  (graph === null ? undefined : teamFlowStepNode(graph, step)?.name) ?? step.nodeId;
                const work = teamFlowAttemptWork(graph, step);
                const attempts = step.attempts.flatMap((attempt) => {
                  const tally = teamFlowAttemptUsage(attempt, work);
                  return tally === undefined ? [] : [{ key: attempt.key, attempt, tally }];
                });
                return (
                  <View
                    key={step.key}
                    layout={{
                      gap: 2,
                      paddingTop: 8,
                      paddingBottom: 8,
                      paddingLeft: 12,
                      paddingRight: 12,
                    }}
                    style={{ background: theme.subtle, cornerRadius: 12 }}
                  >
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <View
                        layout={{ width: 6, height: 6 }}
                        style={{
                          background: stepTone[step.status] ?? theme.muted,
                          cornerRadius: 3,
                        }}
                      />
                      <Text
                        fontSize={14}
                        color={theme.foreground}
                        numberOfLines={1}
                        layout={{ flex: 1 }}
                      >
                        {step.attempt > 1
                          ? m(msg`${{ step: name }} (attempt ${{ attempt: step.attempt }})`)
                          : name}
                      </Text>
                      <Text fontSize={12} color={theme.muted}>
                        {stepStatusLabel[step.status]}
                      </Text>
                    </View>
                    {step.error || step.summary ? (
                      <Text
                        fontSize={12}
                        color={step.error ? theme.warningForeground : theme.muted}
                        numberOfLines={2}
                      >
                        {step.error ?? step.summary ?? ""}
                      </Text>
                    ) : null}
                    {work === "script" ? (
                      <Text fontSize={12} color={theme.muted}>
                        {m(msg("No model use"))}
                      </Text>
                    ) : (
                      attempts.map(({ key, attempt, tally }) => (
                        <Text key={key} fontSize={12} color={theme.muted}>
                          {step.attempts.length > 1
                            ? m(
                                msg`Attempt ${{ attempt: attempt.attempt }}: ${{ usage: usage(tally) }}`,
                              )
                            : usage(tally)}
                        </Text>
                      ))
                    )}
                    {step.threadId !== undefined || (step.retryable && props.canOperate) ? (
                      <View layout={{ flexDirection: "row", gap: 4 }}>
                        {step.threadId !== undefined ? (
                          <Button
                            label={m(msg("Open step"))}
                            tone="text"
                            compact
                            onPress={() => openStep(step.threadId!, name)}
                          />
                        ) : null}
                        {step.retryable && props.canOperate ? (
                          <Button
                            label={actionLabel.retry}
                            tone="text"
                            compact
                            disabled={busy}
                            onPress={() => control("retry", step.key)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
          {props.canOperate && run.actions.length > 0 ? (
            <View layout={{ flexDirection: "row", gap: 8 }}>
              {run.actions.map((action) => (
                <Button
                  key={action}
                  label={actionLabel[action]}
                  tone={action === "stop" ? "danger" : "secondary"}
                  compact
                  disabled={busy}
                  onPress={() => control(action)}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** apps/mobile's teamFlowUsageText: known counts only, a missing one never shown as zero. */
function teamFlowUsageText(m: MessageResolver, locale: string, tally: TeamFlowUsageTally): string {
  const parts = teamFlowUsageMetrics(tally).map(({ metric, value }) => {
    const tokens = value.toLocaleString(locale);
    switch (metric) {
      case "inputTokens":
        return m(msg({ context: "team step usage: tokens sent to the model" })`${{ tokens }} in`);
      case "cachedInputTokens":
        return m(
          msg({ context: "team step usage: input tokens read from cache" })`${{ tokens }} cached`,
        );
      case "cacheCreationTokens":
        return m(
          msg({
            context: "team step usage: input tokens written to cache",
          })`${{ tokens }} cache write`,
        );
      case "outputTokens":
        return m(msg({ context: "team step usage: tokens the model wrote" })`${{ tokens }} out`);
      case "requests":
        return m(
          msg`${plural({ count: value }, { one: gtPart`${{ requests: tokens }} model request`, other: gtPart`${{ requests: tokens }} model requests` })}`,
        );
      case "legacyTokens":
        return m(msg`${{ tokens }} tokens`);
    }
  });
  if (parts.length === 0) return m(msg("Usage not reported"));
  const usage = parts.join(" · ");
  return tally.partial ? m(msg`${{ usage }} (incomplete)`) : usage;
}

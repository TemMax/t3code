import type {
  EnvironmentId,
  TeamFlowRunStatus,
  TeamFlowStepStatus,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import {
  currentTeamFlowRun,
  teamFlowStepNode,
  type TeamFlowControlAction,
  type TeamFlowRunView,
} from "@t3tools/client-runtime/team-flows";
import { controlTeamFlow, useTeamFlowGraph } from "../../state/team-flows";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const STEP_TONE: Partial<Record<TeamFlowStepStatus, string>> = {
  running: "bg-adaptive-indigo-600-300",
  "waiting-approval": "bg-warning-foreground",
  failed: "bg-danger-foreground",
  exhausted: "bg-warning-foreground",
  completed: "bg-success-foreground",
};

/**
 * The thread's team flow run as a compact list: each step's latest attempt with its status, and
 * the step's own thread to open. Authoring stays on web and desktop.
 */
export function TeamFlowRunPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperateThread: boolean;
}) {
  const structure = useQuietThreadStructure({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const run = structure === null ? null : currentTeamFlowRun(structure.projection.runs);
  if (run === null) return null;
  return (
    <TeamFlowRunRows
      key={run.runId}
      run={run}
      environmentId={props.environmentId}
      threadId={props.threadId}
      canOperateThread={props.canOperateThread}
    />
  );
}

function TeamFlowRunRows(props: {
  readonly run: TeamFlowRunView;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperateThread: boolean;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const { run } = props;
  const graph = useTeamFlowGraph(
    props.environmentId,
    expanded ? { flowId: run.progress.flowId, version: run.progress.version } : null,
  );

  const runStatusLabel: Record<TeamFlowRunStatus, string> = {
    running: gt({ context: "team flow run status" })`Running`,
    paused: gt({ context: "team flow run status" })`Paused`,
    "waiting-approval": gt({ context: "team flow run status" })`Waiting for you`,
    completed: gt({ context: "team flow run status" })`Done`,
    failed: gt({ context: "team flow run status" })`Failed`,
    cancelled: gt({ context: "team flow run status" })`Stopped`,
  };
  const stepStatusLabel: Record<TeamFlowStepStatus, string> = {
    pending: gt({ context: "team flow step status" })`Waiting`,
    running: gt({ context: "team flow step status" })`Running`,
    "waiting-approval": gt({ context: "team flow step status" })`Needs your decision`,
    completed: gt({ context: "team flow step status" })`Done`,
    failed: gt({ context: "team flow step status" })`Failed`,
    skipped: gt({ context: "team flow step status" })`Skipped`,
    cancelled: gt({ context: "team flow step status" })`Stopped`,
    exhausted: gt({ context: "team flow step status" })`Limit reached`,
  };
  const actionLabel: Record<TeamFlowControlAction, string> = {
    pause: gt({ context: "button: pause a team flow run" })`Pause`,
    resume: gt({ context: "button: resume a team flow run" })`Resume`,
    retry: gt({ context: "button: run a failed team step again" })`Retry`,
    stop: gt({ context: "button: stop a team flow run" })`Stop`,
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

  const status = runStatusLabel[run.progress.status];
  const summary = gt`Team v${{ version: run.progress.version }} · ${{ status }} · ${{ finished: run.finished }}/${{ total: run.steps.length }}`;

  return (
    <View
      className={cn(
        "gap-1.5 px-4 py-2",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
      )}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt`Team flow: ${{ summary }}`}
        className="flex-row items-center gap-2"
        onPress={() => setExpanded((open) => !open)}
      >
        <SymbolView name="person.2" size={12} tintColorClassName="accent-foreground-muted" />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {summary}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {expanded ? (
        <View className="gap-1.5">
          <ScrollView
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            style={{ maxHeight: 224 }}
            contentContainerClassName="gap-1.5"
          >
            {[...run.steps].reverse().map((step) => {
              const name =
                (graph === null ? undefined : teamFlowStepNode(graph, step)?.name) ?? step.nodeId;
              return (
                <View key={step.key} className="gap-0.5 rounded-xl bg-subtle px-3 py-2">
                  <View className="flex-row items-center gap-2">
                    <View
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        STEP_TONE[step.status] ?? "bg-foreground-muted",
                      )}
                    />
                    <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                      {step.attempt > 1
                        ? gt`${{ step: name }} (attempt ${{ attempt: step.attempt }})`
                        : name}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      {stepStatusLabel[step.status]}
                    </Text>
                  </View>
                  {step.error || step.summary ? (
                    <Text
                      className={cn(
                        "text-xs",
                        step.error ? "text-warning-foreground" : "text-foreground-muted",
                      )}
                      numberOfLines={2}
                    >
                      {step.error ?? step.summary}
                    </Text>
                  ) : null}
                  {step.threadId !== undefined || (step.retryable && props.canOperateThread) ? (
                    <View className="flex-row gap-1">
                      {step.threadId !== undefined ? (
                        <Button
                          label={gt`Open step`}
                          accessibilityLabel={gt`Open the thread of ${{ step: name }}`}
                          tone="text"
                          size="compact"
                          onPress={() =>
                            openLinkedThread({
                              environmentId: props.environmentId,
                              threadId: step.threadId!,
                            })
                          }
                        />
                      ) : null}
                      {step.retryable && props.canOperateThread ? (
                        <Button
                          label={actionLabel.retry}
                          accessibilityLabel={gt`Retry ${{ step: name }}`}
                          tone="text"
                          size="compact"
                          disabled={busy}
                          onPress={() => control("retry", step.key)}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
          {props.canOperateThread && run.actions.length > 0 ? (
            <View className="flex-row gap-2">
              {run.actions.map((action) => (
                <Button
                  key={action}
                  label={actionLabel[action]}
                  tone={action === "stop" ? "danger" : "secondary"}
                  size="compact"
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

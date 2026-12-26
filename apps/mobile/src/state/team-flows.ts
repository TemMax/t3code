import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TeamFlow, TeamFlowSummary } from "@t3tools/contracts/teamFlow";

import { connectionAtomRuntime } from "../connection/runtime";
import { offersTeamFlows } from "../lib/agentTeams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatThreadActivity } from "@t3tools/client-runtime/state/thread-execution";
import {
  teamFlowStatusSource,
  type TeamFlowControlAction,
  type TeamFlowStatusContext,
} from "@t3tools/client-runtime/team-flows";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { useQuietThreadShell } from "./entities";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";

/** The environment's versioned teams; undefined until loaded, or where it has none to offer. */
export function useTeamFlowCatalog(
  environmentId: EnvironmentId,
  config: ServerConfig | null | undefined,
): ReadonlyArray<TeamFlowSummary> | undefined {
  const live = useEnvironmentQuery(
    offersTeamFlows(config) ? serverEnvironment.teamFlowsLive({ environmentId, input: {} }) : null,
  );
  return live.data ?? undefined;
}

/** A run's pinned graph, read only while `enabled`; a published version never changes. */
export function useTeamFlowGraph(
  environmentId: EnvironmentId,
  pinned: { readonly flowId: string; readonly version: number } | null,
): TeamFlow | null {
  const version = useEnvironmentQuery(
    pinned === null
      ? null
      : serverEnvironment.teamFlowVersion({
          environmentId,
          input: { id: pinned.flowId, version: pinned.version },
        }),
  );
  return version.data?.graph ?? null;
}

/**
 * What the chat's status row says about the thread's live team flow run: the pinned graph for
 * names, and the report of the one agent working, read from its thread's shell.
 */
export function useTeamFlowStatusContext(
  environmentId: EnvironmentId | null,
  runs: ReadonlyArray<OrchestrationV2Run> | null,
): TeamFlowStatusContext | undefined {
  const source = environmentId === null || runs === null ? null : teamFlowStatusSource(runs);
  const version = useEnvironmentQuery(
    environmentId === null || source === null
      ? null
      : serverEnvironment.teamFlowVersion({
          environmentId,
          input: { id: source.flowId, version: source.version },
        }),
  );
  const shell = useQuietThreadShell(
    environmentId === null || source === null || source.reportThreadId === null
      ? null
      : scopeThreadRef(environmentId, source.reportThreadId),
  );
  if (source === null) return undefined;
  return {
    graph: version.data?.graph ?? null,
    report: shell?.activity ? formatThreadActivity(shell.activity) : null,
  };
}

// The server takes these from a signed-in person only; `stop` is the run's ordinary Stop.
const dispatchTeamFlowControl = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:commands:thread:team-flow-control",
  tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
});

export function controlTeamFlow(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly action: TeamFlowControlAction;
  /** With `retry`: the step attempt to run again. */
  readonly stepKey?: string;
}) {
  if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
    return Promise.resolve(undefined);
  }
  return runAtomCommand(
    appAtomRegistry,
    dispatchTeamFlowControl,
    {
      environmentId: input.environmentId,
      input: {
        type: "team-flow.control",
        commandId: CommandId.make(uuidv4()),
        threadId: input.threadId,
        runId: input.runId,
        action: input.action,
        ...(input.stepKey === undefined ? {} : { stepKey: input.stepKey }),
      },
    },
    { label: "control team flow", reportFailure: true, reportDefect: true },
  );
}

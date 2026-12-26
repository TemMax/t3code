import { useAtomValue } from "@effect/atom-react";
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
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";
import { offersTeamFlows } from "./agentTeams.ts";
import { appAtomRegistry } from "./registry.ts";
import { readEnvironmentScope, serverEnvironment } from "./server.ts";
import { environmentThreadShells } from "./threads.ts";
import { formatThreadActivity } from "@t3tools/client-runtime/state/thread-execution";
import {
  teamFlowStatusSource,
  type TeamFlowControlAction,
  type TeamFlowStatusContext,
} from "@t3tools/client-runtime/team-flows";

const NO_SHELL = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("team-flows:no-shell"),
);
const NO_RESULT = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("team-flows:none"),
);

/** apps/mobile's useTeamFlowCatalog: undefined until loaded, or where none is offered. */
export function useTeamFlowCatalog(
  environmentId: EnvironmentId,
  config: ServerConfig | null,
): ReadonlyArray<TeamFlowSummary> | undefined {
  const result = useAtomValue(
    offersTeamFlows(config)
      ? serverEnvironment.teamFlowsLive({ environmentId, input: {} })
      : NO_RESULT,
  );
  return AsyncResult.getOrElse(result, () => undefined);
}

/** A run's pinned graph, read only while asked for; a published version never changes. */
export function useTeamFlowGraph(
  environmentId: EnvironmentId,
  pinned: { readonly flowId: string; readonly version: number } | null,
): TeamFlow | null {
  const result = useAtomValue(
    pinned === null
      ? NO_RESULT
      : serverEnvironment.teamFlowVersion({
          environmentId,
          input: { id: pinned.flowId, version: pinned.version },
        }),
  );
  return AsyncResult.getOrElse(result, () => null)?.graph ?? null;
}

/**
 * What the chat's status row says about the thread's live team flow run: the pinned graph for
 * names, and the report of the one agent working, read from its thread's shell.
 */
export function useTeamFlowStatusContext(
  environmentId: EnvironmentId,
  runs: ReadonlyArray<OrchestrationV2Run> | null,
): TeamFlowStatusContext | undefined {
  const source = runs === null ? null : teamFlowStatusSource(runs);
  // The pin is rebuilt every render; its atom family keys on the id and version inside.
  const graph = useTeamFlowGraph(environmentId, source);
  const report = useAtomValue(
    source === null || source.reportThreadId === null
      ? NO_SHELL
      : environmentThreadShells.quietThreadShellAtom({
          environmentId,
          threadId: source.reportThreadId,
        }),
    (shell) => (shell?.activity ? formatThreadActivity(shell.activity) : null),
  );
  const live = source !== null;
  return useMemo(() => (live ? { graph, report } : undefined), [live, graph, report]);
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
        commandId: CommandId.make(randomUUID()),
        threadId: input.threadId,
        runId: input.runId,
        action: input.action,
        ...(input.stepKey === undefined ? {} : { stepKey: input.stepKey }),
      },
    },
    { label: "control team flow", reportFailure: true, reportDefect: true },
  );
}

import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type RunId,
  type ServerConfig,
  type TeamFlow,
  type TeamFlowSummary,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";
import { offersTeamFlows } from "./agentTeams.ts";
import { appAtomRegistry } from "./registry.ts";
import { readEnvironmentScope, serverEnvironment } from "./server.ts";
import type { TeamFlowControlAction } from "@t3tools/client-runtime/team-flows";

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

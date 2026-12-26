import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatThreadActivity } from "@t3tools/client-runtime/state/thread-execution";
import {
  teamFlowStatusSource,
  type TeamFlowStatusContext,
} from "@t3tools/client-runtime/team-flows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { TeamFlowSummary } from "@t3tools/contracts/teamFlow";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const catalogAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.teamFlowsLive({ environmentId, input: {} });

/**
 * The environment's versioned teams while `enabled`. Undefined until they load or after an
 * error, when a pick still resolves and the server decides at send.
 */
export function useTeamFlowCatalog(
  environmentId: EnvironmentId,
  enabled: boolean,
): ReadonlyArray<TeamFlowSummary> | undefined {
  return useEnvironmentQuery(enabled ? catalogAtom(environmentId) : null).data ?? undefined;
}

/** The catalog a mounted reader already holds, for a check at send time. */
export function readTeamFlowCatalog(
  environmentId: EnvironmentId,
): ReadonlyArray<TeamFlowSummary> | undefined {
  return Option.getOrUndefined(AsyncResult.value(appAtomRegistry.get(catalogAtom(environmentId))));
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

import type { EnvironmentId, TeamFlowSummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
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

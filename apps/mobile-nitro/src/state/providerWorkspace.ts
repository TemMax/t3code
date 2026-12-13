import { useAtomValue } from "@effect/atom-react";
import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  isProviderWorkspaceSnapshotScanning,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "./server.ts";

/**
 * Providers load their skills and slash commands per checkout on demand; subscribing scans the
 * cwd once and rescans when the snapshot goes stale. Shared so one cwd scans once.
 */
export const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});

const NOT_SCANNING = Atom.make(undefined);

/** Whether the skills of the provider's checkout may still arrive. */
export function useWorkspaceSkillsScanning(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId | undefined,
  cwd: string | null,
): boolean {
  return useAtomValue(
    cwd && instanceId
      ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId, cwd })
      : NOT_SCANNING,
    isProviderWorkspaceSnapshotScanning,
  );
}

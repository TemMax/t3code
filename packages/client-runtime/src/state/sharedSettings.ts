import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  CodexMcpToolApproval,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Struct from "effect/Struct";
import { msg } from "gt-i18n";
import type { ProjectGroup } from "./projectGrouping.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

// A text generation model stays on the environment it was chosen for, so it is not shared.
const SHARED_SERVER_SETTING_KEYS = [
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "sidebarProjectFoldersEnabled",
  "sidebarProjectOrder",
  "newWorktreesStartFromOrigin",
  "sourceControlWritingStyle",
] as const satisfies ReadonlyArray<keyof ServerSettings & keyof ServerSettingsPatch>;

const SHARED_KEY_SET = new Set<string>(SHARED_SERVER_SETTING_KEYS);

function splitSharedServerPatch(patch: ServerSettingsPatch): {
  sharedPatch: ServerSettingsPatch;
  localPatch: ServerSettingsPatch;
} {
  const sharedPatch: Record<string, unknown> = {};
  const localPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SHARED_KEY_SET.has(key)) {
      sharedPatch[key] = value;
    } else {
      localPatch[key] = value;
    }
  }
  return {
    sharedPatch: sharedPatch as ServerSettingsPatch,
    localPatch: localPatch as ServerSettingsPatch,
  };
}

function filterSharedServerPatch(
  patch: ServerSettingsPatch,
  settings?: ServerSettings,
): ServerSettingsPatch {
  return settings ? patch : Struct.omit(patch, ["continueThreadsAfterServerUpdate"]);
}

/**
 * Fork: shared keys go to every target (the selected environment plus each synced one),
 * the rest only to the selected environment. `canWrite` answers true while grants are unknown.
 */
export function planSharedSettingsWrites(input: {
  readonly patch: ServerSettingsPatch;
  readonly environmentId: EnvironmentId | null;
  readonly syncTargetIds: ReadonlyArray<EnvironmentId>;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: { readonly settings: ServerSettings } | null;
  }>;
  readonly canWrite: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => boolean;
}) {
  const { sharedPatch, localPatch } = splitSharedServerPatch(input.patch);
  const targets = new Set(Object.keys(sharedPatch).length > 0 ? input.syncTargetIds : []);
  if (input.environmentId && Object.keys(sharedPatch).length > 0) {
    targets.add(input.environmentId);
  }
  const writes: { environmentId: EnvironmentId; label: string; patch: ServerSettingsPatch }[] = [];
  const deniedLabels: string[] = [];
  for (const environmentId of targets) {
    const target = input.environments.find((entry) => entry.environmentId === environmentId);
    const label = target?.label ?? environmentId;
    const patch = filterSharedServerPatch(sharedPatch, target?.serverConfig?.settings);
    if (Object.keys(patch).length === 0) continue;
    if (input.canWrite(environmentId, patch)) writes.push({ environmentId, label, patch });
    else deniedLabels.push(label);
  }
  return { localPatch, sharedPatch, writes, deniedLabels, targetCount: targets.size };
}

interface SettingsEnvironmentState {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}

export function supportsSharedSettingsSync(environment: SettingsEnvironmentState): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

/** Connecting, or connected with its server config still arriving. */
export function isServerConfigPending(environment: SettingsEnvironmentState): boolean {
  return (
    environment.connection.phase === "connecting" ||
    (environment.connection.phase === "connected" && environment.serverConfig === null)
  );
}

/** Settings should say Loading, not "connect an environment": none is ready, but one is on its way. */
export function isSettingsConfigPending(environments: Iterable<SettingsEnvironmentState>): boolean {
  let pending = false;
  for (const environment of environments) {
    if (supportsSharedSettingsSync(environment)) return false;
    pending ||= isServerConfigPending(environment);
  }
  return pending;
}

/** Like `isSettingsConfigPending`, over the selected environments; a selected project waits only for its own. */
export function isSettingsScopeConfigPending(
  environments: Iterable<readonly [EnvironmentId, SettingsEnvironmentState]>,
  scope: {
    readonly selectedIds: ReadonlySet<EnvironmentId> | null;
    readonly selectedProjectKey: string | null;
    readonly projectGroups: readonly ProjectGroup[];
  },
): boolean {
  const members =
    scope.selectedProjectKey === null
      ? null
      : (scope.projectGroups.find((group) => group.key === scope.selectedProjectKey)?.members ??
        []);
  const inScope: SettingsEnvironmentState[] = [];
  for (const [environmentId, environment] of environments) {
    if (scope.selectedIds !== null && !scope.selectedIds.has(environmentId)) continue;
    if (
      members !== null &&
      !members.some((member) => member.project.environmentId === environmentId)
    ) {
      continue;
    }
    inScope.push(environment);
  }
  return isSettingsConfigPending(inScope);
}

export const T3_TOOLS_TITLE = msg("T3 Code tools");
export const alwaysAllowedCount = (count: number) => msg`${{ count }} always allowed`;

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
  }[],
  groups: readonly ProjectGroup[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => {
        const group = groups.find(({ members }) =>
          members.some(
            ({ project }) =>
              project.environmentId === environment.environmentId &&
              project.id === approval.projectId,
          ),
        );
        const local = group?.members.filter(
          ({ project }) => project.environmentId === environment.environmentId,
        );
        const checkout =
          local && local.length > 1
            ? local.find(({ project }) => project.id === approval.projectId)?.project.workspaceRoot
            : group?.label;
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        return {
          approval,
          environmentId: environment.environmentId,
          detail: [checkout ?? approval.projectId, provider, environment.label].join(" · "),
        };
      }),
  );
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: CodexMcpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, CodexMcpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: { revokeCodexMcpToolApprovals: approvals },
  }));
}

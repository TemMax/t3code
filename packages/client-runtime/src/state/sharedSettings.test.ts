import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";

import type { ProjectGroup } from "./projectGrouping.ts";
import {
  isSettingsConfigPending,
  isSettingsScopeConfigPending,
  planSharedSettingsWrites,
} from "./sharedSettings.ts";

// Upstream keeps these settings per environment; each upstream merge has dropped the fork's sync.
describe("planSharedSettingsWrites", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const environments = [
    { environmentId: laptop, label: "Laptop", serverConfig: { settings: DEFAULT_SERVER_SETTINGS } },
    { environmentId: server, label: "Server", serverConfig: null },
  ];
  const textGenerationModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.1-sol",
  };
  const sidebarProjectOrder = ["project-b", "project-a"];
  const plan = (
    environmentId: EnvironmentId | null,
    patch: Parameters<typeof planSharedSettingsWrites>[0]["patch"],
    canWrite = (_id: EnvironmentId) => true,
  ) =>
    planSharedSettingsWrites({
      patch,
      environmentId,
      syncTargetIds: [laptop, server],
      environments,
      canWrite,
    });

  it.each([laptop, null])(
    "sends the order and folders to both servers but keeps the model on %s",
    (environmentId) => {
      const result = plan(environmentId, {
        sidebarProjectOrder,
        sidebarProjectFoldersEnabled: false,
        textGenerationModelSelection,
      });
      const shared = { sidebarProjectOrder, sidebarProjectFoldersEnabled: false };
      expect(result.localPatch).toEqual({ textGenerationModelSelection });
      expect(result.writes).toEqual([
        { environmentId: laptop, label: "Laptop", patch: shared },
        { environmentId: server, label: "Server", patch: shared },
      ]);
    },
  );

  it("skips settings a server has not loaded and reports one without settings access", () => {
    const patch = { sidebarProjectOrder, continueThreadsAfterServerUpdate: true };
    expect(plan(laptop, patch).writes).toEqual([
      { environmentId: laptop, label: "Laptop", patch },
      { environmentId: server, label: "Server", patch: { sidebarProjectOrder } },
    ]);
    const denied = plan(laptop, patch, (id) => id === laptop);
    expect(denied.writes.map(({ environmentId }) => environmentId)).toEqual([laptop]);
    expect(denied.deniedLabels).toEqual(["Server"]);
    expect(plan(laptop, { textGenerationModelSelection }).writes).toEqual([]);
  });
});

const ready = { connection: { phase: "connected" as const }, serverConfig: {} };
const awaitingConfig = { connection: { phase: "connected" as const }, serverConfig: null };
const connecting = { connection: { phase: "connecting" as const }, serverConfig: null };
const offline = { connection: { phase: "offline" as const }, serverConfig: null };

describe("isSettingsConfigPending", () => {
  it("waits while an environment is connecting or its config is arriving, unless one is ready", () => {
    expect(isSettingsConfigPending([offline, connecting])).toBe(true);
    expect(isSettingsConfigPending([awaitingConfig])).toBe(true);
    expect(isSettingsConfigPending([connecting, ready])).toBe(false);
    expect(isSettingsConfigPending([offline])).toBe(false);
  });
});

describe("isSettingsScopeConfigPending", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const environments = [
    [local, connecting],
    [remote, ready],
  ] as const;
  const projectGroups = [
    { key: "app", members: [{ project: { environmentId: local } }] },
  ] as unknown as ProjectGroup[];

  it("a selected project waits for its own environments even when another is ready", () => {
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: null,
        selectedProjectKey: null,
        projectGroups,
      }),
    ).toBe(false);
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: null,
        selectedProjectKey: "app",
        projectGroups,
      }),
    ).toBe(true);
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: new Set([remote]),
        selectedProjectKey: "app",
        projectGroups,
      }),
    ).toBe(false);
  });
});

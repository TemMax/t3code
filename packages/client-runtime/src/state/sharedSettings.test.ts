import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { planSharedSettingsWrites } from "./sharedSettings.ts";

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

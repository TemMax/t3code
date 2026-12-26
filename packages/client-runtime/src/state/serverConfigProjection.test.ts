import type { PromptStashSummary } from "@t3tools/contracts/promptStash";
import {
  compactProviderModelCapabilities,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  diffServerSettingsWire,
  encodeSparseServerSettings,
} from "@t3tools/contracts/settings";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  reuseUnchanged,
  withoutEnvironmentThemes,
} from "./serverConfigProjection.ts";

describe("reuseUnchanged", () => {
  const provider = (checkedAt: string, skills: ReadonlyArray<string>) => ({
    instanceId: "claude",
    checkedAt,
    models: [{ slug: "opus", name: "Opus" }],
    skills: skills.map((name) => ({ name })),
  });

  it("takes the new value when keys or lengths change", () => {
    const previous = [provider("a", ["x"])];
    const next = reuseUnchanged(previous, [provider("a", ["x", "z"])]);
    expect(next[0]!.skills).toHaveLength(2);
    expect(next[0]!.models).toBe(previous[0]!.models);
    const dropped = reuseUnchanged({ a: 1, b: 2 }, { a: 1 });
    expect(dropped).toEqual({ a: 1 });

    const beforeModel = {
      slug: "opus",
      aliases: ["claude-opus"],
      capabilities: { reasoning: true },
      badge: "new",
    };
    const afterModel = {
      slug: "opus",
      aliases: ["claude-opus"],
      capabilities: { reasoning: true },
    };
    const pruned = reuseUnchanged(beforeModel, afterModel);
    expect(pruned).toEqual(afterModel);
    expect(pruned).not.toBe(beforeModel);
    expect(pruned).not.toBe(afterModel);
    expect(pruned.aliases).toBe(beforeModel.aliases);
    expect(pruned.capabilities).toBe(beforeModel.capabilities);
  });
});

describe("applyServerConfigProjection clientProfile", () => {
  it("keeps the client profile out of snapshots and the cache and accumulates its updates", () => {
    const entry = (value: unknown) => ({ value, changedAt: 1, by: "device" });
    const update = (entries: Record<string, ReturnType<typeof entry>>, replace: boolean) =>
      ({
        version: 1,
        type: "clientProfileUpdated",
        payload: { entries, replace },
      }) as ServerConfigStreamEvent;
    const configOf = (projection: ReturnType<typeof applyServerConfigProjection>) =>
      Option.getOrThrow(projection).config;

    let current = Option.some({
      config: {} as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    current = applyServerConfigProjection(current, update({ a: entry(1) }, true)) as typeof current;
    expect(configOf(current).clientProfile).toEqual({ a: entry(1) });

    current = applyServerConfigProjection(
      current,
      update({ b: entry(2) }, false),
    ) as typeof current;
    expect(configOf(current).clientProfile).toEqual({ a: entry(1), b: entry(2) });

    const snapshot = applyServerConfigProjection(current, {
      version: 1,
      type: "snapshot",
      config: {},
    } as unknown as ServerConfigStreamEvent);
    expect(configOf(snapshot).clientProfile).toEqual({ a: entry(1), b: entry(2) });
    expect(withoutEnvironmentThemes(configOf(snapshot)).clientProfile).toBeUndefined();

    const cleared = applyServerConfigProjection(current, update({}, true));
    expect(configOf(cleared).clientProfile).toEqual({});
  });

  it("keeps the client profile across a compact config update", () => {
    const profile = { theme: { value: "night", changedAt: 1, by: "device" } };
    const held = Option.some({
      config: {
        settings: DEFAULT_SERVER_SETTINGS,
        clientProfile: profile,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    const snapshot = applyServerConfigProjection(held, {
      version: 1,
      type: "compactSnapshot",
      config: {
        environment: { capabilities: {} },
        keybindings: [],
        issues: [],
        providers: [],
        sparseSettings: encodeSparseServerSettings(DEFAULT_SERVER_SETTINGS),
      },
    } as unknown as ServerConfigStreamEvent);
    expect(Option.getOrThrow(snapshot).config.clientProfile).toEqual(profile);

    const patched = applyServerConfigProjection(snapshot, {
      version: 1,
      type: "settingsPatched",
      payload: diffServerSettingsWire(DEFAULT_SERVER_SETTINGS, {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: true,
      }),
    });
    expect(Option.getOrThrow(patched).config.clientProfile).toEqual(profile);
  });
});

describe("applyServerConfigProjection promptStash", () => {
  it("applies prompt stash snapshots and deltas", () => {
    const summary = (id: string, createdAt: string, prompt = id): PromptStashSummary => ({
      id,
      createdAt,
      prompt,
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
      droppedFileNames: [],
    });
    const update = (
      upserted: ReadonlyArray<PromptStashSummary>,
      removedIds: ReadonlyArray<string>,
      replace: boolean,
    ): ServerConfigStreamEvent => ({
      version: 1,
      type: "promptStashUpdated",
      payload: { upserted, removedIds, replace },
    });
    const configOf = (projection: ReturnType<typeof applyServerConfigProjection>) =>
      Option.getOrThrow(projection).config;
    const first = summary("first", "2026-11-20T12:00:00.000Z");
    const second = summary("second", "2026-11-20T11:00:00.000Z");
    const third = summary("third", "2026-11-20T10:00:00.000Z");
    const changedFirst = summary("first", "2026-11-20T12:00:00.000Z", "edited");

    let current = Option.some({
      config: {} as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    current = applyServerConfigProjection(
      current,
      update([first, second], [], true),
    ) as typeof current;
    expect(configOf(current).promptStash).toEqual([first, second]);

    current = applyServerConfigProjection(
      current,
      update([changedFirst, third], ["second"], false),
    ) as typeof current;
    expect(configOf(current).promptStash).toEqual([changedFirst, third]);

    const snapshot = applyServerConfigProjection(current, {
      version: 1,
      type: "snapshot",
      config: {},
    } as unknown as ServerConfigStreamEvent);
    expect(configOf(snapshot).promptStash).toEqual([changedFirst, third]);
    expect(withoutEnvironmentThemes(configOf(snapshot)).promptStash).toBeUndefined();

    const replaced = applyServerConfigProjection(current, update([second], [], true));
    expect(configOf(replaced).promptStash).toEqual([second]);
  });
});

describe("applyServerConfigProjection environmentThemes", () => {
  it("keeps an empty theme list as the server's answer", () => {
    const themesUpdated = (themes: unknown[]) =>
      ({
        version: 1,
        type: "environmentThemesUpdated",
        payload: { themes },
      }) as unknown as ServerConfigStreamEvent;
    const snapshotEvent = {
      version: 1,
      type: "snapshot",
      config: {},
    } as unknown as ServerConfigStreamEvent;
    const configOf = (projection: ReturnType<typeof applyServerConfigProjection>) =>
      Option.getOrThrow(projection).config;

    let current = applyServerConfigProjection(Option.none(), snapshotEvent);
    expect(configOf(current).environmentThemes).toBeUndefined();

    const theme = { id: "night" };
    current = applyServerConfigProjection(current, themesUpdated([theme]));
    expect(configOf(current).environmentThemes).toEqual([theme]);

    current = applyServerConfigProjection(current, themesUpdated([]));
    expect(configOf(current).environmentThemes).toEqual([]);

    current = applyServerConfigProjection(current, snapshotEvent);
    expect(configOf(current).environmentThemes).toEqual([]);
  });
});

describe("applyServerConfigProjection provider catalogs", () => {
  const provider = (fields: Record<string, unknown>) =>
    ({
      instanceId: "claude",
      checkedAt: "a",
      models: [],
      ...fields,
    }) as unknown as ServerConfig["providers"][number];
  const projection = (providers: ServerConfig["providers"]) =>
    Option.some({
      config: { providers } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "cache" as const,
    });
  const apply = (current: ReturnType<typeof projection>, event: unknown) =>
    Option.getOrThrow(applyServerConfigProjection(current, event as ServerConfigStreamEvent)).config
      .providers[0]!;

  it("keeps held slash commands and skills when the server sends a digest in their place", () => {
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const held = provider({
      slashCommands,
      skills,
      catalogDigest: "d1",
      loadedCatalogDigest: "d1",
    });
    const sent = (fields: Record<string, unknown>) =>
      provider({ slashCommands: [], skills: [], catalogDigest: "d1", ...fields });

    const reconnected = apply(projection([held]), {
      type: "snapshot",
      config: { providers: [sent({ checkedAt: "b" })] },
    });
    expect(reconnected).toMatchObject({ checkedAt: "b", loadedCatalogDigest: "d1" });
    expect(reconnected.slashCommands).toBe(slashCommands);
    expect(reconnected.skills).toBe(skills);

    // A changed catalog keeps the stale lists; the old marker says they need a reload.
    const { slashCommands: _c, skills: _s, ...delta } = sent({ catalogDigest: "d2" });
    const changed = apply(projection([held]), {
      type: "providerStatusDeltas",
      payload: { providers: [delta] },
    });
    expect(changed).toMatchObject({ catalogDigest: "d2", loadedCatalogDigest: "d1" });
    expect(changed.skills).toBe(skills);

    // Lists cached before digests existed carry over without a marker.
    const legacy = apply(projection([provider({ slashCommands, skills })]), {
      type: "providerStatuses",
      payload: { providers: [sent({})] },
    });
    expect(legacy.slashCommands).toBe(slashCommands);
    expect(legacy.loadedCatalogDigest).toBeUndefined();
  });
});

describe("expandServerConfigStreamEvent", () => {
  it("puts profiled option descriptors back on a compact snapshot and a provider delta", () => {
    const effort = [{ id: "effort", label: "Effort", type: "boolean" }];
    const providers = [
      {
        instanceId: "claude",
        models: ["opus", "sonnet"].map((slug) => ({
          slug,
          capabilities: { optionProfileId: "p0" },
        })),
      },
    ];
    const modelCapabilityProfiles = { p0: effort };
    const expected = [
      {
        instanceId: "claude",
        models: ["opus", "sonnet"].map((slug) => ({
          slug,
          capabilities: { optionDescriptors: effort },
        })),
      },
    ];

    const snapshot = expandServerConfigStreamEvent({
      version: 1,
      type: "compactSnapshot",
      config: { providers, modelCapabilityProfiles, settings: DEFAULT_SERVER_SETTINGS },
    } as unknown as ServerConfigStreamEvent);
    expect(snapshot).toEqual({
      version: 1,
      type: "snapshot",
      config: { providers: expected, settings: DEFAULT_SERVER_SETTINGS },
    });

    const delta = expandServerConfigStreamEvent({
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers, modelCapabilityProfiles },
    } as unknown as ServerConfigStreamEvent);
    expect(delta).toEqual({
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers: expected },
    });
  });
});

describe("applyServerConfigProjection compact wire events", () => {
  it("expands compactSnapshot, settingsPatched, modelCapabilityProfiles, and keybinding overrides", () => {
    const sharedDescriptors = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        currentValue: "high",
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ],
      },
    ];
    const fullProviders = [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-04-10T00:00:00.000Z",
        models: [
          {
            slug: "claude-a",
            name: "Claude A",
            isCustom: false,
            capabilities: { optionDescriptors: sharedDescriptors },
          },
          {
            slug: "claude-b",
            name: "Claude B",
            isCustom: false,
            capabilities: { optionDescriptors: sharedDescriptors },
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ] as unknown as ServerConfig["providers"];
    const compacted = compactProviderModelCapabilities(fullProviders);
    const initialSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
      worktreesDirectory: "/worktrees",
    };

    const initial = applyServerConfigProjection(Option.none(), {
      version: 1,
      type: "compactSnapshot",
      config: {
        environment: { capabilities: {} },
        keybindings: [],
        keybindingsOverridesOnly: true,
        issues: [],
        providers: compacted.providers,
        modelCapabilityProfiles: compacted.modelCapabilityProfiles,
        sparseSettings: encodeSparseServerSettings(initialSettings),
      },
    } as unknown as ServerConfigStreamEvent);

    const projected = Option.getOrThrow(initial);
    expect(projected.latestEvent.type).toBe("snapshot");
    expect(projected.config.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
    expect(projected.config.providers).toEqual(fullProviders);
    expect(projected.config.settings).toEqual(initialSettings);

    const nextSettings = {
      ...initialSettings,
      defaultAutoPull: true,
      worktreesDirectory: "",
    };
    const patched = applyServerConfigProjection(initial, {
      version: 1,
      type: "settingsPatched",
      payload: diffServerSettingsWire(initialSettings, nextSettings),
    });
    const afterPatch = Option.getOrThrow(patched);
    expect(afterPatch.latestEvent.type).toBe("settingsUpdated");
    expect(afterPatch.config.settings).toEqual(nextSettings);

    const overrideRule = compileResolvedKeybindingsConfig([
      { key: "mod+alt+y", command: "terminal.toggle" },
    ]);
    const afterKeybindings = applyServerConfigProjection(patched, {
      version: 1,
      type: "keybindingsUpdated",
      payload: {
        keybindings: overrideRule,
        issues: [{ kind: "keybindings.invalid-entry", index: 0, message: "Bad rule" }],
        overridesOnly: true,
      },
    });
    const projectedKeybindings = Option.getOrThrow(afterKeybindings).config;
    expect(projectedKeybindings.keybindings.length).toBe(DEFAULT_RESOLVED_KEYBINDINGS.length);
    expect(
      projectedKeybindings.keybindings.filter((rule) => rule.command === "terminal.toggle"),
    ).toEqual(overrideRule);
    expect(projectedKeybindings.issues).toEqual([
      { kind: "keybindings.invalid-entry", index: 0, message: "Bad rule" },
    ]);

    const updatedProviders = [
      {
        ...fullProviders[0]!,
        checkedAt: "2026-04-10T00:05:00.000Z",
      },
    ];
    const compactedDelta = compactProviderModelCapabilities(updatedProviders);
    const afterDelta = applyServerConfigProjection(afterKeybindings, {
      version: 1,
      type: "providerStatusDeltas",
      payload: {
        providers: compactedDelta.providers,
        ...(compactedDelta.modelCapabilityProfiles === undefined
          ? {}
          : { modelCapabilityProfiles: compactedDelta.modelCapabilityProfiles }),
      },
    });
    expect(Option.getOrThrow(afterDelta).config.providers).toEqual(updatedProviders);
  });

  it("does not merge client default keybindings when server omits overridesOnly markers", () => {
    const serverFullRules = compileResolvedKeybindingsConfig([
      { key: "mod+shift+b", command: "sidebar.toggle" },
    ]);
    const initial = applyServerConfigProjection(Option.none(), {
      version: 1,
      type: "compactSnapshot",
      config: {
        environment: { capabilities: {} },
        keybindings: serverFullRules,
        issues: [],
        providers: [],
        settings: DEFAULT_SERVER_SETTINGS,
      },
    } as unknown as ServerConfigStreamEvent);
    expect(Option.getOrThrow(initial).config.keybindings).toEqual(serverFullRules);

    const updatedServerFullRules = compileResolvedKeybindingsConfig([
      { key: "mod+alt+b", command: "sidebar.toggle" },
    ]);
    const updated = applyServerConfigProjection(initial, {
      version: 1,
      type: "keybindingsUpdated",
      payload: {
        keybindings: updatedServerFullRules,
        issues: [],
      },
    });
    expect(Option.getOrThrow(updated).config.keybindings).toEqual(updatedServerFullRules);
  });
});

describe("applyServerConfigProjection discoveryUpdated", () => {
  it("merges discovery fields without disturbing unrelated config sections and clears stale reveal fields", () => {
    const providers = [{ instanceId: "claude" }] as unknown as ServerConfig["providers"];
    const settings = DEFAULT_SERVER_SETTINGS;
    const initial = Option.some({
      config: {
        providers,
        settings,
        availableEditors: [],
        remoteOpenTargets: [],
        directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }],
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    const withEditors = applyServerConfigProjection(initial, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        availableEditors: ["file-manager", "zed"],
        shellRevealInFileManager: true,
        shellRevealInFileManagerKind: "file-explorer",
      },
    });
    const afterEditors = Option.getOrThrow(withEditors).config;
    expect(afterEditors.availableEditors).toEqual(["file-manager", "zed"]);
    expect(afterEditors.shellRevealInFileManager).toBe(true);
    expect(afterEditors.shellRevealInFileManagerKind).toBe("file-explorer");
    expect(afterEditors.providers).toBe(providers);
    expect(afterEditors.settings).toBe(settings);

    const withEndpoints = applyServerConfigProjection(withEditors, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        remoteOpenTargets: [{ kind: "mdns", host: "box.local" }],
        directEndpoints: [{ kind: "tailnet", httpBaseUrl: "https://box.ts.net/" }],
      },
    });
    const afterEndpoints = Option.getOrThrow(withEndpoints).config;
    expect(afterEndpoints.availableEditors).toBe(afterEditors.availableEditors);
    expect(afterEndpoints.shellRevealInFileManagerKind).toBe("file-explorer");
    expect(afterEndpoints.remoteOpenTargets).toEqual([{ kind: "mdns", host: "box.local" }]);
    expect(afterEndpoints.directEndpoints).toEqual([
      { kind: "tailnet", httpBaseUrl: "https://box.ts.net/" },
    ]);

    const repeated = applyServerConfigProjection(withEndpoints, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        directEndpoints: [{ kind: "tailnet", httpBaseUrl: "https://box.ts.net/" }],
      },
    });
    expect(Option.getOrThrow(repeated).config).toBe(afterEndpoints);

    const withoutFileManager = applyServerConfigProjection(withEndpoints, {
      version: 1,
      type: "discoveryUpdated",
      payload: { availableEditors: ["zed"] },
    });
    const afterClear = Option.getOrThrow(withoutFileManager).config;
    expect(afterClear.availableEditors).toEqual(["zed"]);
    expect(afterClear.shellRevealInFileManager).toBeUndefined();
    expect(afterClear.shellRevealInFileManagerKind).toBeUndefined();
    expect(afterClear.directEndpoints).toBe(afterEndpoints.directEndpoints);
  });
});

describe("applyServerConfigProjection checkStampsUpdated", () => {
  it("advances provider and usage-limit checkedAt stamps while keeping catalogs and unchanged entries by reference", () => {
    const models = [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }];
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const codex = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models,
      slashCommands,
      skills,
      usageLimits: {
        checkedAt: "2026-10-25T00:00:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 20 }],
      },
      versionAdvisory: {
        latestVersion: "1.0.0",
        status: "current",
        checkedAt: "2026-10-25T00:00:00.000Z",
      },
    } as unknown as ServerConfig["providers"][number];
    const claude = {
      ...codex,
      instanceId: "claudeAgent",
      driver: "claudeAgent",
    } as unknown as ServerConfig["providers"][number];
    const hubAccounts = [
      {
        id: "acc-1",
        driver: "codex",
        models: ["gpt-5"],
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
        },
      },
      {
        id: "acc-2",
        driver: "claudeAgent",
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
        },
      },
    ];
    const initial = Option.some({
      config: {
        providers: [codex, claude],
        usageLimitSources: [
          {
            id: "hub",
            kind: "cliproxy",
            label: "Hub",
            checkedAt: "2026-10-25T00:00:00.000Z",
            accounts: hubAccounts,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    const updated = applyServerConfigProjection(initial, {
      version: 1,
      type: "checkStampsUpdated",
      payload: {
        providers: [
          {
            instanceId: "codex" as ServerConfig["providers"][number]["instanceId"],
            checkedAt: "2026-10-25T00:05:00.000Z",
            usageLimitsCheckedAt: "2026-10-25T00:05:00.000Z",
            versionAdvisoryCheckedAt: "2026-10-25T00:05:00.000Z",
          },
        ],
        usageLimitSources: [
          {
            id: "hub" as NonNullable<ServerConfig["usageLimitSources"]>[number]["id"],
            checkedAt: "2026-10-25T00:05:00.000Z",
            accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-10-25T00:05:00.000Z" }],
          },
        ],
      },
    });
    const config = Option.getOrThrow(updated).config;
    expect(config.providers[0]?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.providers[0]?.usageLimits?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.providers[0]?.versionAdvisory?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.providers[0]?.models).toBe(models);
    expect(config.providers[0]?.slashCommands).toBe(slashCommands);
    expect(config.providers[0]?.skills).toBe(skills);
    expect(config.providers[1]).toBe(claude);
    expect(config.usageLimitSources?.[0]?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.usageLimitSources?.[0]?.accounts[0]?.usageLimits.checkedAt).toBe(
      "2026-10-25T00:05:00.000Z",
    );
    expect(config.usageLimitSources?.[0]?.accounts[0]?.models).toBe(hubAccounts[0]?.models);
    expect(config.usageLimitSources?.[0]?.accounts[1]).toBe(hubAccounts[1]);

    // A no-op stamp preserves the exact config reference.
    const unchanged = applyServerConfigProjection(updated, {
      version: 1,
      type: "checkStampsUpdated",
      payload: {
        providers: [
          {
            instanceId: "codex" as ServerConfig["providers"][number]["instanceId"],
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        ],
      },
    });
    expect(Option.getOrThrow(unchanged).config).toBe(config);
  });
});

describe("applyServerConfigProjection usageLimitSourcesUpdated", () => {
  type Source = NonNullable<ServerConfig["usageLimitSources"]>[number];
  const source = (usedPercent: number) =>
    ({
      id: "hub",
      kind: "cliproxy",
      label: "Hub",
      checkedAt: "2026-10-25T00:00:00.000Z",
      accounts: [
        {
          id: "acc-1",
          driver: "codex",
          usageLimits: {
            checkedAt: "2026-10-25T00:00:00.000Z",
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
          },
        },
      ],
    }) as unknown as Source;
  const update = (sources: ReadonlyArray<Source>) =>
    ({ version: 1, type: "usageLimitSourcesUpdated", payload: { sources } }) as const;

  it("keeps the projection on unchanged sources and omits the key when they clear", () => {
    const snap = {
      version: 1,
      type: "snapshot",
      config: {
        environment: { capabilities: {} },
        providers: [],
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig,
    } as const;
    const initial = applyServerConfigProjection(Option.none(), snap);
    expect(applyServerConfigProjection(initial, update([]))).toBe(initial);

    const populated = applyServerConfigProjection(initial, update([source(20)]));
    expect(applyServerConfigProjection(populated, update([source(20)]))).toBe(populated);

    const changed = applyServerConfigProjection(populated, update([source(35)]));
    expect(changed).not.toBe(populated);

    const cleared = applyServerConfigProjection(changed, update([]));
    const clearedConfig = Option.getOrThrow(cleared).config;
    expect(Object.hasOwn(clearedConfig, "usageLimitSources")).toBe(false);
    // A reconnect snapshot must reuse the cleared config, which an `undefined` key would defeat.
    const resnapped = applyServerConfigProjection(cleared, snap);
    expect(Option.getOrThrow(resnapped).config).toBe(clearedConfig);
  });
});

import {
  newestAgentSidebarRowLayout,
  sidebarRowLayoutEditedAt,
} from "@t3tools/client-runtime/thread-row-layout";

import { preferencesSync } from "../clientProfile/preferencesSync";
import { themeProfileValuesForDefault } from "../clientProfile/themeSource";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentServerConfigsAtom, themeServerSettingsAtom } from "../state/server";
import { getThemeDefinition, singleAppearanceOf, subscribeToCustomThemes } from "../themePalette";
import { getClientSettings, persistClientSettingsUpdate } from "./useSettings";
import { getThemeSnapshot, setAppearanceMode, setTheme } from "./useTheme";

const APPLIED_DEFAULT_THEME_STORAGE_PREFIX = "t3code:default-theme-applied:v2:";
const APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX = "t3code:default-appearance-applied:v1:";
// The synced profile names the stock palette in both halves; see clientProfile/themeSource.
const STOCK_THEME_PROFILE_VALUES = { themeLight: "t3-code", themeDark: "t3-code" };

/** Include set time so reasserting the same theme still applies. */
export function defaultThemeGeneration(theme: string, setAt: string): string {
  return setAt.length > 0 ? `${theme}@${setAt}` : theme;
}

export function defaultThemeToApply(input: {
  readonly environmentId: string | null;
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly appliedGeneration: string | null;
  readonly resolves: boolean;
}): string | null {
  // Empty with a set time means the stock theme was set; with none, no theme was.
  if (input.environmentId === null) return null;
  if (input.defaultTheme.length === 0 && input.defaultThemeSetAt.length === 0) return null;
  const generation = defaultThemeGeneration(input.defaultTheme, input.defaultThemeSetAt);
  if (input.appliedGeneration === generation) return null;
  // The setting and the palette it names arrive independently, so an id that
  // does not resolve yet is not a failure -- adoption re-checks when the
  // published set changes.
  if (!input.resolves) return null;
  return generation;
}

export function defaultThemeChangedAt(setAt: string): number {
  const parsed = Date.parse(setAt);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** A single-appearance theme sets its own mode unless a mode was set with it or after it. */
function themeSetsOwnMode(input: {
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: string;
  readonly defaultAppearanceSetAt: string;
}): boolean {
  // ISO timestamps from one server compare correctly as strings.
  return input.defaultAppearance === "" || input.defaultAppearanceSetAt < input.defaultThemeSetAt;
}

function readAppliedGeneration(storageKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeAppliedGeneration(storageKey: string, generation: string): boolean {
  try {
    window.localStorage.setItem(storageKey, generation);
    return true;
  } catch {
    return false;
  }
}

async function adoptDefaultThemeOnce(): Promise<void> {
  if (typeof window === "undefined") return;
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (environmentId === null) return;
  const settings = appAtomRegistry.get(themeServerSettingsAtom);
  const { defaultTheme, defaultThemeSetAt } = settings;
  const definition = getThemeDefinition(defaultTheme);
  const storageKey = `${APPLIED_DEFAULT_THEME_STORAGE_PREFIX}${environmentId}`;
  const generation = defaultThemeToApply({
    environmentId,
    defaultTheme,
    defaultThemeSetAt,
    appliedGeneration: readAppliedGeneration(storageKey),
    resolves: definition !== null || defaultTheme === "",
  });
  if (generation === null) return;

  const values =
    definition === null
      ? STOCK_THEME_PROFILE_VALUES
      : themeProfileValuesForDefault(defaultTheme, themeSetsOwnMode(settings));
  if (values === null) return;
  const result = await preferencesSync.adoptExternalChange({
    environmentId,
    values,
    changedAt: defaultThemeChangedAt(defaultThemeSetAt),
  });
  if (result === "waiting") return;
  if (result === "off") {
    if (definition === null) {
      // The stock theme keeps the client's own light, dark, or system mode.
      if (!setTheme(getThemeSnapshot().appearanceMode)) return;
    } else {
      // A single-appearance theme needs both preference and appearance writes to take effect.
      if (!setTheme(defaultTheme)) return;
      const half = singleAppearanceOf(definition);
      // Only record adoption after both writes succeed, so an appearance failure remains retryable.
      if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
    }
  }
  writeAppliedGeneration(storageKey, generation);
}

/** Like the theme, the environment's mode applies once per set, then local choices win. */
async function adoptDefaultAppearanceOnce(): Promise<boolean> {
  if (typeof window === "undefined") return true;
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (environmentId === null) return true;
  const { defaultAppearance, defaultAppearanceSetAt } =
    appAtomRegistry.get(themeServerSettingsAtom);
  const storageKey = `${APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX}${environmentId}`;
  const generation = defaultThemeToApply({
    environmentId,
    defaultTheme: defaultAppearance,
    defaultThemeSetAt: defaultAppearanceSetAt,
    appliedGeneration: readAppliedGeneration(storageKey),
    resolves: true,
  });
  if (generation === null || defaultAppearance === "") return true;
  const result = await preferencesSync.adoptExternalChange({
    environmentId,
    values: { themeMode: defaultAppearance },
    changedAt: defaultThemeChangedAt(defaultAppearanceSetAt),
  });
  if (result === "waiting") return false;
  if (result === "off" && !setAppearanceMode(defaultAppearance)) return false;
  return writeAppliedGeneration(storageKey, generation);
}

// The newest set queued, so repeated config pushes do not queue it again while it saves.
let pendingSidebarRowLayoutSetAt = "";
let sidebarRowLayoutAdoption: Promise<void> = Promise.resolve();

/**
 * Like the theme, an agent's sidebar row layout applies once per set, then local edits win. Read
 * from every connected server, so hosted web, which has no local environment, adopts it too.
 */
function adoptAgentSidebarRowLayout(): void {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const newest = newestAgentSidebarRowLayout(
    configs.values(),
    getClientSettings().sidebarRowLayoutSetAt,
  );
  if (newest === null || newest.setAt <= pendingSidebarRowLayoutSetAt) return;
  const environmentId = [...configs].find(
    ([, config]) => config.settings.defaultSidebarRowLayoutSetAt === newest.setAt,
  )?.[0];
  if (environmentId === undefined) return;
  pendingSidebarRowLayoutSetAt = newest.setAt;
  // Retried on the next config or sync status change, or launch.
  const retryLater = () => {
    if (pendingSidebarRowLayoutSetAt === newest.setAt) pendingSidebarRowLayoutSetAt = "";
  };
  sidebarRowLayoutAdoption = (async () => {
    // Synced preferences stamp the set with its own time, so a later edit on another device wins.
    const result = await preferencesSync.adoptExternalChange({
      environmentId,
      values: { sidebarRowLayout: newest.layout, sidebarRowLayoutSetAt: newest.setAt },
      changedAt: defaultThemeChangedAt(newest.setAt),
    });
    if (result === "waiting") return retryLater();
    if (result !== "off") return;
    // Compared again once queued, so a local edit saved meanwhile still wins.
    await persistClientSettingsUpdate((settings) =>
      settings.sidebarRowLayoutSetAt >= newest.setAt
        ? settings
        : { ...settings, sidebarRowLayout: newest.layout, sidebarRowLayoutSetAt: newest.setAt },
    );
  })().catch(retryLater);
}

/** Resolves once the sidebar row layout adoption last started ends. */
export function sidebarRowLayoutAdoptionSettled(): Promise<void> {
  return sidebarRowLayoutAdoption;
}

/** The time to store with a layout edited or reset in this client's Settings. */
export function localSidebarRowLayoutSetAt(): string {
  return sidebarRowLayoutEditedAt(
    getClientSettings().sidebarRowLayoutSetAt,
    new Date().toISOString(),
  );
}

let adopting = false;
let rerunQueued = false;

async function adoptDefaults(): Promise<void> {
  if (adopting) {
    rerunQueued = true;
    return;
  }
  adopting = true;
  try {
    do {
      rerunQueued = false;
      try {
        // Mode first, so a newer single-appearance theme can still set its own mode
        // and the stock theme keeps the adopted mode rather than the one before it.
        if (await adoptDefaultAppearanceOnce()) await adoptDefaultThemeOnce();
      } catch (cause) {
        console.warn("Default theme adoption failed", cause);
      }
    } while (rerunQueued);
  } finally {
    adopting = false;
  }
}

/**
 * Applies the theme environment's default theme once per generation. Start it after the
 * environment theme sync so a first-run client adopting the environment's own theme finds it
 * already in the library; it re-checks when published or custom palettes change, so a theme
 * that resolves late still applies.
 */
export function startDefaultThemeAdoption(): () => void {
  const adopt = () => void adoptDefaults();
  const unsubscribes = [
    appAtomRegistry.subscribe(localEnvironmentIdAtom, adopt),
    appAtomRegistry.subscribe(themeServerSettingsAtom, adopt),
    appAtomRegistry.subscribe(preferencesSync.statusAtom, adopt),
    subscribeToCustomThemes(adopt),
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adoptAgentSidebarRowLayout),
    appAtomRegistry.subscribe(preferencesSync.statusAtom, adoptAgentSidebarRowLayout),
  ];
  adopt();
  adoptAgentSidebarRowLayout();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

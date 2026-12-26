import {
  ChatWidth,
  SidebarProjectGroupingMode,
  ToolCallVisibility,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { DEFAULT_LOCALE } from "../i18n/locales";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../lib/followUpBehavior";
import {
  getRegisteredMobileTheme,
  isUsableMobileThemeForAppearance,
} from "../lib/mobileThemeRegistry";
import {
  createMobileThemeSelectionPatch,
  MOBILE_THEME_IDS,
  normalizeMobileThemeMode,
  resolveMobileThemeIds,
  type MobileThemeAppearance,
  type MobileThemeId,
  type MobileThemeMode,
} from "../lib/mobileTheme";
import type { Preferences } from "../persistence/mobile-preferences";
import {
  mobileProjectGroupingModePatch,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";

const isToolCallVisibility = Schema.is(ToolCallVisibility);
const isGroupingMode = Schema.is(SidebarProjectGroupingMode);
const isChatWidth = Schema.is(ChatWidth);

function syncableThemeId(
  value: unknown,
  appearance: MobileThemeAppearance,
): MobileThemeId | undefined {
  if (typeof value !== "string" || value === "material-you") return undefined;
  if ((MOBILE_THEME_IDS as readonly string[]).includes(value)) return value;
  const registered = getRegisteredMobileTheme(value);
  return registered !== null && isUsableMobileThemeForAppearance(registered, appearance)
    ? value
    : undefined;
}

export function readMobileProfileValues(preferences: Preferences): Record<string, unknown> {
  const themeIds = resolveMobileThemeIds(preferences);
  return {
    themeMode: normalizeMobileThemeMode(preferences.themeMode),
    ...(themeIds.light === "material-you" ? {} : { themeLight: themeIds.light }),
    ...(themeIds.dark === "material-you" ? {} : { themeDark: themeIds.dark }),
    toolCallVisibility: preferences.toolCallVisibility ?? "showAll",
    followUpBehavior: preferences.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR,
    mathRenderingEnabled: preferences.mathRenderingEnabled === true,
    sidebarProjectGroupingMode:
      resolveMobileProjectGroupingSettings(preferences).sidebarProjectGroupingMode,
    sidebarWorkingShelfEnabled: preferences.workingShelfEnabled !== false,
    chatWidth: preferences.chatWidth ?? "comfortable",
    boringSidebarEnabled: preferences.boringSidebarEnabled === true,
    language: preferences.language ?? DEFAULT_LOCALE,
    usageLimitsShowUsed: preferences.usageLimitsShowUsed === true,
    openThreadsAtLastUserMessage: preferences.openThreadsAtLastUserMessage === true,
    sidebarThreadGroupTint: preferences.sidebarThreadGroupTint === true,
  };
}

export function mobileProfilePatch(
  preferences: Preferences,
  values: Readonly<Record<string, unknown>>,
  systemAppearance: "light" | "dark",
): Partial<Preferences> {
  const patch: { -readonly [K in keyof Preferences]: Preferences[K] } = {};

  const mode: MobileThemeMode | undefined =
    values.themeMode === "system" || values.themeMode === "light" || values.themeMode === "dark"
      ? values.themeMode
      : undefined;
  if (mode !== undefined) patch.themeMode = mode;

  const light = syncableThemeId(values.themeLight, "light");
  const dark = syncableThemeId(values.themeDark, "dark");
  if (light !== undefined || dark !== undefined) {
    const effectiveMode = mode ?? normalizeMobileThemeMode(preferences.themeMode);
    const active: MobileThemeAppearance =
      effectiveMode === "system" ? systemAppearance : effectiveMode;
    let themeIds = resolveMobileThemeIds(preferences);
    let themePatch = { ...themeIds, themeId: themeIds[active] } as Partial<Preferences>;
    for (const [appearance, id] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      if (id === undefined) continue;
      const next = createMobileThemeSelectionPatch(themeIds, active, appearance, id);
      themeIds = { light: next.lightThemeId, dark: next.darkThemeId };
      themePatch = next;
    }
    Object.assign(patch, themePatch);
  }

  if (isToolCallVisibility(values.toolCallVisibility)) {
    patch.toolCallVisibility = values.toolCallVisibility;
  }
  if (values.followUpBehavior === "queue" || values.followUpBehavior === "steer") {
    patch.followUpBehavior = values.followUpBehavior;
  }
  if (typeof values.mathRenderingEnabled === "boolean") {
    patch.mathRenderingEnabled = values.mathRenderingEnabled;
  }
  if (isGroupingMode(values.sidebarProjectGroupingMode)) {
    Object.assign(patch, mobileProjectGroupingModePatch(values.sidebarProjectGroupingMode));
  }
  if (typeof values.sidebarWorkingShelfEnabled === "boolean") {
    patch.workingShelfEnabled = values.sidebarWorkingShelfEnabled;
  }
  if (isChatWidth(values.chatWidth)) patch.chatWidth = values.chatWidth;
  if (typeof values.boringSidebarEnabled === "boolean") {
    patch.boringSidebarEnabled = values.boringSidebarEnabled;
  }
  // An unknown locale is kept: the phone shows the system language for it, like web.
  if (typeof values.language === "string" && values.language.length > 0) {
    patch.language = values.language;
  }
  if (typeof values.usageLimitsShowUsed === "boolean") {
    patch.usageLimitsShowUsed = values.usageLimitsShowUsed;
  }
  if (typeof values.openThreadsAtLastUserMessage === "boolean") {
    patch.openThreadsAtLastUserMessage = values.openThreadsAtLastUserMessage;
  }
  if (typeof values.sidebarThreadGroupTint === "boolean") {
    patch.sidebarThreadGroupTint = values.sidebarThreadGroupTint;
  }
  return patch;
}

export function applyMobileProfileValues(input: {
  readonly preferences: Preferences;
  readonly values: Readonly<Record<string, unknown>>;
  readonly systemAppearance: "light" | "dark";
  readonly write: (patch: Partial<Preferences>) => Preferences;
}): Record<string, unknown> {
  const patch = mobileProfilePatch(input.preferences, input.values, input.systemAppearance);
  const stored = Object.keys(patch).length === 0 ? input.preferences : input.write(patch);
  return Object.fromEntries(
    Object.entries(readMobileProfileValues(stored)).filter(([base]) => base in input.values),
  );
}

/** Preferences that feed the synced profile keys read above. */
const SYNCED_MOBILE_PREFERENCES = [
  "themeMode",
  "themeId",
  "lightThemeId",
  "darkThemeId",
  "editorThemes",
  "toolCallVisibility",
  "followUpBehavior",
  "mathRenderingEnabled",
  "projectGroupingEnabled",
  "projectGroupingMode",
  "workingShelfEnabled",
  "chatWidth",
  "boringSidebarEnabled",
  "language",
  "usageLimitsShowUsed",
  "openThreadsAtLastUserMessage",
  "sidebarThreadGroupTint",
] as const satisfies ReadonlyArray<keyof Preferences>;

/**
 * Phone preferences that stay on the phone, each a decision already made. A new preference
 * fails typecheck until it is added here or synced, so it gets a decision.
 */
export const DEVICE_ONLY_MOBILE_PREFERENCES = {
  readAloud: "names a server and a voice installed on this phone",
  microphones: "the microphones are this phone's hardware",
  composerEnterBehavior: "a hardware keyboard on this phone",
  baseFontSize: "font sizes never sync between phones and computers",
  markdownFontSize: "font sizes never sync between phones and computers",
  codeFontSize: "font sizes never sync between phones and computers",
  terminalFontSize: "font sizes never sync between phones and computers",
  fontId: "fonts never sync between phones and computers",
  monoFontId: "fonts never sync between phones and computers",
  codeWordBreak: "phone-only display",
  threadRowLayout: "the phone's thread card differs from a computer's sidebar row",
  threadRowLayoutSetAt: "stamps this phone's own threadRowLayout",
  threadSwipes: "swipe gestures exist only on the phone",
  threadListToggledGroups: "view state",
  notificationsOnlyWhenNeeded: "push notifications are registered per phone",
  resizeImageAttachments: "images picked from this phone's camera and library",
  dictationEnabled: "dictation uses this phone's microphone and speech service",
  rawAudioEnabled: "recordings come from this phone's microphone",
  labsWarningAccepted: "each install shows its own Labs warning",
  navigationTabOrder: "the phone's own tab bar",
  hiddenNavigationTabs: "the phone's own tab bar",
  sharedSlotTab: "the phone's own tab bar",
  androidNavigationStyle: "the phone's own tab bar",
  liveActivitiesEnabled: "phone-only feature",
  streamingHapticsEnabled: "phone-only feature",
  crashReportsEnabled: "consent is per install",
  connectionTracesEnabled: "consent is per install",
  pullRequestMergeMethod: "phone-only default; computers keep one per repository",
  reviewDefaultSection: "view state: the diff scope last picked in a review on this phone",
  pullRequestHideTestFiles: "view state",
  pullRequestHideViewedFiles: "view state",
  pullRequestActivityVisibility: "view state",
  pullRequestNewestFirst: "view state",
  pullRequestListFilters: "view state",
  pullRequestSavedViews: "view state",
  issueSavedViews: "view state",
  collapsedProjectGroups: "view state",
  threadListSettledShelfExpanded: "view state",
  threadListSnoozedShelfExpanded: "view state",
  threadListWorkingShelfExpanded: "view state",
  threadListCollapsedProjectFolders: "view state",
  threadListFilters: "view state",
  threadSearchHistory: "view state",
  workspaceSelections: "view state",
  workflowQuestionKind: "view state",
  useLastProjectForNewThreads: "follows this phone's last project",
  lastThreadProject: "follows this phone's last project",
  modelFavorites: "legacy copy; model favorites live in each server's settings",
  modelMentionOptions: "remembered per device",
  connectOnboardingOptOutAccounts: "notices seen on this phone",
  dismissedStoreUpdate: "notices seen on this phone",
  openedWrapped2026: "notices seen on this phone",
  reviewPrompt: "when this phone's store last asked for a rating",
  connectDevicesSeenThrough: "notices seen on this phone",
  hostPressureDismissals: "notices seen on this phone",
  clientProfileSync: "the sync's own record for this phone",
} as const satisfies Record<
  Exclude<keyof Preferences, (typeof SYNCED_MOBILE_PREFERENCES)[number]>,
  string
>;

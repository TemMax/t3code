export type ClientProfileOs = "mac" | "windows" | "linux";
export type ClientProfileSurface =
  | { readonly kind: "mobile" }
  | { readonly kind: "browser" | "desktop"; readonly os: ClientProfileOs };

export const CUSTOM_THEME_KEY_PREFIX = "customTheme.";

const REGISTRY = {
  everySurface: [
    "themeMode",
    "themeLight",
    "themeDark",
    "toolCallVisibility",
    "followUpBehavior",
    "mathRenderingEnabled",
    "sidebarProjectGroupingMode",
    "sidebarWorkingShelfEnabled",
    "chatWidth",
    "boringSidebarEnabled",
    "language",
    "usageLimitsShowUsed",
    "openThreadsAtLastUserMessage",
    "sidebarThreadGroupTint",
  ],
  browserAndDesktop: [
    "appearanceContrast",
    "glassOpacity",
    "panelAnimationDurationMs",
    "wordWrap",
    "timestampFormat",
    "effortDisplay",
    "environmentIdentificationMode",
    "fontSizeInterface",
    "fontSizePrompt",
    "fontSizeCode",
    "fontSizeTerminal",
    "typographyAdvanced",
    "sendShortcut",
    "composerRichTextEnabled",
    "showSkillsInSlashMenu",
    "persistComposerContextStrip",
    "proactivePanelsEnabled",
    "threadDetailsUsageEnabled",
    "threadDetailsItems",
    "threadDetailsOrder",
    "sidebarRowLayout",
    "sidebarRowLayoutSetAt",
    "htmlPreviewWidth",
    "sharedPanelWidth",
    "sideThreadOpenTarget",
    "fileLinkOpenTarget",
    "confirmTerminalClose",
    "screenReaderAnnouncements",
    "screenReaderWindowTitle",
    "speechStreaming",
    "sidebarProjectGroupingOverrides",
    "sidebarProjectSortOrder",
    "sidebarThreadSortOrder",
    "sidebarUsageBarEnabled",
    "sidebarUsageBarStyle",
    "sidebarUsageBarShape",
    "sidebarUsageBarAlignment",
    "sidebarUsageBarFocus",
    "sidebarUsageBarPaceMarks",
    "sidebarUsageBarHidden",
    "boringSidebarMultilineRows",
    "diffColorScheme",
    "diffLayout",
    "diffIgnoreWhitespace",
    "diffFilesCollapsed",
    "confirmThreadArchive",
    "confirmThreadDelete",
    "confirmThreadUnpin",
    "notificationMode",
    "notificationsOnlyWhenNeeded",
    "inAppNotificationsEnabled",
    "voiceShortcutMode",
    "speechLanguage",
    "speechTranslateToEnglish",
    "speechCustomWords",
    "speechSilenceFiltering",
    "speechRemoveFillerWords",
    "speechPostProcessingPrompt",
    "speechCorrectionWord",
    "pullRequestMergeMethodOverrides",
    "pullRequestLinksOpenInApp",
    "loadBalancingEnabled",
    "loadBalancingWeights",
  ],
  desktopOnly: [
    "confirmQuit",
    "hostRequestNotificationsEnabled",
    "autoInstallDesktopUpdates",
    "threadPopoutWindowsEnabled",
    "snapShotIncludeAccessibility",
    "snapShotPlaySound",
    "snapShotSound",
    "snapShotFlash",
    "snapShotAnimations",
    "browserDefaultViewport",
    "browserDefaultZoomFactor",
    "browserDefaultAppearance",
    "browserRecordingFrameRate",
    "browserRecordingShowKeyPresses",
    "browserRecordingShowMousePresses",
    "browserLinkTarget",
    "browserSearchEngine",
    "browserCustomSearchUrl",
    "browserAutoShowFloatingPreview",
  ],
  perOsBrowserAndDesktop: [
    "fontFamilySans",
    "fontFamilyCode",
    "fontFamilyComposer",
    "fontFamilyTerminal",
    "fontSmoothing",
    "lastEditor",
  ],
  perOsDesktopOnly: ["snapShotShortcut"],
} as const;

/**
 * Client settings that stay on the device, each a decision already made. A settings field in
 * neither this list nor the registry fails the keys test, so a new upstream setting gets a
 * decision instead of silently never syncing.
 */
export const DEVICE_ONLY_CLIENT_SETTINGS = {
  voiceMicrophone: "the microphones are this device's hardware",
  voiceMicrophones: "the microphones are this device's hardware",
  snapShotEnabled: "SnapShot needs this computer's screen recording permission",
  browserProfiles: "browser profiles hold cookies and logins",
  browserDefaultProfileId: "names a browser profile, which stays on the device",
  readAloud: "names a server and a voice installed on this device",
  broadcastMode: "hiding private details for a screen share is about this screen",
  keepRunningInTray: "keeps this computer's own server reachable after its window closes",
  telemetryTier:
    "each device's own privacy choice, which T3 Code applies to hosts by its own rules",
  telemetryTierUpdatedAt: "the time of this device's telemetry choice",
  labsWarningAccepted: "each install shows its own Labs warning",
  onboardingCompletedAt: "onboarding is per install",
  githubStarPromptDismissed: "the server already keeps it",
  favorites: "legacy copy; model favorites live in each server's settings",
  providerModelPreferences:
    "legacy copy; model order and hidden models live in each server's settings",
} as const;

const KEYS_BY_KIND = {
  mobile: [...REGISTRY.everySurface],
  browser: [
    ...REGISTRY.everySurface,
    ...REGISTRY.browserAndDesktop,
    ...REGISTRY.perOsBrowserAndDesktop,
  ],
  desktop: [
    ...REGISTRY.everySurface,
    ...REGISTRY.browserAndDesktop,
    ...REGISTRY.desktopOnly,
    ...REGISTRY.perOsBrowserAndDesktop,
    ...REGISTRY.perOsDesktopOnly,
  ],
} as const satisfies Record<ClientProfileSurface["kind"], ReadonlyArray<string>>;

const KEY_SETS = {
  mobile: new Set<string>(KEYS_BY_KIND.mobile),
  browser: new Set<string>(KEYS_BY_KIND.browser),
  desktop: new Set<string>(KEYS_BY_KIND.desktop),
};

const PER_OS_KEYS = new Set<string>([
  ...REGISTRY.perOsBrowserAndDesktop,
  ...REGISTRY.perOsDesktopOnly,
]);

export function clientProfileBaseKeys(surface: ClientProfileSurface): ReadonlyArray<string> {
  return KEYS_BY_KIND[surface.kind];
}

function isCustomThemeBase(base: string): boolean {
  return base.startsWith(CUSTOM_THEME_KEY_PREFIX) && base.length > CUSTOM_THEME_KEY_PREFIX.length;
}

export function isClientProfileBaseKey(base: string, surface: ClientProfileSurface): boolean {
  return KEY_SETS[surface.kind].has(base) || isCustomThemeBase(base);
}

export function clientProfileKeyName(base: string, surface: ClientProfileSurface): string {
  return surface.kind !== "mobile" && PER_OS_KEYS.has(base) ? `${base}@${surface.os}` : base;
}

export function clientProfileBaseName(name: string, surface: ClientProfileSurface): string | null {
  if (surface.kind !== "mobile") {
    const suffix = `@${surface.os}`;
    if (name.endsWith(suffix)) {
      const base = name.slice(0, -suffix.length);
      if (PER_OS_KEYS.has(base)) {
        return KEY_SETS[surface.kind].has(base) ? base : null;
      }
    }
  }
  if (PER_OS_KEYS.has(name)) return null;
  return isClientProfileBaseKey(name, surface) ? name : null;
}

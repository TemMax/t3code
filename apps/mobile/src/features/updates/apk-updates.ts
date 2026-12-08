import * as Predicate from "effect/Predicate";
import { requireOptionalNativeModule } from "expo";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import { m } from "../../i18n/messages";
import type { AppUpdateClient } from "./app-updates";

export interface ApkRelease {
  readonly versionCode: number;
  readonly tag: string;
  readonly url: string;
  readonly fileName: string;
}

export interface ApkUpdaterNative {
  download(url: string, fileName: string): Promise<string>;
  install(path: string): Promise<void>;
  canRequestPackageInstalls(): boolean;
  openInstallPermissionSettings(): boolean;
  addListener(
    eventName: "onInstallResult",
    listener: (event: { status: "failed" | "aborted"; message: string }) => void,
  ): { remove(): void };
}

/** Picks the newest Android APK release from GitHub's release list. */
export function selectApkUpdate(
  releases: unknown,
  installedVersionCode: number,
): ApkRelease | null {
  if (!Array.isArray(releases)) return null;
  let newest: ApkRelease | null = null;
  for (const entry of releases) {
    const release = parseApkRelease(entry);
    if (release && release.versionCode > (newest?.versionCode ?? installedVersionCode)) {
      newest = release;
    }
  }
  return newest;
}

function parseApkRelease(release: unknown): ApkRelease | null {
  if (!Predicate.isObject(release) || release.draft === true) return null;
  const { tag_name: tag, assets } = release;
  if (typeof tag !== "string" || !Array.isArray(assets)) return null;
  const version = /^android-(\d+)$/.exec(tag)?.[1];
  if (version === undefined) return null;
  const fileName = `t3code-android-${version}.apk`;
  for (const asset of assets) {
    if (!Predicate.isObject(asset) || asset.name !== fileName) continue;
    const url = asset.browser_download_url;
    if (typeof url === "string") return { versionCode: Number(version), tag, url, fileName };
  }
  return null;
}

export function createApkUpdateClient(deps: {
  readonly releasesUrl: string;
  readonly installedVersionCode: number;
  readonly fetchReleases: (url: string) => Promise<unknown>;
  readonly native: ApkUpdaterNative;
  /** Explains the "install unknown apps" permission and resolves once the user is back from it. */
  readonly requestInstallPermission: () => Promise<boolean>;
}): AppUpdateClient {
  let candidate: ApkRelease | null = null;
  let downloadedPath: string | null = null;
  return {
    isEnabled: true,
    checkForUpdateAsync: async () => {
      candidate = selectApkUpdate(
        await deps.fetchReleases(deps.releasesUrl),
        deps.installedVersionCode,
      );
      return { isAvailable: candidate !== null, isRollBackToEmbedded: false };
    },
    fetchUpdateAsync: async () => {
      if (!candidate) return { isNew: false, isRollBackToEmbedded: false };
      downloadedPath = await deps.native.download(candidate.url, candidate.fileName);
      return { isNew: true, isRollBackToEmbedded: false };
    },
    reloadAsync: async () => {
      if (downloadedPath === null) throw new Error("No downloaded APK to install.");
      if (!deps.native.canRequestPackageInstalls()) {
        const asked = await deps.requestInstallPermission();
        if (!asked || !deps.native.canRequestPackageInstalls()) {
          throw Object.assign(new Error("APK install permission not granted."), {
            code: "ERR_APK_INSTALL_ABORTED",
          });
        }
      }
      let subscription: { remove(): void } | undefined;
      // Never resolves: a successful install replaces the running app.
      const failure = new Promise<never>((_resolve, reject) => {
        subscription = deps.native.addListener("onInstallResult", (event) => {
          reject(
            event.status === "aborted"
              ? Object.assign(new Error("APK install cancelled."), {
                  code: "ERR_APK_INSTALL_ABORTED",
                })
              : Object.assign(new Error(event.message), { code: "ERR_APK_INSTALL" }),
          );
        });
      });
      try {
        // Both are awaited together so an event that beats install() is still handled.
        await Promise.all([deps.native.install(downloadedPath), failure]);
      } finally {
        subscription?.remove();
      }
    },
  };
}

async function fetchGitHubReleases(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: "application/vnd.github+json" } });
  if (!response.ok) {
    // The update flow shows this message to the user; the status is for the log.
    throw new Error(m(msg("Could not check for updates.")), {
      cause: `GitHub releases request failed with status ${response.status}`,
    });
  }
  return response.json();
}

function whenAppActive(): Promise<void> {
  if (AppState.currentState === "active") return Promise.resolve();
  return new Promise((resolve) => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      subscription.remove();
      resolve();
    });
  });
}

function whenAppReturns(): Promise<void> {
  return new Promise((resolve) => {
    let left = false;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        left = true;
        return;
      }
      if (!left) return;
      subscription.remove();
      resolve();
    });
  });
}

// Android's own permission prompt returns to the app instead of the install, so the app asks first
// and continues the install itself once the user is back from the setting.
async function requestInstallPermission(native: ApkUpdaterNative): Promise<boolean> {
  await whenAppActive();
  const Dialog = await import("../../components/ui/Dialog");
  const open = await new Promise<boolean>((resolve) => {
    Dialog.alert(
      m(msg("Allow app updates")),
      m(
        msg(
          "To install updates, T3 Code needs permission to install apps. Android opens the setting next: turn on “Allow from this source”, then come back to T3 Code.",
        ),
      ),
      [
        { onPress: () => resolve(false), style: "cancel", text: m(msg("Not now")) },
        { onPress: () => resolve(true), text: m(msg("Open Settings")) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
  if (!open || !native.openInstallPermissionSettings()) return false;
  // AppState events reach JS after this tick, so subscribing after the start misses none.
  await whenAppReturns();
  return true;
}

let apkUpdateClient: AppUpdateClient | null | undefined;

/** The fork's sideloaded Android builds update from GitHub releases; everything else gets null. */
export function resolveApkUpdateClient(): AppUpdateClient | null {
  if (apkUpdateClient === undefined) apkUpdateClient = loadApkUpdateClient();
  return apkUpdateClient;
}

function loadApkUpdateClient(): AppUpdateClient | null {
  if (Platform.OS !== "android") return null;
  const releasesUrl: unknown = Constants.expoConfig?.extra?.forkAndroidUpdates?.releasesUrl;
  if (typeof releasesUrl !== "string" || releasesUrl.length === 0) return null;
  const native = requireOptionalNativeModule<ApkUpdaterNative>("T3ApkUpdater");
  const installedVersionCode = Number(Application.nativeBuildVersion);
  if (!native || !Number.isInteger(installedVersionCode) || installedVersionCode <= 0) return null;
  return createApkUpdateClient({
    releasesUrl,
    installedVersionCode,
    fetchReleases: fetchGitHubReleases,
    native,
    requestInstallPermission: () => requestInstallPermission(native),
  });
}

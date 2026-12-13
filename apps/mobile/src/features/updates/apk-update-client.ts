import * as Predicate from "effect/Predicate";

import type { AppUpdateClient } from "./types";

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

/** Sideloaded Android builds with a releases URL get a client; everything else gets null. */
export function createForkApkUpdateClient(device: {
  readonly os: string;
  readonly extra: Readonly<Record<string, any>> | undefined;
  readonly loadNative: () => ApkUpdaterNative | null;
  readonly nativeBuildVersion: string | null;
  readonly fetchReleases: (url: string) => Promise<unknown>;
  readonly requestInstallPermission: (native: ApkUpdaterNative) => Promise<boolean>;
}): AppUpdateClient | null {
  if (device.os !== "android") return null;
  const releasesUrl: unknown = device.extra?.forkAndroidUpdates?.releasesUrl;
  if (typeof releasesUrl !== "string" || releasesUrl.length === 0) return null;
  const native = device.loadNative();
  const installedVersionCode = Number(device.nativeBuildVersion);
  if (!native || !Number.isInteger(installedVersionCode) || installedVersionCode <= 0) return null;
  return createApkUpdateClient({
    releasesUrl,
    installedVersionCode,
    fetchReleases: device.fetchReleases,
    native,
    requestInstallPermission: () => device.requestInstallPermission(native),
  });
}

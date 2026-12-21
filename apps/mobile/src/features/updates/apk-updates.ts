import { requireOptionalNativeModule } from "expo";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { getMessages, msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import { createForkApkUpdateClient, type ApkUpdaterNative } from "./apk-update-client";
import type { AppUpdateClient } from "./types";

async function fetchGitHubReleases(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: "application/vnd.github+json" } });
  if (!response.ok) {
    const m = await getMessages();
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
  const m = await getMessages();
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
  return createForkApkUpdateClient({
    os: Platform.OS,
    extra: Constants.expoConfig?.extra,
    loadNative: () => requireOptionalNativeModule<ApkUpdaterNative>("T3ApkUpdater"),
    nativeBuildVersion: Application.nativeBuildVersion,
    fetchReleases: fetchGitHubReleases,
    requestInstallPermission,
  });
}

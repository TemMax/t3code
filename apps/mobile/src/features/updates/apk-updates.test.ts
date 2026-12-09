import { describe, expect, it, vi } from "vite-plus/test";

import { createApkUpdateClient, selectApkUpdate, type ApkUpdaterNative } from "./apk-updates";

const device = vi.hoisted(() => ({
  os: "android",
  extra: {} as Record<string, unknown>,
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return device.os;
    },
  },
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: vi.fn(() => ({})) }));
vi.mock("expo-application", () => ({ nativeBuildVersion: "100" }));
vi.mock("expo-constants", () => ({
  default: {
    get expoConfig() {
      return { extra: device.extra };
    },
  },
}));

const RELEASES_URL = "https://api.github.com/repos/example/app/releases";

function release(versionCode: number, overrides: Record<string, unknown> = {}) {
  return {
    tag_name: `android-${versionCode}`,
    draft: false,
    assets: [asset(versionCode)],
    ...overrides,
  };
}

function asset(versionCode: number) {
  return {
    name: `t3code-android-${versionCode}.apk`,
    browser_download_url: `https://example.test/${versionCode}.apk`,
  };
}

type InstallListener = Parameters<ApkUpdaterNative["addListener"]>[1];

function makeNative() {
  const listeners = new Set<InstallListener>();
  const native: ApkUpdaterNative = {
    download: vi.fn(async (_url: string, fileName: string) => `/cache/${fileName}`),
    install: vi.fn(async () => {}),
    canRequestPackageInstalls: vi.fn(() => true),
    openInstallPermissionSettings: vi.fn(() => true),
    addListener: (_eventName, listener) => {
      listeners.add(listener);
      return { remove: () => void listeners.delete(listener) };
    },
  };
  return { listeners, native };
}

function makeClient(
  native: ApkUpdaterNative,
  fetchReleases: () => Promise<unknown>,
  requestInstallPermission: () => Promise<boolean> = async () => true,
) {
  return createApkUpdateClient({
    releasesUrl: RELEASES_URL,
    installedVersionCode: 100,
    fetchReleases,
    native,
    requestInstallPermission,
  });
}

describe("selectApkUpdate", () => {
  it("selectApkUpdate picks the newest android release newer than the installed build", () => {
    expect(selectApkUpdate([release(100), release(120)], 99)).toEqual({
      tag: "android-120",
      versionCode: 120,
      fileName: "t3code-android-120.apk",
      url: "https://example.test/120.apk",
    });
  });

  it("selectApkUpdate ignores drafts, desktop tags and releases without the matching APK", () => {
    const releases = [
      release(200, { draft: true }),
      release(300, { tag_name: "v0.1.15" }),
      release(150, { assets: [asset(149)] }),
      release(160, { assets: [] }),
      null,
      release(110),
    ];

    expect(selectApkUpdate(releases, 100)?.tag).toBe("android-110");
    expect(selectApkUpdate({ message: "Not Found" }, 100)).toBeNull();
  });

  it("selectApkUpdate returns null when no android release is newer than the installed build", () => {
    expect(selectApkUpdate([release(120)], 120)).toBeNull();
  });
});

describe("createApkUpdateClient", () => {
  it("checkForUpdateAsync rejects when the releases request is not OK", async () => {
    const client = makeClient(makeNative().native, async () => {
      throw new Error("403");
    });

    await expect(client.checkForUpdateAsync()).rejects.toThrow("403");
  });

  it("fetchUpdateAsync downloads the selected APK", async () => {
    const { native } = makeNative();
    const client = makeClient(native, async () => [release(120)]);

    await client.checkForUpdateAsync();

    await expect(client.fetchUpdateAsync()).resolves.toMatchObject({ isNew: true });
    expect(native.download).toHaveBeenCalledWith(
      "https://example.test/120.apk",
      "t3code-android-120.apk",
    );
  });

  it("reloadAsync rejects with ERR_APK_INSTALL_ABORTED when the install is aborted", async () => {
    const { listeners, native } = makeNative();
    native.install = vi.fn(async () => {
      queueMicrotask(() => {
        for (const listener of listeners) listener({ status: "aborted", message: "" });
      });
    });
    const client = makeClient(native, async () => [release(120)]);
    await client.checkForUpdateAsync();
    await client.fetchUpdateAsync();

    await expect(client.reloadAsync()).rejects.toMatchObject({ code: "ERR_APK_INSTALL_ABORTED" });
    expect(listeners.size).toBe(0);
  });
});

describe("install permission", () => {
  async function downloadedClient(
    native: ApkUpdaterNative,
    requestInstallPermission: () => Promise<boolean>,
  ) {
    const client = makeClient(native, async () => [release(120)], requestInstallPermission);
    await client.checkForUpdateAsync();
    await client.fetchUpdateAsync();
    return client;
  }

  it("reloadAsync asks for the install permission first and installs once it is granted", async () => {
    const { listeners, native } = makeNative();
    let granted = false;
    native.canRequestPackageInstalls = vi.fn(() => granted);
    native.install = vi.fn(async () => {
      queueMicrotask(() => {
        for (const listener of listeners) listener({ status: "failed", message: "stop" });
      });
    });
    const requestInstallPermission = vi.fn(async () => {
      granted = true;
      return true;
    });
    const client = await downloadedClient(native, requestInstallPermission);

    await expect(client.reloadAsync()).rejects.toThrow("stop");
    expect(requestInstallPermission).toHaveBeenCalledOnce();
    expect(native.install).toHaveBeenCalledWith("/cache/t3code-android-120.apk");
  });

  it("reloadAsync aborts quietly when the user declines or leaves the permission off", async () => {
    const { native } = makeNative();
    native.canRequestPackageInstalls = vi.fn(() => false);
    const declined = await downloadedClient(native, async () => false);
    const leftOff = await downloadedClient(native, async () => true);

    await expect(declined.reloadAsync()).rejects.toMatchObject({ code: "ERR_APK_INSTALL_ABORTED" });
    await expect(leftOff.reloadAsync()).rejects.toMatchObject({ code: "ERR_APK_INSTALL_ABORTED" });
    expect(native.install).not.toHaveBeenCalled();
  });
});

describe("resolveApkUpdateClient", () => {
  it("resolveApkUpdateClient returns null without the forkAndroidUpdates extra or off Android", async () => {
    const resolveWith = async (os: string, extra: Record<string, unknown>) => {
      device.os = os;
      device.extra = extra;
      vi.resetModules();
      return (await import("./apk-updates")).resolveApkUpdateClient();
    };
    const fork = { forkAndroidUpdates: { releasesUrl: RELEASES_URL } };

    expect(await resolveWith("android", fork)).not.toBeNull();
    expect(await resolveWith("android", { forkAndroidUpdates: null })).toBeNull();
    expect(await resolveWith("ios", fork)).toBeNull();
  });
});

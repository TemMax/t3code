import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  // Unset keys stay absent: app.config assigns this into process.env, which stringifies undefined.
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        "APP_VARIANT",
        "T3CODE_FORK_ANDROID",
        "T3CODE_ANDROID_VERSION_CODE",
        "T3CODE_FORK_ANDROID_RELEASES_URL",
      ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("builds the fork Android app with its own package and update source", async () => {
  vi.stubEnv("T3CODE_FORK_ANDROID", "1");
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", "29950000");
  vi.stubEnv("T3CODE_FORK_ANDROID_RELEASES_URL", undefined);
  const config = await loadConfig("production");
  expect(config.android?.package).toBe("com.temmax.t3code.mobile");
  expect(config.name).toBe("T3 Code (Beta)");
  expect(config.android?.versionCode).toBe(29950000);
  expect(config.android?.permissions).toEqual([
    "android.permission.REQUEST_INSTALL_PACKAGES",
    "android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION",
  ]);
  expect(config.android?.intentFilters).toEqual([]);
  expect(config.updates?.enabled).toBe(false);
  expect(config.extra?.forkAndroidUpdates).toEqual({
    releasesUrl: "https://api.github.com/repos/TemMax/t3code/releases?per_page=30",
  });
  expect(config.extra?.relay.url).toBeNull();
  expect(config.extra?.clerk.publishableKey).toBeNull();
});

it("keeps upstream Android settings without T3CODE_FORK_ANDROID", async () => {
  vi.stubEnv("T3CODE_FORK_ANDROID", undefined);
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", undefined);
  const config = await loadConfig("production");
  expect(config.android?.package).toBe("com.t3tools.t3code");
  expect(config.android?.permissions).toBeUndefined();
  expect(config.extra?.forkAndroidUpdates).toBeNull();
  expect(config.android?.versionCode).toBeUndefined();
});

it("rejects an invalid T3CODE_ANDROID_VERSION_CODE", async () => {
  for (const value of ["0", "12a", "2100000001"]) {
    vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", value);
    await expect(loadConfig("production")).rejects.toThrow(
      "T3CODE_ANDROID_VERSION_CODE must be a positive integer no greater than 2100000000.",
    );
  }
});

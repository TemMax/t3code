import { ClientSettingsSchema } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  clientProfileBaseKeys,
  clientProfileBaseName,
  clientProfileKeyName,
  DEVICE_ONLY_CLIENT_SETTINGS,
  isClientProfileBaseKey,
  type ClientProfileSurface,
} from "./keys.ts";

const D: ClientProfileSurface = { kind: "desktop", os: "mac" };
const B: ClientProfileSurface = { kind: "browser", os: "mac" };
const M: ClientProfileSurface = { kind: "mobile" };

describe("client profile keys", () => {
  it("maps per-OS keys to the device's OS and back", () => {
    expect(clientProfileKeyName("fontFamilyCode", D)).toBe("fontFamilyCode@mac");
    expect(clientProfileKeyName("chatWidth", B)).toBe("chatWidth");
    expect(clientProfileBaseName("fontFamilyCode@mac", B)).toBe("fontFamilyCode");
    expect(clientProfileBaseName("fontFamilyCode@windows", D)).toBeNull();
    expect(clientProfileBaseName("fontFamilyCode", D)).toBeNull();
    expect(clientProfileBaseName("chatWidth", B)).toBe("chatWidth");
    expect(clientProfileBaseName("customTheme.nightfall", B)).toBe("customTheme.nightfall");
    expect(clientProfileBaseName("customTheme.nightfall", M)).toBe("customTheme.nightfall");
    expect(clientProfileBaseName("themeLight", M)).toBe("themeLight");
    expect(clientProfileBaseName("chatWidth", M)).toBe("chatWidth");
    expect(clientProfileBaseName("snapShotShortcut@mac", B)).toBeNull();
    expect(clientProfileBaseName("unknownKey", D)).toBeNull();
  });

  it("limits each surface to its keys", () => {
    expect(clientProfileBaseKeys(M)).toHaveLength(14);
    expect(clientProfileBaseKeys(B)).toHaveLength(83);
    expect(clientProfileBaseKeys(D)).toHaveLength(103);
    expect(isClientProfileBaseKey("browserLinkTarget", D)).toBe(true);
    expect(isClientProfileBaseKey("browserLinkTarget", B)).toBe(false);
    expect(isClientProfileBaseKey("snapShotShortcut", D)).toBe(true);
    expect(isClientProfileBaseKey("snapShotShortcut", B)).toBe(false);
    expect(isClientProfileBaseKey("usageLimitsShowUsed", M)).toBe(true);
    expect(isClientProfileBaseKey("usageLimitsShowUsed", B)).toBe(true);
    expect(isClientProfileBaseKey("threadPopoutWindowsEnabled", D)).toBe(true);
    expect(isClientProfileBaseKey("threadPopoutWindowsEnabled", B)).toBe(false);
    expect(isClientProfileBaseKey("threadPopoutWindowsEnabled", M)).toBe(false);
    for (const key of Object.keys(DEVICE_ONLY_CLIENT_SETTINGS)) {
      for (const surface of [M, B, D]) {
        expect(isClientProfileBaseKey(key, surface), key).toBe(false);
      }
    }
    expect(isClientProfileBaseKey("customTheme.x", B)).toBe(true);
    expect(isClientProfileBaseKey("customTheme.", B)).toBe(false);
    expect(isClientProfileBaseKey("customTheme.x", M)).toBe(true);
    expect(isClientProfileBaseKey("customTheme.", M)).toBe(false);
  });

  it("accepts editor theme keys on the phone", () => {
    expect(isClientProfileBaseKey("customTheme.nord", M)).toBe(true);
    expect(clientProfileBaseName("customTheme.nord", M)).toBe("customTheme.nord");
  });

  it("every client setting is synced or decided to stay on the device", () => {
    const synced = new Set(clientProfileBaseKeys(D));
    const undecided = Object.keys(ClientSettingsSchema.fields).filter(
      (key) => !synced.has(key) && !Object.hasOwn(DEVICE_ONLY_CLIENT_SETTINGS, key),
    );
    expect(undecided).toEqual([]);
  });

  it("every synced settings key is a ClientSettings field", () => {
    const notSettings = new Set([
      "themeMode",
      "themeLight",
      "themeDark",
      "typographyAdvanced",
      "lastEditor",
    ]);
    for (const key of clientProfileBaseKeys(D)) {
      if (notSettings.has(key)) continue;
      expect(Object.keys(ClientSettingsSchema.fields), key).toContain(key);
    }
  });
});

import { describe, expect, it, vi } from "vite-plus/test";

import { getMobileUniwindThemeName } from "./mobileThemeRuntime";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

describe("mobileThemeRuntime", () => {
  it("uses the base Uniwind theme for themes that are not built in", () => {
    expect(getMobileUniwindThemeName("islands-dark", "dark")).toBe("dark");
    expect(getMobileUniwindThemeName("grove", "dark")).toBe("grove-dark");
  });
});

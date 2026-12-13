import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  collapsed: false,
  showTeamBlock: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });

  it("moves permissions into the overflow menu before the agent team", () => {
    const hiding = (measuredHiddenBlockCount: number, matchesDefault = false) =>
      resolveComposerControlsOwnership({
        ...base,
        matchesDefault,
        showTeamBlock: true,
        measuredHiddenBlockCount,
      });
    expect(hiding(1)).toMatchObject({ overflowShowsPermissions: true, overflowShowsTeam: false });
    expect(hiding(2)).toMatchObject({ overflowShowsPermissions: true, overflowShowsTeam: true });
    expect(hiding(1, true)).toMatchObject({
      overflowShowsPermissions: false,
      overflowShowsTeam: true,
      pickerOwnsModeShortcut: true,
    });
  });
});

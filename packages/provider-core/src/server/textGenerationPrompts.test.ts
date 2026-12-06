import { describe, expect, it } from "vite-plus/test";

import * as Schema from "effect/Schema";

import {
  buildPrContentPrompt,
  buildThreadActivityPrompt,
  sanitizeThreadActivityLabel,
} from "./textGenerationPrompts.ts";
import { normalizeCliError } from "./textGenerationUtils.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("thread activity", () => {
  it.each([
    ["  Sidebar status chip. ", "sidebar status"],
    ["fixing the android pairing reconnect flow", "fixing the"],
    ['"auth"', "auth"],
    ["", null],
    ["...", null],
    [
      "supercalifragilisticexpialidocious extraordinarily long",
      "supercalifragilisticexpialidocious",
    ],
  ])("cleans activity labels: %j", (raw, expected) => {
    expect(sanitizeThreadActivityLabel(raw)).toBe(expected);
  });

  it("puts the digest and previous label in the prompt", () => {
    const { prompt, outputSchema } = buildThreadActivityPrompt({
      digest: "ran ./gradlew assembleDebug",
      previous: { phase: "implementing", label: "pairing flow" },
    });

    expect(prompt).toContain("ran ./gradlew assembleDebug");
    expect(prompt).toContain("Previous phase: implementing");
    expect(prompt).toContain("Previous label: pairing flow");
    expect(Schema.decodeSync(outputSchema)({ phase: "testing", label: "gradle build" })).toEqual({
      phase: "testing",
      label: "gradle build",
    });
    expect(() => Schema.decodeUnknownSync(outputSchema)({ phase: "coding", label: "x" })).toThrow();
  });
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "feature/subtract",
    commitSummary: "Add subtract helper",
    diffSummary: "math.ts | 4 ++++",
    diffPatch: "+export function subtract(a: number, b: number) {",
  };
  const requiredHeadings =
    "body must be markdown and include headings '## Summary' and '## Testing'";

  it("lets custom instructions replace the default body format", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions:
          "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
      },
    });
    expect(prompt).toContain("Always leave the PR/MR description completely empty.");
    expect(prompt).not.toContain(requiredHeadings);
  });
});

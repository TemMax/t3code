import { describe, expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { readTeamFlowProposalOutput, sanitizeThreadTitle } from "./textGenerationUtils.ts";

effectIt.effect("gives a busy editor time to finish and stops a silent one", () =>
  Effect.gen(function* () {
    const encoder = new TextEncoder();
    const active = Stream.make("part\n", "result\n\n").pipe(
      Stream.mapEffect((line) => Effect.as(Effect.sleep("100 seconds"), encoder.encode(line))),
    );
    const busy = yield* Effect.forkChild(readTeamFlowProposalOutput("claude", active));
    const silent = yield* Effect.forkChild(
      Effect.flip(readTeamFlowProposalOutput("codex", Stream.never)),
    );
    yield* TestClock.adjust("151 seconds");
    expect((yield* Fiber.join(silent)).detail).toContain("no progress");
    yield* TestClock.adjust("50 seconds");
    expect(yield* Fiber.join(busy)).toBe("result");
  }),
);

describe("sanitizeThreadTitle", () => {
  it.each([{ raw: '"Fix login redirect"', expected: "Fix login redirect" }])(
    "unwraps only a quote pair around the whole title: $raw",
    ({ raw, expected }) => {
      expect(sanitizeThreadTitle(raw)).toBe(expected);
    },
  );

  it("does not split a flag at the truncation point", () => {
    const prefix = "a".repeat(115);
    expect(sanitizeThreadTitle(`${prefix}🇺🇸 and more words`)).toBe(`${prefix}...`);
  });
});

import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner, teamFlowTextUsage } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("team flow text", () => {
  it("is never offered by a generic runner, even a tool-free one", () => {
    const runner = () => Effect.die("unused");
    expect(fromRunner("test", runner, { toolFree: true }).generateTeamFlowText).toBeUndefined();
    expect(fromRunner("test", runner).generateTeamFlowText).toBeUndefined();
  });

  it("keeps unreported counters unknown and marks incomplete usage partial", () => {
    expect(
      teamFlowTextUsage({
        usageStatus: "unavailable",
        usageScope: "main_agent",
        hasSubagents: false,
      }),
    ).toBeUndefined();
    expect(
      teamFlowTextUsage({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: false,
        outputTokens: 0,
      }),
    ).toEqual({ outputTokens: 0, partial: true });
  });
});

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

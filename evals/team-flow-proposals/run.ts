#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  CodexSettings,
  ProviderInstanceId,
  TeamFlowProposalInput,
} from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  buildTeamFlowProposalPrompt,
  PROPOSAL_TIMEOUT_MS,
} from "../../apps/server/src/agentTeams/TeamFlowProposal.ts";
import * as ClaudeTextGeneration from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import * as CodexTextGeneration from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import * as ProcessRunner from "../../apps/server/src/processRunner.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { cases } from "./cases.ts";
import { gradeCase, gradeSample, type Reply } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    effort: { type: "string" },
    out: { type: "string" },
    samples: { type: "string", default: "3" },
    case: { type: "string", multiple: true },
  },
});
if (!values.model || !values.out)
  throw new Error("Use --model <claude-* or gpt-* id> --out <directory> [--samples <n>].");
const model = values.model;
const outputDirectory = values.out;
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1) throw new Error("--samples must be 1 or more.");
const selected = values.case ? cases.filter((entry) => values.case?.includes(entry.id)) : cases;
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeInput = Schema.decodeUnknownEffect(TeamFlowProposalInput);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

const makeGeneration = Effect.fn("evaluateTeamFlowProposals.generation")(function* () {
  if (model.startsWith("claude-")) {
    const generation: ProviderTextGeneration = yield* ClaudeTextGeneration.makeClaudeTextGeneration(
      yield* decodeClaudeSettings({}),
    );
    return { generation, instanceId: ProviderInstanceId.make("claudeAgent") };
  }
  if (model.startsWith("gpt-")) {
    const generation: ProviderTextGeneration = yield* CodexTextGeneration.makeCodexTextGeneration(
      yield* decodeCodexSettings({}),
    );
    return { generation, instanceId: ProviderInstanceId.make("codex") };
  }
  return yield* Effect.die(new Error(`Unsupported model ${model}. Use a claude-* or gpt-* id.`));
});

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-flow-evaluation-" });
    const { generation, instanceId } = yield* makeGeneration();
    const generate = generation.generateTeamFlowProposal;
    if (generate === undefined)
      return yield* Effect.die(new Error(`${model} cannot run tool-free.`));
    const rows = [];
    for (const entry of selected) {
      const input = yield* decodeInput(
        entry.input({
          instanceId,
          model,
          ...(values.effort && { options: [{ id: "effort", value: values.effort }] }),
        }),
      );
      const prompt = buildTeamFlowProposalPrompt(input);
      const replies: Array<Reply> = [];
      const graded = [];
      for (let sample = 0; sample < samples; sample++) {
        const result = yield* generate({
          cwd,
          prompt,
          modelSelection: input.modelSelection,
          timeoutMs: PROPOSAL_TIMEOUT_MS,
        }).pipe(Effect.result);
        if (result._tag === "Success") {
          replies.push(result.success);
          graded.push(gradeSample(entry, input, result.success));
        } else {
          // An error is a failed sample, so it must not shrink the denominator.
          graded.push({ pass: false, reason: `error: ${result.failure.detail}` });
        }
      }
      rows.push({ id: entry.id, source: entry.source, ...gradeCase(graded), graded, replies });
    }
    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(outputDirectory, "results.json"),
      yield* encodeReport(rows),
    );
    const lines = rows.map((row) => `${row.pass ? "pass" : "FAIL"}  ${row.id}  ${row.reason}`);
    const passed = rows.filter((row) => row.pass).length;
    const report = `${lines.join("\n")}\n\n${model}: ${passed}/${rows.length} cases passed\n`;
    yield* fs.writeFileString(path.join(outputDirectory, "summary.txt"), report);
    process.stdout.write(report);
  }).pipe(
    Effect.provide(
      ProcessRunner.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-flow-evaluation-state-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);

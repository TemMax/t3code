#!/usr/bin/env node
// An eval script, not server code: it runs the Claude CLI directly, with no tools.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { cases } from "./cases.ts";
import { gradeCase, gradeSample, stepView } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    out: { type: "string" },
    samples: { type: "string", default: "3" },
    case: { type: "string", multiple: true },
  },
});
if (!values.model?.startsWith("claude-") || !values.out)
  throw new Error("Use --model <claude-* id> --out <directory> [--samples <n>] [--case <id>].");
const model = values.model;
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1) throw new Error("--samples must be 1 or more.");
const selected = values.case ? cases.filter((entry) => values.case?.includes(entry.id)) : cases;
const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-flow-steps-"));

/**
 * One tool-free turn with the step's real prompt and output schema: the structured output, or
 * the plain reply of a step that asks for no output.
 */
const sample = (prompt: string, schema: object | undefined) => {
  const run = NodeChildProcess.spawnSync(
    "claude",
    [
      "-p",
      "--output-format",
      "json",
      ...(schema === undefined ? [] : ["--json-schema", JSON.stringify(schema)]),
      "--model",
      model,
      "--tools",
      "",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--permission-mode",
      "dontAsk",
    ],
    { cwd, input: prompt, encoding: "utf8", maxBuffer: 1 << 24 },
  );
  if (run.status !== 0) return { error: run.stderr.trim() || `exit ${run.status}` };
  const envelope = JSON.parse(run.stdout) as {
    structured_output?: unknown;
    result?: unknown;
    total_cost_usd?: number;
  };
  return {
    output: schema === undefined ? envelope.result : envelope.structured_output,
    cost: envelope.total_cost_usd ?? 0,
  };
};

const rows = [];
let cost = 0;
for (const entry of selected) {
  const { prompt, schema, compact } = stepView(entry);
  const graded = [];
  const outputs = [];
  for (let index = 0; index < samples; index++) {
    let stepPrompt = prompt;
    if (compact) {
      const summary = sample(compact.prompt, undefined);
      if ("error" in summary) {
        graded.push({ pass: false, reason: `summary error: ${summary.error}` });
        continue;
      }
      cost += summary.cost;
      if (typeof summary.output !== "string" || !summary.output.trim()) {
        graded.push({ pass: false, reason: "missing summary" });
        continue;
      }
      stepPrompt = compact.receive(summary.output);
    }
    const result = sample(stepPrompt, schema);
    if ("error" in result) {
      // An error is a failed sample, so it must not shrink the denominator.
      graded.push({ pass: false, reason: `error: ${result.error}` });
      continue;
    }
    cost += result.cost;
    outputs.push(result.output);
    graded.push(gradeSample(entry, result.output));
  }
  rows.push({ id: entry.id, source: entry.source, ...gradeCase(graded), graded, outputs });
}
NodeFS.rmSync(cwd, { recursive: true, force: true });
NodeFS.mkdirSync(values.out, { recursive: true });
NodeFS.writeFileSync(NodePath.join(values.out, "results.json"), JSON.stringify(rows, null, 2));
const lines = rows.map((row) => `${row.pass ? "pass" : "FAIL"}  ${row.id}  ${row.reason}`);
const passed = rows.filter((row) => row.pass).length;
const report = `${lines.join("\n")}\n\n${model}: ${passed}/${rows.length} cases passed, $${cost.toFixed(4)}\n`;
NodeFS.writeFileSync(NodePath.join(values.out, "summary.txt"), report);
process.stdout.write(report);

import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  teamFlowPick,
  teamFlowScriptApprovalQuestion,
  validateTeamFlow,
  type TeamFlow,
  type TeamFlowProgress,
  type TeamFlowStepProgress,
} from "@t3tools/contracts/teamFlow";
import { describe, expect, it } from "vite-plus/test";

import { approvalTextParts } from "./state/threadRequests.ts";
import {
  applyTeamFlowCatalogEvent,
  buildStarterTeamFlow,
  currentTeamFlowRun,
  latestTeamFlowPick,
  pickableTeamFlows,
  teamFlowAttemptUsage,
  teamFlowPickStatus,
  teamFlowRunUsage,
  teamFlowScriptApproval,
  teamFlowUsageMetrics,
} from "./teamFlows.ts";

const summary = (
  id: string,
  version: number,
  publishedAt: string,
  archivedAt: string | null = null,
) => ({
  id,
  name: id,
  version,
  publishedAt,
  archivedAt,
});

const labels = {
  lead: "Lead",
  developer: "Developer",
  reviewer: "Reviewer",
  tester: "Tester",
  advisor: "Advisor",
  start: "Message",
  route: "Triage",
  answer: "Answer",
  build: "Build",
  consult: "Consult",
  test: "Tests",
  review: "Review",
  approve: "Decision",
  output: "Result",
  questionBranch: "Question",
  taskBranch: "Task",
  reworkBranch: "Needs work",
};
const model = (slug: string) => ({ instanceId: ProviderInstanceId.make("codex"), model: slug });

describe("team flow catalog", () => {
  it("replaces on a snapshot and upserts a change", () => {
    const first = applyTeamFlowCatalogEvent(undefined, {
      type: "snapshot",
      flows: [summary("a", 1, "2026-12-01"), summary("b", 3, "2026-12-03")],
    });
    expect(first.map((flow) => flow.id)).toEqual(["b", "a"]);
    const next = applyTeamFlowCatalogEvent(first, {
      type: "upserted",
      flow: summary("a", 2, "2026-12-05", "2026-12-06"),
    });
    expect(next.map((flow) => [flow.id, flow.version])).toEqual([
      ["a", 2],
      ["b", 3],
    ]);
    expect(pickableTeamFlows(next).map((flow) => flow.id)).toEqual(["b"]);
  });

  it("keeps a pick on its version and lets a named team with the same id win", () => {
    const catalog = [summary("a", 3, "2026-12-03")];
    expect(teamFlowPickStatus(teamFlowPick("a", 1), catalog)).toMatchObject({
      pinnedVersion: 1,
      updateAvailable: true,
      archived: false,
    });
    expect(teamFlowPickStatus(teamFlowPick("a", 3), catalog)?.updateAvailable).toBe(false);
    expect(latestTeamFlowPick(catalog[0]!)).toBe(teamFlowPick("a", 3));
    expect(teamFlowPickStatus(teamFlowPick("gone", 1), catalog)?.summary).toBeUndefined();
    expect(
      teamFlowPickStatus(teamFlowPick("a", 1), catalog, [teamFlowPick("a", 1)]),
    ).toBeUndefined();
    expect(teamFlowPickStatus("team-1", catalog)).toBeUndefined();
  });
});

describe("buildStarterTeamFlow", () => {
  it("builds a valid starter with and without its optional steps", () => {
    const full = buildStarterTeamFlow({
      name: "Starter",
      labels,
      approval: true,
      models: {
        lead: model("gpt-5.5"),
        developer: model("opus"),
        reviewer: model("sonnet"),
        tester: model("opus"),
        advisor: model("fable"),
      },
    });
    expect(validateTeamFlow(full)).toEqual([]);
    expect(full.nodes.map((node) => node.id)).toEqual([
      "start",
      "route",
      "answer",
      "build",
      "consult",
      "test",
      "review",
      "approve",
      "output",
    ]);
    const bare = buildStarterTeamFlow({
      name: "Starter",
      labels,
      reworkLimit: 0,
      models: { lead: model("gpt-5.5"), developer: model("opus"), reviewer: model("sonnet") },
    });
    expect(validateTeamFlow(bare)).toEqual([]);
    expect(bare.agents.map((agent) => agent.id)).toEqual(["lead", "developer", "reviewer"]);
    expect(bare.edges.some((edge) => edge.kind === "return")).toBe(false);
  });
});

describe("team flow usage", () => {
  const starter = buildStarterTeamFlow({
    name: "Starter",
    labels,
    approval: true,
    models: { lead: model("gpt-5.5"), developer: model("opus"), reviewer: model("sonnet") },
  });
  const graph: TeamFlow = {
    ...starter,
    nodes: [
      ...starter.nodes,
      { id: "lint", name: "Lint", kind: "script", script: { path: "scripts/lint.sh" } },
    ],
  };
  const attempt = (
    nodeId: string,
    attemptNumber: number,
    fields: Partial<TeamFlowStepProgress> = {},
  ): TeamFlowStepProgress => ({
    key: `${nodeId}#${attemptNumber}`,
    nodeId,
    attempt: attemptNumber,
    status: "completed",
    startedAt: "2026-12-15T10:00:00.000Z",
    ...fields,
  });
  const progress = (steps: ReadonlyArray<TeamFlowStepProgress>): TeamFlowProgress => ({
    flowId: "flow",
    version: 1,
    status: "running",
    steps,
    edges: [],
    startedAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
  });
  const claude = {
    inputTokens: 100,
    cachedInputTokens: 60,
    cacheCreationTokens: 10,
    outputTokens: 20,
    requests: 2,
  };
  const retry = {
    inputTokens: 50,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 5,
    requests: 1,
  };

  it("adds every attempt once, keeps cache inside input and counts scripts as real zero", () => {
    const total = teamFlowRunUsage(
      progress([
        attempt("build", 1, { status: "failed", usage: claude, tokens: 120 }),
        attempt("build", 2, { usage: retry }),
        // The same attempt delivered again names the same key and counts once.
        attempt("build", 2, { usage: retry }),
        attempt("lint", 1),
        attempt("approve", 1, { status: "waiting-approval" }),
        attempt("start", 1),
      ]),
      graph,
    );
    expect(total).toEqual({
      usage: {
        inputTokens: 150,
        cachedInputTokens: 60,
        cacheCreationTokens: 10,
        outputTokens: 25,
        requests: 3,
      },
      partial: false,
    });
    expect(teamFlowUsageMetrics(total!).map(({ metric }) => metric)).toEqual([
      "inputTokens",
      "cachedInputTokens",
      "cacheCreationTokens",
      "outputTokens",
      "requests",
    ]);
    expect(teamFlowRunUsage(progress([attempt("lint", 1), attempt("lint", 2)]), graph)).toEqual({
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        requests: 0,
      },
      partial: false,
    });
    // A script beside a provider that reports no cache counts leaves those counts unshown.
    expect(
      teamFlowRunUsage(
        progress([
          attempt("lint", 1),
          attempt("review", 1, { usage: { inputTokens: 7, outputTokens: 3, requests: 1 } }),
        ]),
        graph,
      ),
    ).toEqual({ usage: { inputTokens: 7, outputTokens: 3, requests: 1 }, partial: false });
    expect(teamFlowAttemptUsage(attempt("approve", 1), "none")).toBeUndefined();
    expect(teamFlowRunUsage(progress([attempt("approve", 1)]), graph)).toBeUndefined();
  });

  it("marks totals partial for a missing first turn, unreported counters and old token counts", () => {
    const zero = attempt("build", 1, { usage: { outputTokens: 0 } });
    expect(teamFlowRunUsage(progress([zero, attempt("lint", 1)]), graph)).toEqual({
      usage: { outputTokens: 0 },
      partial: false,
    });
    expect(
      teamFlowRunUsage(progress([zero, attempt("review", 1, { usage: claude })]), graph),
    ).toEqual({ usage: claude, partial: true });
    const empty = attempt("build", 1, { usage: {} });
    const reported = attempt("review", 1, { usage: claude });
    for (const steps of [
      [empty, reported],
      [reported, empty],
    ]) {
      expect(teamFlowRunUsage(progress(steps), graph)).toEqual({ usage: claude, partial: true });
    }
    expect(teamFlowAttemptUsage({ ...empty, tokens: 10 }, "model")).toEqual({
      usage: {},
      legacyTokens: 10,
      partial: false,
    });
    expect(
      teamFlowRunUsage(
        progress([
          attempt("build", 1, { status: "failed" }),
          attempt("build", 2, { usage: claude }),
        ]),
        graph,
      ),
    ).toEqual({ usage: claude, partial: true });
    expect(
      teamFlowRunUsage(
        progress([
          attempt("build", 1, { usage: claude }),
          attempt("review", 1, { usage: { inputTokens: 7, outputTokens: 3 } }),
        ]),
        graph,
      ),
    ).toEqual({
      usage: {
        inputTokens: 107,
        cachedInputTokens: 60,
        cacheCreationTokens: 10,
        outputTokens: 23,
        requests: 2,
      },
      partial: true,
    });
    expect(
      teamFlowRunUsage(progress([attempt("review", 1, { usage: { inputTokens: 7 } })]), graph)
        ?.usage.requests,
    ).toBeUndefined();
    expect(
      teamFlowRunUsage(
        progress([attempt("build", 1, { usage: { ...claude, partial: true } })]),
        graph,
      )?.partial,
    ).toBe(true);
    expect(teamFlowRunUsage(progress([attempt("build", 1, { tokens: 900 })]), graph)).toEqual({
      usage: {},
      legacyTokens: 900,
      partial: false,
    });
    expect(
      teamFlowRunUsage(
        progress([attempt("build", 1, { tokens: 900 }), attempt("review", 1, { usage: claude })]),
        graph,
      ),
    ).toEqual({ usage: claude, legacyTokens: 900, partial: true });
  });

  it("judges an attempt without the graph only by its counts and thread", () => {
    expect(teamFlowAttemptUsage(attempt("build", 1), "model")).toEqual({
      usage: {},
      partial: true,
    });
    const { startedAt: _startedAt, ...notStarted } = attempt("build", 1, { status: "pending" });
    expect(teamFlowAttemptUsage(notStarted, "model")).toBeUndefined();
    expect(teamFlowAttemptUsage(attempt("approve", 1))).toBeUndefined();
    expect(teamFlowRunUsage(progress([attempt("approve", 1)]), null)).toBeUndefined();
  });

  it("lists each step's attempts with its latest row", () => {
    const run = currentTeamFlowRun([
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        status: "running",
        teamFlow: progress([
          attempt("build", 1, { status: "failed" }),
          attempt("review", 1),
          attempt("build", 2, { status: "running" }),
          attempt("inner", 1, { key: "sub#1/inner#1", subflowPath: ["sub"] }),
          attempt("inner", 1, { key: "sub#2/inner#1", subflowPath: ["sub"] }),
        ]),
      },
    ]);
    const build = run?.steps.find((step) => step.nodeId === "build");
    expect(build?.attempt).toBe(2);
    expect(build?.attempts.map((step) => step.key)).toEqual(["build#1", "build#2"]);
    const inner = run?.steps.find((step) => step.nodeId === "inner");
    expect(inner?.attempt).toBe(2);
    expect(inner?.attempts.map((step) => step.attempt)).toEqual([1, 2]);
    expect(inner?.key).toBe("sub#2/inner#1");
    expect(run?.progress.steps.at(-1)?.attempt).toBe(1);
  });
});

describe("teamFlowScriptApproval", () => {
  it("reads back exactly the server's question and nothing else", () => {
    const script = { path: "scripts/lint.sh", args: ["--fix", "a b", "", '"quoted"'] };
    const question = teamFlowScriptApprovalQuestion(script);
    expect(teamFlowScriptApproval(question)).toEqual(script);
    expect(teamFlowScriptApproval(teamFlowScriptApprovalQuestion({ path: "run.sh" }))).toEqual({
      path: "run.sh",
    });
    expect(teamFlowScriptApproval(question.replace("(4)", "(3)"))).toBeUndefined();
    expect(teamFlowScriptApproval(`${question}\n`)).toBeUndefined();
    expect(teamFlowScriptApproval('Approve "Decision" to go on.')).toBeUndefined();
  });

  it("reads the pinned digest back, and only a well-formed one", () => {
    const script = { path: "scripts/lint.sh", args: ["--fix"] };
    const sha256 = "ab".repeat(32);
    const question = teamFlowScriptApprovalQuestion(script, sha256);
    expect(teamFlowScriptApproval(question)).toEqual({ ...script, sha256 });
    expect(teamFlowScriptApproval(question.replace(sha256, sha256.toUpperCase()))).toBeUndefined();
    expect(teamFlowScriptApproval(question.replace(sha256, sha256.slice(1)))).toBeUndefined();
    expect(teamFlowScriptApproval(question.replace("SHA-256", "SHA-1"))).toBeUndefined();
    expect(teamFlowScriptApproval(`${question}\n`)).toBeUndefined();
  });

  it("reads back what an approval for the whole run covers", () => {
    const script = { path: "scripts/lint.sh", args: ["--fix"], approval: "run" as const };
    const sha256 = "ab".repeat(32);
    for (const reads of [["Draft", 'The "big" one'], []]) {
      const question = teamFlowScriptApprovalQuestion(script, sha256, reads);
      expect(teamFlowScriptApproval(question)).toEqual({ ...script, sha256, reads });
      expect(teamFlowScriptApproval(question.replace("every later", "one"))).toBeUndefined();
    }
  });

  it("shows the largest script question whole", () => {
    const longest = {
      path: `${"d/".repeat(119)}x`,
      args: Array.from({ length: 16 }, () => '"\\'.repeat(250)),
    };
    expect(approvalTextParts(teamFlowScriptApprovalQuestion(longest)).hiddenLength).toBe(0);
    expect(
      approvalTextParts(teamFlowScriptApprovalQuestion(longest, "f".repeat(64))).hiddenLength,
    ).toBe(0);
  });
});

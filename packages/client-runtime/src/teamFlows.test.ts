import { ProviderInstanceId, teamFlowPick, validateTeamFlow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyTeamFlowCatalogEvent,
  buildStarterTeamFlow,
  latestTeamFlowPick,
  pickableTeamFlows,
  teamFlowPickStatus,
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

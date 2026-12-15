import {
  ProviderInstanceId,
  type TeamFlow,
  TeamFlowProgress,
  teamFlowApprovalRequestId,
  validateTeamFlow,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { addStep, removeStep, stepsBefore, updateNode } from "./teamFlowEditor.logic";
import { EMPTY_SCENARIO, simulateTeamFlow, simulationChoices } from "./teamFlowSimulation.logic";

const isProgress = Schema.is(TeamFlowProgress);
const now = "2026-12-15T00:00:00.000Z";
const subflowStep = "check".repeat(8);
const gate = "approve".repeat(5);
const graph: TeamFlow = {
  name: "Run checks",
  entry: "start",
  agents: [
    {
      id: "builder",
      name: "Builder",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    },
  ],
  nodes: [
    { id: "start", kind: "start", name: "Start" },
    { id: subflowStep, kind: "subflow", name: "Review", subflowId: "checks" },
    { id: "end", kind: "output", name: "Done" },
  ],
  edges: [
    { kind: "next", from: "start", to: subflowStep },
    { kind: "next", from: subflowStep, to: "end" },
  ],
  subflows: [
    {
      id: "checks",
      name: "Checks",
      entry: "start",
      nodes: [
        { id: "start", kind: "start", name: "Start" },
        { id: "router", kind: "router", name: "Route", agentId: "builder" },
        { id: "build", kind: "agent", name: "Build", agentId: "builder" },
        { id: "helper", kind: "agent", name: "Advise", agentId: "builder" },
        { id: "test", kind: "agent", name: "Test", agentId: "builder" },
        { id: "review", kind: "agent", name: "Review", agentId: "builder" },
        { id: gate, kind: "approval", name: "Ship?" },
        { id: "end", kind: "output", name: "Done" },
      ],
      edges: [
        { kind: "next", from: "start", to: "router" },
        { kind: "next", from: "router", to: "end", when: "short" },
        { kind: "next", from: "router", to: "build", when: "long" },
        { kind: "consult", from: "build", to: "helper", limit: 1 },
        { kind: "next", from: "build", to: "test" },
        { kind: "next", from: "build", to: "review" },
        { kind: "next", from: "test", to: gate },
        { kind: "next", from: "review", to: gate },
        { kind: "return", from: gate, to: "build", limit: 1 },
        { kind: "next", from: gate, to: "end" },
      ],
    },
  ],
};
const scenario = {
  ...EMPTY_SCENARIO,
  branches: { "checks/router": "long" },
  calls: { "consult:checks/build>checks/helper": 2 },
};

describe("team simulation", () => {
  it("can turn parallel checks with the same name into distinct choices after removing their join", () => {
    const joined = removeStep(graph, "checks", gate);
    expect(validateTeamFlow(joined)).toEqual([]);
    const renamed = updateNode(joined, "checks", "review", { name: "Test" });
    const fork = addStep(
      renamed,
      "checks",
      { kind: "router", name: "Pick check", agentId: "builder" },
      { type: "after", nodeId: "build" },
    );
    expect(validateTeamFlow(fork.graph)).toEqual([]);
    const run = simulateTeamFlow(
      fork.graph,
      { ...scenario, branches: { ...scenario.branches, [`checks/${fork.nodeId}`]: "Test 2" } },
      {},
      now,
    );
    expect(
      run.some((event) => event.kind === "run" && event.nodeIds.includes("checks/review")),
    ).toBe(true);
    expect(run.some((event) => event.kind === "run" && event.nodeIds.includes("checks/test"))).toBe(
      false,
    );
    expect(run.at(-1)?.kind).toBe("completed");
  });

  it("uses the chosen inner route and respects the call limit before joining parallel work", () => {
    expect(validateTeamFlow(graph)).toEqual([]);
    expect(simulationChoices(graph).nodes.find((node) => node.id === "checks/router")?.name).toBe(
      "Checks › Route",
    );
    const short = simulateTeamFlow(graph, EMPTY_SCENARIO, {}, now);
    expect(short.at(-1)?.kind).toBe("completed");
    expect(short.some((event) => event.kind === "approval")).toBe(false);
    const long = simulateTeamFlow(graph, scenario, {}, now);
    expect(long.filter((event) => event.kind === "call")).toHaveLength(1);
    expect(long.filter((event) => event.kind === "limit")).toHaveLength(1);
    expect(
      long.filter((event) => event.kind === "run" && event.nodeIds.includes("checks/build")),
    ).toHaveLength(1);
    expect(
      long.find((event) => event.kind === "run" && event.nodeIds.length === 2)?.nodeIds,
    ).toEqual(["checks/test", "checks/review"]);
    expect(long.at(-1)?.kind).toBe("approval");
    expect(long.at(-1)?.progress.status).toBe("waiting-approval");
    const progress = long.at(-1)!.progress;
    const runId = "aaaabbbb-cccc-4000-8000-111122223333";
    expect(
      isProgress({
        ...progress,
        steps: progress.steps.map((step) =>
          step.status === "waiting-approval"
            ? { ...step, runtimeRequestId: teamFlowApprovalRequestId(runId, step.key) }
            : step,
        ),
      }),
    ).toBe(true);
  });

  it("offers a joined step only results that every route to it produced", () => {
    const agent = (id: string, kind: "agent" | "router" = "agent") =>
      ({ id, kind, name: id.toUpperCase(), agentId: "builder" }) as const;
    const joined = (fork: "router" | "agent", inputs: ReadonlyArray<string>): TeamFlow => ({
      ...graph,
      subflows: [],
      nodes: [
        { id: "start", kind: "start", name: "Start" },
        agent("fork", fork),
        agent("x"),
        agent("y"),
        { ...agent("j"), context: "selected", inputs },
        { id: "end", kind: "output", name: "Done" },
      ],
      edges: [
        { kind: "next", from: "start", to: "fork" },
        { kind: "next", from: "fork", to: "x", ...(fork === "router" ? { when: "X" } : {}) },
        { kind: "next", from: "fork", to: "y", ...(fork === "router" ? { when: "Y" } : {}) },
        { kind: "next", from: "x", to: "j" },
        { kind: "next", from: "y", to: "j" },
        { kind: "next", from: "j", to: "end" },
      ],
    });
    const names = (team: TeamFlow) => stepsBefore(team, "j").map((node) => node.id);

    const routed = joined("router", ["x"]);
    expect(names(routed)).toEqual(["fork"]);
    expect(validateTeamFlow(routed).map((issue) => issue.path)).toEqual(["nodes.j"]);
    const onY = simulateTeamFlow(routed, { ...EMPTY_SCENARIO, branches: { fork: "Y" } }, {}, now);
    expect(onY.at(-1)?.progress.status).toBe("failed");
    expect(onY.some((event) => event.kind === "run" && event.nodeIds.includes("fork"))).toBe(false);

    const parallel = joined("agent", ["x", "y"]);
    expect(names(parallel)).toEqual(["fork", "x", "y"]);
    expect(validateTeamFlow(parallel)).toEqual([]);
    const both = simulateTeamFlow(parallel, EMPTY_SCENARIO, {}, now);
    expect(both.at(-1)).toMatchObject({ kind: "completed", nodeIds: ["end"] });
    expect(both.some((event) => event.kind === "run" && event.nodeIds.includes("j"))).toBe(true);
  });

  it("asks again after a declined gate with a return, then approves or exhausts that attempt", () => {
    const first = `${subflowStep}#1/${gate}#1`;
    const second = `${subflowStep}#1/${gate}#2`;
    const retry = simulateTeamFlow(graph, scenario, { [first]: "reject" }, now);
    expect(retry.at(-1)?.decisionKey).toBe(second);
    expect(retry.filter((event) => event.kind === "return")).toHaveLength(1);
    const done = simulateTeamFlow(graph, scenario, { [first]: "reject", [second]: "approve" }, now);
    expect(done.at(-1)).toMatchObject({ kind: "completed", nodeIds: ["end"] });
    const held = simulateTeamFlow(graph, scenario, { [first]: "reject", [second]: "reject" }, now);
    expect(held.at(-1)).toMatchObject({ kind: "exhausted", progress: { status: "paused" } });
  });
});

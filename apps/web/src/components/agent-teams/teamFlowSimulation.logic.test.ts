import { teamFlowApprovalRequestId } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type TeamFlow,
  TeamFlow as TeamFlowSchema,
  TeamFlowProgress,
  validateTeamFlow,
} from "@t3tools/contracts/teamFlow";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  addStep,
  diffTeamFlows,
  isTeamFlowAsSent,
  makeAgentTextOnly,
  removeStep,
  stepsBefore,
  updateAgent,
  updateNode,
} from "./teamFlowEditor.logic";
import {
  EMPTY_SCENARIO,
  OTHER_FIELD_VALUE,
  simulateTeamFlow,
  simulationChoices,
  simulationFields,
} from "@t3tools/shared/teamFlowSimulation";

const isProgress = Schema.is(TeamFlowProgress);
const readTeamFlow = Schema.decodeUnknownSync(TeamFlowSchema);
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

    const reuse = (kind: "router" | "agent"): TeamFlow => {
      const flow = joined(kind, ["fork"]);
      return {
        ...flow,
        nodes: flow.nodes.map((node) =>
          node.id === "x" || node.id === "y"
            ? { ...node, context: "from-step", sourceStepId: "fork" }
            : node,
        ),
      };
    };
    expect(validateTeamFlow(reuse("router"))).toEqual([]);
    for (const fork of ["X", "Y"]) {
      const events = simulateTeamFlow(
        reuse("router"),
        { ...EMPTY_SCENARIO, branches: { fork } },
        {},
        now,
      );
      expect(events.at(-1)?.kind).toBe("completed");
    }
    const conflict = reuse("agent");
    expect(validateTeamFlow(conflict).map((issue) => issue.path)).toEqual([
      "nodes.x.sourceStepId",
      "nodes.y.sourceStepId",
    ]);
    const refused = simulateTeamFlow(conflict, EMPTY_SCENARIO, {}, now);
    expect(refused.at(-1)?.progress.status).toBe("failed");
    expect(refused.some((event) => event.kind === "run")).toBe(false);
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

  it("waits for a decision on each script attempt and runs nothing, text-only steps included", () => {
    const scripted: TeamFlow = {
      name: "Scripted",
      entry: "start",
      agents: [
        ...graph.agents,
        {
          id: "writer",
          name: "Writer",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          execution: "text",
        },
      ],
      nodes: [
        { id: "start", kind: "start", name: "Start" },
        { id: "build", kind: "agent", name: "Build", agentId: "builder" },
        { id: "lint", kind: "script", name: "Lint", script: { path: "scripts/lint.sh" } },
        {
          id: "sum",
          kind: "agent",
          name: "Sum",
          agentId: "writer",
          context: "compact",
          sourceStepId: "build",
        },
        { id: "end", kind: "output", name: "Done" },
      ],
      edges: [
        { kind: "next", from: "start", to: "build" },
        { kind: "next", from: "build", to: "lint" },
        { kind: "next", from: "lint", to: "sum" },
        { kind: "next", from: "sum", to: "end" },
        { kind: "return", from: "sum", to: "build", limit: 1 },
      ],
    };
    expect(validateTeamFlow(scripted)).toEqual([]);
    const fileless = {
      ...scripted,
      nodes: scripted.nodes.map(({ script: _script, ...node }) => node),
    };
    expect(simulateTeamFlow(fileless, EMPTY_SCENARIO, {}, now)).toMatchObject([
      { kind: "start" },
      { kind: "invalid", issue: { code: "agent", path: "nodes.lint.script" } },
    ]);
    const waiting = simulateTeamFlow(scripted, EMPTY_SCENARIO, {}, now);
    expect(waiting.at(-1)).toMatchObject({ kind: "approval", decisionKey: "lint#1" });
    expect(waiting.at(-1)?.progress.status).toBe("waiting-approval");
    expect(waiting.at(-1)?.progress.steps.find((step) => step.key === "lint#1")).toMatchObject({
      status: "waiting-approval",
      runtimeRequestId: teamFlowApprovalRequestId("simulation", "lint#1"),
    });

    const refused = simulateTeamFlow(scripted, EMPTY_SCENARIO, { "lint#1": "reject" }, now);
    expect(refused.at(-1)).toMatchObject({ kind: "rejected", progress: { status: "cancelled" } });

    const done = simulateTeamFlow(scripted, EMPTY_SCENARIO, { "lint#1": "approve" }, now);
    expect(done.at(-1)).toMatchObject({ kind: "completed", nodeIds: ["end"] });
    const steps = done.at(-1)!.progress.steps;
    for (const key of ["lint#1", "sum#1"])
      expect(steps.find((step) => step.key === key)).not.toHaveProperty("threadId");
    expect(steps.find((step) => step.key === "build#1")?.threadId).toBe("simulation:build#1");

    // A send-back reruns the script, which asks again rather than reusing the first approval.
    const back = simulateTeamFlow(
      scripted,
      { ...EMPTY_SCENARIO, returns: { "return:sum>build": 1 } },
      { "lint#1": "approve" },
      now,
    );
    expect(back.at(-1)).toMatchObject({ kind: "approval", decisionKey: "lint#2" });

    const once = updateNode(scripted, null, "lint", {
      script: { path: "scripts/lint.sh", approval: "run" },
    });
    const covered = simulateTeamFlow(
      once,
      { ...EMPTY_SCENARIO, returns: { "return:sum>build": 1 } },
      { "lint#1": "approve" },
      now,
    );
    expect(covered.filter((event) => event.kind === "approval")).toHaveLength(1);
    expect(covered.at(-1)?.kind).toBe("completed");
  });

  it("follows fields and the message, and finishes parallel work before a conditional return", () => {
    const step = (id: string) =>
      ({ id, kind: "agent", name: id.toUpperCase(), agentId: "builder" }) as const;
    const team: TeamFlow = {
      ...graph,
      subflows: [],
      nodes: [
        { id: "start", kind: "start", name: "Start" },
        { id: "size", kind: "router", name: "Size" },
        step("build"),
        { ...step("review"), fields: [{ name: "verdict", values: ["pass", "fail"] }] },
        { ...step("test"), fields: [{ name: "area" }] },
        step("docs"),
        { id: "end", kind: "output", name: "Done" },
      ],
      edges: [
        { kind: "next", from: "start", to: "size" },
        {
          kind: "next",
          from: "size",
          to: "end",
          when: "quick",
          match: { request: "command", text: "quick" },
        },
        { kind: "next", from: "size", to: "build", when: "full" },
        { kind: "next", from: "build", to: "review" },
        { kind: "next", from: "build", to: "test" },
        { kind: "next", from: "review", to: "end" },
        { kind: "next", from: "test", to: "end" },
        { kind: "next", from: "test", to: "docs", match: { field: "area", equals: "docs" } },
        { kind: "next", from: "docs", to: "end" },
        {
          kind: "return",
          from: "review",
          to: "build",
          limit: 2,
          match: { field: "verdict", equals: "fail" },
        },
      ],
    };
    expect(validateTeamFlow(team)).toEqual([]);
    const { nodes, edges } = simulationChoices(team);
    expect(simulationFields(nodes, edges).map((field) => field.values)).toEqual([
      ["pass"],
      ["docs", OTHER_FIELD_VALUE],
    ]);

    const quick = simulateTeamFlow(team, { ...EMPTY_SCENARIO, request: "Quick fix" }, {}, now);
    expect(quick.map((event) => [event.kind, event.branch])).toEqual([
      ["start", undefined],
      ["route", "quick"],
      ["completed", undefined],
    ]);
    const slash = simulateTeamFlow(team, { ...EMPTY_SCENARIO, request: "/quick fix" }, {}, now);
    expect(slash.map((event) => event.kind)).toEqual(["ignored"]);

    const returning = (times: number) =>
      simulateTeamFlow(
        team,
        {
          ...EMPTY_SCENARIO,
          fields: { test: { area: OTHER_FIELD_VALUE } },
          returns: { "return:review>build": times },
        },
        {},
        now,
      );
    const once = returning(1);
    expect(once.map((event) => [event.kind, ...event.nodeIds])).toEqual([
      ["start", "start"],
      ["route", "size"],
      ["run", "build"],
      ["finish", "build"],
      ["run", "review", "test"],
      ["return", "review", "build"],
      ["finish", "test"],
      ["run", "build"],
      ["finish", "build"],
      ["run", "review", "test"],
      ["finish", "review"],
      ["finish", "test"],
      ["completed", "end"],
    ]);
    expect(returning(3).some((event) => event.kind === "exhausted")).toBe(true);
    // Of two returns with one condition the run takes the first, and the log names that one.
    const twoWays = simulateTeamFlow(
      {
        ...team,
        edges: [
          ...team.edges,
          {
            kind: "return",
            from: "review",
            to: "size",
            limit: 2,
            match: { field: "verdict", equals: "fail" },
          },
        ],
      },
      { ...EMPTY_SCENARIO, returns: { "return:review>size": 1 } },
      {},
      now,
    );
    expect(twoWays.find((event) => event.kind === "return")?.nodeIds).toEqual(["review", "build"]);
    expect(
      simulateTeamFlow(team, EMPTY_SCENARIO, {}, now).some((event) =>
        event.nodeIds.includes("docs"),
      ),
    ).toBe(true);

    // A step added after one with a condition leaves that condition in place.
    const added = addStep(
      team,
      null,
      { kind: "agent", name: "Polish", agentId: "builder" },
      { type: "after", nodeId: "test" },
    );
    expect(validateTeamFlow(added.graph)).toEqual([]);
    expect(added.graph.edges.filter((edge) => edge.from === "test")).toEqual([
      { kind: "next", from: "test", to: "docs", match: { field: "area", equals: "docs" } },
      { kind: "next", from: "test", to: added.nodeId },
    ]);

    const tooled = updateNode(updateAgent(team, "builder", { subagents: true }), null, "docs", {
      workspaceFrom: "build",
      skills: ["docs"],
      context: "fresh",
    });
    expect(validateTeamFlow(tooled)).toEqual([]);
    expect(validateTeamFlow(makeAgentTextOnly(tooled, "builder"))).toEqual([]);

    // A lean level drops the person's hooks: the comparison shows it, and text-only clears it.
    const lean = updateAgent(team, "builder", { lean: "project" });
    expect(diffTeamFlows(team, lean)).toMatchObject([{ type: "agent", fields: ["lean"] }]);
    expect(validateTeamFlow(makeAgentTextOnly(lean, "builder"))).toEqual([]);
  });

  it("knows the server's copy of an unchanged draft, which the chat's proposal is checked against", () => {
    // A text typed with a space at its end and keys in the editor's order: the server trims the
    // one and reorders the other.
    const [first, ...rest] = graph.nodes;
    const typed: TeamFlow = {
      ...graph,
      nodes: [{ task: "Check the build. \n", ...first!, name: `${first!.name} ` }, ...rest],
    };
    const received = readTeamFlow(JSON.parse(JSON.stringify(typed)));
    expect(JSON.stringify(received)).not.toBe(JSON.stringify(typed));
    expect(isTeamFlowAsSent(typed, received)).toBe(true);
    expect(
      isTeamFlowAsSent(updateNode(typed, null, first!.id, { task: "Ship it." }), received),
    ).toBe(false);
  });
});

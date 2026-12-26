import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { validateTeamFlow, type TeamFlow } from "@t3tools/contracts/teamFlow";
import { assert, it } from "@effect/vitest";

import { teamFlowSimulationReport } from "./TeamFlowSimulationReport.ts";

const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" };
const now = "2026-12-20T00:00:00.000Z";
const team: TeamFlow = {
  name: "Triage, build, review",
  agents: [
    { id: "triage", name: "Triage", modelSelection: model, execution: "text" },
    { id: "builder", name: "Builder", modelSelection: model },
    { id: "reviewer", name: "Reviewer", modelSelection: model, lean: "tools" },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Message", kind: "start" },
    {
      id: "size",
      name: "Size",
      kind: "router",
      agentId: "triage",
      task: "Pick.",
      context: "fresh",
    },
    { id: "plan", name: "Plan", kind: "agent", agentId: "builder", task: "Plan." },
    { id: "build", name: "Build", kind: "agent", agentId: "builder", task: "Build." },
    { id: "gate", name: "Ship?", kind: "approval", task: "Ship it?" },
    {
      id: "review",
      name: "Review",
      kind: "agent",
      agentId: "reviewer",
      task: "Review.",
      fields: [{ name: "risk", values: ["low", "high"] }],
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "size", kind: "next" },
    { from: "size", to: "build", kind: "next", when: "Small" },
    { from: "size", to: "plan", kind: "next", when: "Large" },
    { from: "plan", to: "build", kind: "next" },
    { from: "build", to: "review", kind: "next" },
    { from: "review", to: "gate", kind: "next" },
    { from: "gate", to: "out", kind: "next" },
    { from: "review", to: "build", kind: "return", when: "Needs fixes", limit: 2 },
  ],
};

const report = (scenario?: object) => {
  const walked = teamFlowSimulationReport(
    team,
    scenario === undefined ? undefined : JSON.stringify(scenario),
    "the draft",
    now,
  );
  return walked.ok ? walked.report : `PROBLEM ${walked.problem}`;
};

it("logs every step of the default path, with how each agent runs and what a scenario can set", () => {
  assert.deepStrictEqual(validateTeamFlow(team), []);
  const text = report();
  assert.include(text, "Simulated the draft. Nothing ran");
  assert.include(text, "run Size (size) [Triage, text only]");
  assert.include(text, 'finish Size (size), taking branch "Small"');
  assert.include(text, "run Review (review) [Reviewer, full, lean tools, new session]");
  assert.include(text, "Ship? (gate) waits for the person");
  assert.include(text, "End: completed.");
  assert.notInclude(text, "Plan (plan)");
  assert.include(text, "Step starts: Size (size) ×1, Build (build) ×1, Review (review) ×1.");
  assert.include(text, '- branches.size: "Small", "Large"');
  assert.include(text, '- fields.review.risk: "low", "high"');
  assert.include(text, '- returns."return:review>build": 0 to 2');
  assert.include(text, "- rejections.gate:");
});

it("follows the scenario through a branch, send-backs with their counts and a rejection", () => {
  const text = report({
    request: "A large change",
    branches: { size: "Large" },
    returns: { "return:review>build": 2 },
    rejections: { gate: 1 },
  });
  assert.include(text, "run Plan (plan) [Builder, full, new session]");
  assert.include(text, "Review (review) sends the work back to Build (build) (1 of 2)");
  assert.include(text, "Review (review) sends the work back to Build (build) (2 of 2)");
  assert.include(text, "the person rejects Ship? (gate)");
  assert.include(
    text,
    "Step starts: Size (size) ×1, Plan (plan) ×1, Build (build) ×3, Review (review) ×3.",
  );
});

it("shows a loop that uses its limit up as a run that pauses for the person", () => {
  const text = report({ returns: { "return:review>build": 3 } });
  assert.include(text, "its return limit is used up: the run pauses for the person");
  assert.include(text, "End: paused for the person: a return limit is used up.");
});

it("refuses a scenario that names what the team does not have, instead of ignoring it", () => {
  assert.include(
    report({ branches: { size: "Huge" } }),
    'has no branch "Huge". It has "Small", "Large".',
  );
  assert.include(report({ branches: { build: "Small" } }), "is not a router with an agent");
  assert.include(report({ fields: { review: { risk: "medium" } } }), 'cannot be "medium" here');
  assert.include(report({ returns: { "return:review>plan": 1 } }), "is not such a connection");
  assert.include(report({ rejections: { review: 1 } }), "is not an approval or script step");
  const unreadable = teamFlowSimulationReport(team, "{nope", "the draft", now);
  assert.isFalse(unreadable.ok);
  assert.include(report({ pace: "fast" }), "The scenario does not fit");
});

const step = (id: string, extra: object = {}) =>
  ({ id, name: id.toUpperCase(), kind: "agent", agentId: "builder", ...extra }) as const;
const walk = (flow: Pick<TeamFlow, "nodes" | "edges" | "subflows">, scenario: object = {}) => {
  const graph = { ...team, ...flow };
  assert.deepStrictEqual(validateTeamFlow(graph), []);
  const walked = teamFlowSimulationReport(graph, JSON.stringify(scenario), "the draft", now);
  return walked.ok ? walked.report : `PROBLEM ${walked.problem}`;
};

it("refuses a scenario a real run would not follow, and lists what the run decides itself", () => {
  const flow = {
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      { id: "size", name: "Size", kind: "router" },
      step("plan"),
      step("build"),
      step("check", { fields: [{ name: "area" }] }),
      { id: "gate", name: "Ship?", kind: "approval", task: "Ship?" },
      { id: "out", name: "Answer", kind: "output" },
    ],
    edges: [
      { from: "start", to: "size", kind: "next" },
      {
        from: "size",
        to: "out",
        kind: "next",
        when: "quick",
        match: { request: "command", text: "quick" },
      },
      { from: "size", to: "plan", kind: "next", when: "full" },
      { from: "plan", to: "build", kind: "next" },
      { from: "build", to: "check", kind: "next" },
      { from: "check", to: "gate", kind: "next" },
      { from: "gate", to: "out", kind: "next" },
      { from: "gate", to: "build", kind: "return", limit: 1 },
      {
        from: "check",
        to: "build",
        kind: "return",
        limit: 1,
        match: { field: "area", equals: "redo" },
      },
      {
        from: "check",
        to: "plan",
        kind: "return",
        limit: 1,
        match: { field: "area", equals: "redo" },
      },
    ],
  } satisfies Pick<TeamFlow, "nodes" | "edges">;
  const listed = walk(flow);
  assert.include(listed, '"next:size>out" is taken when the request has the first word "quick"');
  assert.include(listed, '- returns."return:check>build": 0 to 1');
  assert.include(listed, '"return:check>plan" is never taken: "return:check>build" has the same');
  assert.notInclude(listed, 'returns."return:gate>build"');
  assert.include(walk(flow, { request: "quick fix" }), 'takes branch "quick" by its conditions');
  assert.include(
    walk(flow, { returns: { "return:check>plan": 1 } }),
    'PROBLEM "return:check>plan" is never taken',
  );
  assert.include(
    walk(flow, { returns: { "return:gate>build": 1 } }),
    "where the person decides: set rejections.gate instead",
  );
  assert.include(
    walk(flow, { fields: { check: { area: "Redo" } } }),
    "Set how often under returns instead",
  );
  assert.include(walk(flow, { fields: { check: { area: " " } } }), "needs a value");
  // A condition on the request holds too and comes first: the path asked for is not walked.
  const first = {
    ...flow,
    edges: flow.edges.map((edge) =>
      edge.kind === "return" && edge.from === "check" && edge.to === "build"
        ? { ...edge, match: { request: "contains", text: "fix" } as const }
        : edge,
    ),
  };
  assert.include(
    walk(first, { request: "full fix", returns: { "return:check>plan": 1 } }),
    'PROBLEM "return:check>plan" is not taken in this scenario',
  );
  assert.include(
    walk(first, { request: "full", returns: { "return:check>plan": 1 } }),
    "CHECK (check) sends the work back to PLAN (plan) (1 of 1)",
  );
  assert.include(
    walk(flow, { rejections: { gate: 1 } }),
    "Ship? (gate) sends the work back to BUILD (build) (1 of 1)",
  );
});

it("stops where a real run would find another step's work in the session it goes on from", () => {
  const text = walk({
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      step("a"),
      step("x", { context: "continue" }),
      step("b", { context: "from-step", sourceStepId: "a" }),
      { id: "out", name: "Answer", kind: "output" },
    ],
    edges: [
      { from: "start", to: "a", kind: "next" },
      { from: "a", to: "x", kind: "next" },
      { from: "x", to: "b", kind: "next" },
      { from: "b", to: "out", kind: "next" },
    ],
  });
  assert.include(text, "run A (a) [Builder, full, new session]");
  assert.include(text, "run X (x) [Builder, full, goes on in a session used before]");
  assert.include(text, 'B (b) cannot start, and a real run stops here: Step "B" goes on in');
  assert.include(text, "End: stopped: a step could not start.");
  assert.notInclude(text, "the run completes");
  // Steps that start together each open a session, as in a real run, so the source stays its own.
  const together = walk({
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      step("a"),
      step("x", { context: "continue" }),
      step("c", { context: "from-step", sourceStepId: "a" }),
      { id: "out", name: "Answer", kind: "output" },
    ],
    edges: [
      { from: "start", to: "a", kind: "next" },
      { from: "start", to: "x", kind: "next" },
      { from: "a", to: "c", kind: "next" },
      { from: "x", to: "c", kind: "next" },
      { from: "c", to: "out", kind: "next" },
    ],
  });
  assert.include(together, "End: completed.");
});

it("tells two runs of one subflow apart", () => {
  const text = walk({
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      step("fork"),
      { id: "left", name: "Left checks", kind: "subflow", subflowId: "checks" },
      { id: "right", name: "Right checks", kind: "subflow", subflowId: "checks" },
      { id: "out", name: "Answer", kind: "output" },
    ],
    edges: [
      { from: "start", to: "fork", kind: "next" },
      { from: "fork", to: "left", kind: "next" },
      { from: "fork", to: "right", kind: "next" },
      { from: "left", to: "out", kind: "next" },
      { from: "right", to: "out", kind: "next" },
    ],
    subflows: [
      {
        id: "checks",
        name: "Checks",
        entry: "start",
        nodes: [
          { id: "start", name: "Start", kind: "start" },
          step("test"),
          { id: "end", name: "Done", kind: "output" },
        ],
        edges: [
          { from: "start", to: "test", kind: "next" },
          { from: "test", to: "end", kind: "next" },
        ],
      },
    ],
  });
  assert.include(text, "finish Checks › TEST (checks/test) under Left checks");
  assert.include(text, "finish Checks › TEST (checks/test) under Right checks");
  assert.include(text, "Checks › TEST (checks/test) under Right checks ×1");
});

it("says why an invalid team cannot run", () => {
  const broken = { ...team, edges: team.edges.filter((edge) => edge.to !== "out") };
  const walked = teamFlowSimulationReport(broken, undefined, "the team in your `graph`", now);
  assert.isTrue(walked.ok);
  if (walked.ok) assert.include(walked.report, "the team cannot run:");
});

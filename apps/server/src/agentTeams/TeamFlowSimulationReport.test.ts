import { ProviderInstanceId, validateTeamFlow, type TeamFlow } from "@t3tools/contracts";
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
  assert.include(text, "run Review (review) [Reviewer, full, lean tools]");
  assert.include(text, "Ship? (gate) waits for the person");
  assert.include(text, "End: completed.");
  assert.notInclude(text, "Plan (plan)");
  assert.include(text, "Step starts: Size ×1, Build ×1, Review ×1.");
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
  assert.include(text, "run Plan (plan) [Builder, full]");
  assert.include(text, "Review (review) sends the work back to Build (build) (1 of 2)");
  assert.include(text, "Review (review) sends the work back to Build (build) (2 of 2)");
  assert.include(text, "the person rejects Ship? (gate)");
  assert.include(text, "Step starts: Size ×1, Plan ×1, Build ×3, Review ×3.");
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

it("says why an invalid team cannot run", () => {
  const broken = { ...team, edges: team.edges.filter((edge) => edge.to !== "out") };
  const walked = teamFlowSimulationReport(broken, undefined, "the team in your `graph`", now);
  assert.isTrue(walked.ok);
  if (walked.ok) assert.include(walked.report, "the team cannot run:");
});

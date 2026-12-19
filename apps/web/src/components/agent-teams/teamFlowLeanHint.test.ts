import {
  ProviderInstanceId,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowEdge,
  type TeamFlowNode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { diffTeamFlows, makeAgentTextOnly } from "./teamFlowEditor.logic";
import { suggestsLeanSession } from "./teamFlowLeanHint";

const baseAgent: TeamFlowAgent = {
  id: "reviewer",
  name: "Reviewer",
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-5-5",
  },
};

const step = (id: string, patch: Partial<TeamFlowNode> = {}): TeamFlowNode => ({
  id,
  name: id,
  kind: "agent",
  agentId: "reviewer",
  ...patch,
});

const output = (id: string): TeamFlowNode => ({ id, name: id, kind: "output" });

const flow = (
  nodes: ReadonlyArray<TeamFlowNode>,
  edges: ReadonlyArray<TeamFlowEdge>,
  agent: TeamFlowAgent = baseAgent,
): TeamFlow => ({
  name: "Review",
  entry: nodes[0]?.id ?? "start",
  agents: [agent],
  nodes,
  edges,
});

const reviewing = (agent: TeamFlowAgent = baseAgent, stepPatch: Partial<TeamFlowNode> = {}) =>
  flow(
    [step("review", stepPatch), output("fix")],
    [{ from: "review", to: "review", kind: "return", limit: 1 }],
    agent,
  );

describe("suggestsLeanSession", () => {
  it("suggests a lean session for an agent that only reviews", () => {
    expect(suggestsLeanSession(reviewing(), baseAgent)).toBe(true);
  });

  it("suggests a lean session for an agent that only routes", () => {
    const graph = flow([step("route", { kind: "router" })], []);
    expect(suggestsLeanSession(graph, baseAgent)).toBe(true);
  });

  it("does not suggest it for an agent that also builds", () => {
    const graph = flow(
      [step("review"), step("build"), output("done")],
      [
        { from: "review", to: "build", kind: "return", limit: 1 },
        { from: "build", to: "done", kind: "next" },
      ],
    );
    expect(suggestsLeanSession(graph, baseAgent)).toBe(false);
  });

  it("does not suggest it when the agent already is lean, uses skills, may start subagents or is text only", () => {
    for (const patch of [
      { lean: "tools" },
      { skills: ["review"] },
      { subagents: true },
      { execution: "text" },
    ] as const) {
      const agent = { ...baseAgent, ...patch };
      expect(suggestsLeanSession(reviewing(agent), agent)).toBe(false);
    }
    expect(suggestsLeanSession(reviewing(baseAgent, { skills: ["review"] }), baseAgent)).toBe(
      false,
    );
  });

  it("does not suggest it for an agent that does no step", () => {
    const graph = flow([step("other", { agentId: "builder" })], []);
    expect(suggestsLeanSession(graph, baseAgent)).toBe(false);
  });

  it("counts a changed session as a change of the agent", () => {
    const before = reviewing();
    const after = { ...before, agents: [{ ...baseAgent, lean: "project" as const }] };
    expect(diffTeamFlows(before, after)).toMatchObject([{ type: "agent", fields: ["lean"] }]);
  });

  it("clears a lean session when the agent becomes text only", () => {
    const graph = reviewing({ ...baseAgent, lean: "tools" });
    expect(makeAgentTextOnly(graph, "reviewer").agents[0]?.lean).toBeUndefined();
  });
});

import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import type { AgentTeam } from "./agentTeam.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  TEAM_FLOW_FILE_FORMAT,
  TEAM_FLOW_FILE_FORMAT_VERSION,
  TEAM_FLOW_LIMITS,
  TeamFlow,
  TeamFlowFile,
  exportTeamFlowFile,
  importTeamFlowFile,
  isReservedAgentTeamId,
  parseTeamFlowPick,
  resolveThreadAgentTeamChoice,
  teamFlowPick,
  validateTeamFlow,
  type TeamFlowEdge,
  type TeamFlowNode,
} from "./teamFlow.ts";

const decodeFlow = Schema.decodeUnknownSync(TeamFlow);
const encodeFlow = Schema.encodeSync(TeamFlow);
const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(TeamFlowFile));
const encodeFile = Schema.encodeSync(Schema.fromJsonString(TeamFlowFile));

const model = (slug: string) => ({
  instanceId: ProviderInstanceId.make("codex_work"),
  model: slug,
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "fastMode", value: true },
    { id: "binaryPath", value: "/Users/someone/bin/codex" },
    { id: "profile", value: "private-profile" },
    { id: "apiKey", value: "example-credential" },
  ],
});

/** The approved prototype's graph: route, answer or build with a consultant, checks, output. */
const starter = (): TeamFlow =>
  decodeFlow({
    name: "GPT and Claude",
    agents: [
      { id: "lead", name: "Lead", modelSelection: model("gpt-5.5") },
      {
        id: "dev",
        name: "Developer",
        modelSelection: model("claude-opus"),
        instructions: "Keep changes small.",
        runtimeMode: "auto-accept-edits",
        skills: ["orchestration:ship"],
        workspace: "isolated",
      },
      { id: "adv", name: "Advisor", modelSelection: model("fable") },
      { id: "rev", name: "Reviewer", modelSelection: model("sonnet") },
    ],
    entry: "start",
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      { id: "route", name: "Triage", kind: "router", agentId: "lead", context: "thread" },
      { id: "answer", name: "Answer", kind: "output", agentId: "lead", context: "thread" },
      { id: "build", name: "Build", kind: "agent", agentId: "dev", context: "continue" },
      { id: "consult", name: "Consult", kind: "agent", agentId: "adv", context: "fresh" },
      { id: "test", name: "Tests", kind: "agent", agentId: "dev", context: "fresh" },
      {
        id: "review",
        name: "Review",
        kind: "agent",
        agentId: "rev",
        context: "selected",
        inputs: ["build"],
        position: { x: 120, y: 340 },
        icon: "scan-eye",
        tone: "purple",
      },
      { id: "out", name: "Result", kind: "output", agentId: "lead", context: "thread" },
    ],
    edges: [
      { from: "start", to: "route", kind: "next" },
      { from: "route", to: "answer", kind: "next", when: "Question" },
      { from: "route", to: "build", kind: "next", when: "Task" },
      { from: "build", to: "consult", kind: "consult", limit: 2 },
      { from: "build", to: "test", kind: "next" },
      { from: "build", to: "review", kind: "next" },
      { from: "test", to: "out", kind: "next" },
      { from: "review", to: "out", kind: "next" },
      { from: "review", to: "build", kind: "return", when: "Needs work", limit: 2 },
    ],
  });

const withSteps = (
  nodes: (graph: TeamFlow) => ReadonlyArray<TeamFlowNode>,
  edges: (graph: TeamFlow) => ReadonlyArray<TeamFlowEdge>,
): TeamFlow => {
  const graph = starter();
  return { ...graph, nodes: nodes(graph), edges: edges(graph) };
};

const codes = (graph: TeamFlow) => validateTeamFlow(graph).map((issue) => issue.code);

describe("validateTeamFlow", () => {
  it("accepts the prototype's graph, parallel checks, consult and a bounded return", () => {
    expect(validateTeamFlow(starter())).toEqual([]);
  });

  it("rejects unsafe and malformed keys at decode", () => {
    for (const id of ["__proto__", "constructor", "1step", "a b", "x".repeat(41)]) {
      expect(() => decodeFlow({ ...encodeFlow(starter()), entry: id })).toThrow();
    }
  });

  it("rejects duplicate and dangling ids", () => {
    const graph = starter();
    expect(codes({ ...graph, agents: [...graph.agents, graph.agents[0]!] })).toContain(
      "duplicate-id",
    );
    expect(
      codes(
        withSteps(
          (g) => [...g.nodes, g.nodes[1]!],
          (g) => g.edges,
        ),
      ),
    ).toContain("duplicate-id");
    expect(
      codes(
        withSteps(
          (g) => g.nodes,
          (g) => [...g.edges, { from: "out", to: "ghost", kind: "next" }],
        ),
      ),
    ).toContain("missing-reference");
    expect(
      codes(
        withSteps(
          (g) =>
            g.nodes.map((node) => (node.id === "build" ? { ...node, agentId: "ghost" } : node)),
          (g) => g.edges,
        ),
      ),
    ).toContain("missing-reference");
  });

  it("rejects unreachable steps and a missing or second start", () => {
    expect(
      codes(
        withSteps(
          (g) => [...g.nodes, { id: "orphan", name: "Orphan", kind: "output" }],
          (g) => g.edges,
        ),
      ),
    ).toContain("unreachable");
    expect(codes({ ...starter(), entry: "route" })).toContain("entry");
    expect(
      codes(
        withSteps(
          (g) => [...g.nodes, { id: "start2", name: "Again", kind: "start" }],
          (g) => g.edges,
        ),
      ),
    ).toContain("entry");
  });

  it("rejects free cycles and returns that do not go back", () => {
    expect(
      codes(
        withSteps(
          (g) => g.nodes,
          (g) => [...g.edges, { from: "test", to: "build", kind: "next" }],
        ),
      ),
    ).toContain("cycle");
    expect(
      codes(
        withSteps(
          (g) => g.nodes,
          (g) => [...g.edges, { from: "build", to: "review", kind: "return", limit: 1 }],
        ),
      ),
    ).toContain("edge");
  });

  it("requires limits on returns and side calls, and side steps off the main path", () => {
    const unbounded = withSteps(
      (g) => g.nodes,
      (g) =>
        g.edges.map((edge) => {
          if (edge.kind !== "return") return edge;
          const { limit: _limit, ...rest } = edge;
          return rest;
        }),
    );
    expect(codes(unbounded)).toContain("limit");
    const tooMany = withSteps(
      (g) => g.nodes,
      (g) =>
        g.edges.map((edge) =>
          edge.kind === "return" ? { ...edge, limit: TEAM_FLOW_LIMITS.edgeLimit + 1 } : edge,
        ),
    );
    expect(() => decodeFlow(encodeFlow(tooMany))).toThrow();
    expect(
      codes(
        withSteps(
          (g) => g.nodes,
          (g) => [...g.edges, { from: "consult", to: "out", kind: "next" }],
        ),
      ),
    ).toContain("edge");
  });

  it("rejects ambiguous and unlabeled routes", () => {
    const relabel = (when: string | undefined) =>
      withSteps(
        (g) => g.nodes,
        (g) =>
          g.edges.map((edge) => {
            if (edge.from !== "route" || edge.to !== "build") return edge;
            const { when: _when, ...rest } = edge;
            return when === undefined ? rest : { ...rest, when };
          }),
      );
    expect(codes(relabel("question"))).toContain("route");
    expect(codes(relabel(undefined))).toContain("route");
    expect(
      codes(
        withSteps(
          (g) => g.nodes,
          (g) =>
            g.edges.map((edge) =>
              edge.from === "build" && edge.to === "test" ? { ...edge, when: "x" } : edge,
            ),
        ),
      ),
    ).toContain("route");
  });

  it("rejects context that reads a step which does not finish first", () => {
    const reads = (inputs: ReadonlyArray<string> | undefined) =>
      withSteps(
        (g) =>
          g.nodes.map((node) => {
            if (node.id !== "review") return node;
            const { inputs: _inputs, ...rest } = node;
            return inputs === undefined ? rest : { ...rest, inputs };
          }),
        (g) => g.edges,
      );
    expect(codes(reads(["test"]))).toContain("context");
    expect(codes(reads(undefined))).toContain("context");
  });

  it("bounds subflow recursion", () => {
    const graph = starter();
    const loop = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === "test"
          ? { id: "test", name: "Checks", kind: "subflow" as const, subflowId: "a" }
          : node,
      ),
      subflows: [
        {
          id: "a",
          name: "A",
          entry: "s",
          nodes: [
            { id: "s", name: "S", kind: "start" as const },
            { id: "inner", name: "Inner", kind: "subflow" as const, subflowId: "a" },
            { id: "o", name: "O", kind: "output" as const },
          ],
          edges: [
            { from: "s", to: "inner", kind: "next" as const },
            { from: "inner", to: "o", kind: "next" as const },
          ],
        },
      ],
    };
    expect(codes(loop)).toContain("subflow");
  });
});

describe("portable files", () => {
  it("round-trips data only, keeping safe model options and dropping instance and paths", () => {
    const graph = starter();
    const file = exportTeamFlowFile({
      ...graph,
      agents: graph.agents.map((agent) =>
        agent.id === "lead"
          ? { ...agent, modelSelection: model("/Users/someone/weights.gguf") }
          : agent,
      ),
    });
    const text = encodeFile(file);
    expect(text).not.toContain("codex_work");
    expect(text).not.toContain("/Users/someone");
    expect(text).not.toContain("private-profile");
    expect(text).not.toContain("example-credential");
    const decoded = decodeFile(text);
    expect(decoded.format).toBe(TEAM_FLOW_FILE_FORMAT);
    expect(decoded.formatVersion).toBe(TEAM_FLOW_FILE_FORMAT_VERSION);
    expect(decoded.flow.agents.find((agent) => agent.id === "dev")?.model).toEqual({
      model: "claude-opus",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });

    const chosen = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    };
    const models = Object.fromEntries(decoded.flow.agents.map((agent) => [agent.id, chosen]));
    const imported = importTeamFlowFile(decoded, models);
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.issues).toEqual([]);
    expect(imported.graph.nodes).toEqual(starter().nodes);
    expect(imported.graph.edges).toEqual(starter().edges);
    expect(imported.graph.agents.every((agent) => agent.modelSelection === chosen)).toBe(true);
    expect(imported.graph.agents.find((agent) => agent.id === "dev")?.skills).toEqual([
      "orchestration:ship",
    ]);
  });

  it("requires a model choice for every agent and refuses unknown formats", () => {
    const file = exportTeamFlowFile(starter());
    expect(importTeamFlowFile(file, {})).toEqual({
      ok: false,
      missingAgentIds: ["lead", "dev", "adv", "rev"],
    });
    expect(() => decodeFile(JSON.stringify({ ...file, formatVersion: 2 }))).toThrow();
    expect(() => decodeFile(JSON.stringify({ ...file, format: "other" }))).toThrow();
  });
});

describe("picks", () => {
  const legacy = (id: string): AgentTeam => ({
    id,
    name: "Legacy",
    members: [
      {
        role: "review",
        name: "R",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
        required: false,
      },
    ],
  });

  it("encodes a pinned version within the team id limit and parses it back", () => {
    const pick = teamFlowPick("A".repeat(40), 999_999_999);
    expect(pick.length).toBeLessThanOrEqual(64);
    expect(parseTeamFlowPick(pick)).toEqual({ id: "A".repeat(40), version: 999_999_999 });
    expect(parseTeamFlowPick("flow:abc@0")).toBeUndefined();
    expect(parseTeamFlowPick("flow:abc@01")).toBeUndefined();
    expect(parseTeamFlowPick("team-1")).toBeUndefined();
    expect(parseTeamFlowPick(undefined)).toBeUndefined();
    expect(() => teamFlowPick("bad id", 1)).toThrow();
  });

  it("lets a named team with the exact id win over a pick", () => {
    const pick = teamFlowPick("abc", 2);
    expect(resolveThreadAgentTeamChoice(pick, [legacy(pick)])).toMatchObject({ type: "team" });
    expect(resolveThreadAgentTeamChoice(pick, [])).toEqual({ type: "flow", id: "abc", version: 2 });
    expect(resolveThreadAgentTeamChoice("team-gone", [])).toEqual({
      type: "missing",
      id: "team-gone",
    });
    expect(resolveThreadAgentTeamChoice(undefined, [])).toEqual({ type: "auto" });
    expect(resolveThreadAgentTeamChoice("solo", [])).toEqual({ type: "solo" });
    expect(isReservedAgentTeamId(pick)).toBe(true);
    expect(isReservedAgentTeamId("team-1")).toBe(false);
  });
});

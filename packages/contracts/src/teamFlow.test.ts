import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import type { AgentTeam } from "./agentTeam.ts";
import { ForwardCompatibleOptional } from "./baseSchemas.ts";
import { OrchestrationV2RunJson, OrchestrationV2TeamFlowRunState } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION,
  TEAM_FLOW_FILE_LEAN_FORMAT_VERSION,
  TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
  TEAM_FLOW_FILE_FORMAT,
  TEAM_FLOW_FILE_FORMAT_VERSION,
  TEAM_FLOW_LIMITS,
  TeamFlow,
  TeamFlowFile,
  TeamFlowGetInput,
  TeamFlowId,
  TeamFlowNodeKind,
  TeamFlowPublishInput,
  TeamFlowScript,
  addTeamFlowUsage,
  exportTeamFlowFile,
  teamFlowUsesExecution,
  teamFlowScriptApprovalQuestion,
  importTeamFlowFile,
  isReservedAgentTeamId,
  parseTeamFlowPick,
  resolveThreadAgentTeamChoice,
  teamFlowAgentLeanSession,
  teamFlowFormatVersion,
  teamFlowPick,
  teamFlowReadableAt,
  teamFlowReliableInputs,
  validateTeamFlow,
  type TeamFlowEdge,
  type TeamFlowNode,
} from "./teamFlow.ts";

const decodeFlow = Schema.decodeUnknownSync(TeamFlow);
const encodeFlow = Schema.encodeSync(TeamFlow);
const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(TeamFlowFile));
const encodeFile = Schema.encodeSync(Schema.fromJsonString(TeamFlowFile));
// What an older T3 Code decodes: it would drop `execution` and turn a text-only agent into a full one.
const decodeOldFile = Schema.decodeUnknownSync(
  Schema.Struct({
    format: Schema.Literal(TEAM_FLOW_FILE_FORMAT),
    formatVersion: Schema.Literal(1),
    flow: Schema.Unknown,
  }),
);
const decodeScript = Schema.decodeUnknownSync(TeamFlowScript);
const encodeRunState = Schema.encodeSync(OrchestrationV2TeamFlowRunState);
const stored = OrchestrationV2RunJson.mapFields(({ teamFlowRun }) => ({ teamFlowRun }));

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

/** A full agent drafts, a script checks it, a text-only agent summarises, the drafter goes on. */
const execution = (): TeamFlow =>
  decodeFlow({
    name: "Execution",
    agents: [
      { id: "dev", name: "Developer", modelSelection: model("gpt-5.5") },
      { id: "writer", name: "Writer", modelSelection: model("haiku"), execution: "text" },
    ],
    entry: "start",
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      { id: "draft", name: "Draft", kind: "agent", agentId: "dev", context: "fresh" },
      {
        id: "lint",
        name: "Lint",
        kind: "script",
        script: { path: "scripts/lint.sh", args: ["--fix", "a b", ""] },
      },
      {
        id: "sum",
        name: "Summary",
        kind: "agent",
        agentId: "writer",
        context: "compact",
        sourceStepId: "draft",
      },
      {
        id: "more",
        name: "Go on",
        kind: "agent",
        agentId: "dev",
        context: "from-step",
        sourceStepId: "draft",
      },
      { id: "out", name: "Result", kind: "output" },
    ],
    edges: [
      { from: "start", to: "draft", kind: "next" },
      { from: "draft", to: "lint", kind: "next" },
      { from: "lint", to: "sum", kind: "next" },
      { from: "sum", to: "more", kind: "next" },
      { from: "more", to: "out", kind: "next" },
    ],
  });

const changeNode = (
  graph: TeamFlow,
  id: string,
  change: (node: TeamFlowNode) => TeamFlowNode,
): TeamFlow => ({
  ...graph,
  nodes: graph.nodes.map((node) => (node.id === id ? change(node) : node)),
});

describe("execution modes, scripts and source steps", () => {
  it("accepts a project-relative executable with literal arguments, and nothing else", () => {
    expect(decodeScript({ path: "scripts/check.sh", args: ["$HOME", "; rm -rf /", ""] })).toEqual({
      path: "scripts/check.sh",
      args: ["$HOME", "; rm -rf /", ""],
    });
    for (const path of [
      "",
      "/usr/bin/env",
      "~/run.sh",
      "C:/run.bat",
      "../outside.sh",
      "scripts/../../x",
      "./run.sh",
      "scripts//run.sh",
      "scripts\\run.bat",
      " run.sh",
      "run.sh\n",
      "run\u202e.sh",
      "x".repeat(241),
    ])
      expect(() => decodeScript({ path }), JSON.stringify(path)).toThrow();
    expect(() => decodeScript({ path: "run.sh", args: ["a\u0000"] })).toThrow();
    expect(() => decodeScript({ path: "run.sh", args: ["\u200b"] })).toThrow();
    expect(() =>
      decodeScript({ path: "run.sh", args: Array.from({ length: 17 }, () => "a") }),
    ).toThrow();
    expect(() => decodeScript({ path: "run.sh", args: ["a".repeat(501)] })).toThrow();
  });

  it("asks about exactly the pinned path and arguments, quoted, and says it runs project code", () => {
    expect(teamFlowScriptApprovalQuestion({ path: "scripts/lint.sh", args: ["--fix", "a b", ""] }))
      .toBe(`Run this project script? It executes code from this project on the machine that runs T3 Code.
Executable: "scripts/lint.sh"
Arguments (3): ["--fix","a b",""]`);
    expect(teamFlowScriptApprovalQuestion({ path: "run.sh" })).toContain("Arguments (0): []");
    expect(teamFlowScriptApprovalQuestion({ path: "run.sh" }, "0f".repeat(32)))
      .toBe(`Run this project script? It executes code from this project on the machine that runs T3 Code.
Executable: "run.sh"
SHA-256: ${"0f".repeat(32)}
Arguments (0): []`);
  });

  it("accepts a valid graph with every new choice", () => {
    expect(validateTeamFlow(execution())).toEqual([]);
  });

  it("rejects scripts on the wrong steps and scripts that would steer the run", () => {
    const graph = execution();
    const { script: _script, ...noScript } = graph.nodes.find((node) => node.id === "lint")!;
    expect(codes(changeNode(graph, "lint", () => noScript))).toContain("agent");
    expect(
      codes(changeNode(graph, "draft", (node) => ({ ...node, script: { path: "run.sh" } }))),
    ).toContain("agent");
    expect(codes(changeNode(graph, "lint", (node) => ({ ...node, agentId: "dev" })))).toContain(
      "agent",
    );
    expect(codes(changeNode(graph, "lint", (node) => ({ ...node, context: "fresh" })))).toContain(
      "context",
    );
    expect(
      codes({
        ...graph,
        edges: [...graph.edges, { from: "lint", to: "draft", kind: "return", limit: 1 }],
      }),
    ).toContain("edge");
  });

  it("lets a script read only results it checks that always finish before it", () => {
    const graph = execution();
    const reads = (inputs: ReadonlyArray<string>) =>
      changeNode(graph, "lint", (node) => ({ ...node, inputs }));
    expect(validateTeamFlow(graph)).toEqual([]);
    expect(validateTeamFlow(reads(["draft"]))).toEqual([]);
    expect(validateTeamFlow(reads(["sum"]))).toContainEqual(
      expect.objectContaining({ code: "context", path: "nodes.lint" }),
    );
    expect(codes(reads(["gone"]))).toContain("missing-reference");
    expect(
      codes(changeNode(reads(["draft"]), "lint", (node) => ({ ...node, context: "selected" }))),
    ).toContain("context");

    const routed: TeamFlow = {
      ...graph,
      nodes: [
        { id: "start", name: "Message", kind: "start" },
        { id: "r", name: "Route", kind: "router", agentId: "dev" },
        { id: "a", name: "A", kind: "agent", agentId: "dev" },
        { id: "b", name: "B", kind: "agent", agentId: "dev" },
        { id: "run", name: "Run", kind: "script", script: { path: "bin/check" }, inputs: ["a"] },
        { id: "out", name: "Out", kind: "output" },
      ],
      edges: [
        { from: "start", to: "r", kind: "next" },
        { from: "r", to: "a", kind: "next", when: "A" },
        { from: "r", to: "b", kind: "next", when: "B" },
        { from: "a", to: "run", kind: "next" },
        { from: "b", to: "run", kind: "next" },
        { from: "run", to: "out", kind: "next" },
      ],
    };
    expect(validateTeamFlow(routed)).toContainEqual(
      expect.objectContaining({ code: "context", path: "nodes.run" }),
    );
    expect(
      validateTeamFlow(changeNode(routed, "run", (node) => ({ ...node, inputs: ["r"] }))),
    ).toEqual([]);
  });

  it("refuses sessions, skills, worktrees and calls for a text-only agent", () => {
    const graph = execution();
    for (const context of ["thread", "continue"] as const)
      expect(
        codes(
          changeNode(graph, "sum", ({ sourceStepId: _source, ...node }) => ({ ...node, context })),
        ),
      ).toContain("context");
    expect(
      codes(changeNode(graph, "sum", (node) => ({ ...node, context: "from-step" }))),
    ).toContain("context");
    const withAgent = (change: Partial<TeamFlow["agents"][number]>) => ({
      ...graph,
      agents: graph.agents.map((agent) =>
        agent.id === "writer" ? { ...agent, ...change } : agent,
      ),
    });
    expect(validateTeamFlow(withAgent({ skills: ["orchestration:ship"] }))).toContainEqual(
      expect.objectContaining({ code: "agent", path: "agents.writer" }),
    );
    expect(validateTeamFlow(withAgent({ workspace: "isolated" }))).toContainEqual(
      expect.objectContaining({ code: "agent", path: "agents.writer" }),
    );
    expect(validateTeamFlow(withAgent({ workspace: "thread" }))).toEqual([]);
    const asking: TeamFlow = {
      ...graph,
      nodes: [...graph.nodes, { id: "ask", name: "Ask", kind: "agent", agentId: "dev" }],
      edges: [...graph.edges, { from: "sum", to: "ask", kind: "consult", limit: 1 }],
    };
    expect(codes(asking)).toContain("edge");
    // The same call from a full agent is fine: only the text-only caller is refused.
    expect(
      validateTeamFlow({
        ...asking,
        edges: [...graph.edges, { from: "more", to: "ask", kind: "consult", limit: 1 }],
      }),
    ).toEqual([]);
  });

  it("requires a reliable earlier agent step as the source, the same full agent's for from-step", () => {
    const graph = execution();
    const source = (id: string, sourceStepId: string | undefined) =>
      changeNode(graph, id, ({ sourceStepId: _old, ...node }) =>
        sourceStepId === undefined ? node : { ...node, sourceStepId },
      );
    expect(codes(source("sum", undefined))).toContain("context");
    expect(codes(source("sum", "gone"))).toContain("missing-reference");
    expect(codes(source("sum", "lint"))).toContain("context");
    expect(codes(source("sum", "more"))).toContain("context");
    expect(codes(source("sum", "start"))).toContain("context");
    // Another agent's work may be summarised, but only its own agent goes on in its session.
    expect(validateTeamFlow(source("more", "sum"))).toContainEqual(
      expect.objectContaining({ code: "context", path: "nodes.more" }),
    );
    expect(
      codes(changeNode(graph, "draft", (node) => ({ ...node, sourceStepId: "start" }))),
    ).toContain("context");

    // A router can skip the source on one branch.
    const routed: TeamFlow = {
      ...graph,
      agents: [...graph.agents],
      nodes: [
        { id: "start", name: "Message", kind: "start" },
        { id: "r", name: "Route", kind: "router", agentId: "dev" },
        { id: "a", name: "A", kind: "agent", agentId: "dev" },
        { id: "b", name: "B", kind: "agent", agentId: "dev" },
        {
          id: "j",
          name: "Join",
          kind: "agent",
          agentId: "dev",
          context: "from-step",
          sourceStepId: "a",
        },
        { id: "out", name: "Out", kind: "output" },
      ],
      edges: [
        { from: "start", to: "r", kind: "next" },
        { from: "r", to: "a", kind: "next", when: "A" },
        { from: "r", to: "b", kind: "next", when: "B" },
        { from: "a", to: "j", kind: "next" },
        { from: "b", to: "j", kind: "next" },
        { from: "j", to: "out", kind: "next" },
      ],
    };
    expect(validateTeamFlow(routed)).toContainEqual(
      expect.objectContaining({ code: "context", path: "nodes.j" }),
    );
    expect(
      validateTeamFlow(changeNode(routed, "j", (node) => ({ ...node, sourceStepId: "r" }))),
    ).toEqual([]);
  });

  it("allows a chain of continuations, but not two steps continuing the same turn", () => {
    const chain = changeNode(execution(), "out", (node) => ({
      ...node,
      agentId: "dev",
      context: "from-step",
      sourceStepId: "more",
    }));
    expect(validateTeamFlow(chain)).toEqual([]);
    const reused = changeNode(chain, "out", (node) => ({ ...node, sourceStepId: "draft" }));
    expect(validateTeamFlow(reused)).toContainEqual(
      expect.objectContaining({ code: "context", path: "nodes.out.sourceStepId" }),
    );
  });

  it("checks the same rules inside subflows, with sources from the subflow only", () => {
    const graph = execution();
    const nested: TeamFlow = {
      ...graph,
      nodes: [
        { id: "start", name: "Message", kind: "start" },
        { id: "draft", name: "Draft", kind: "agent", agentId: "dev" },
        { id: "inner", name: "Inner", kind: "subflow", subflowId: "checks" },
        { id: "out", name: "Result", kind: "output" },
      ],
      edges: [
        { from: "start", to: "draft", kind: "next" },
        { from: "draft", to: "inner", kind: "next" },
        { from: "inner", to: "out", kind: "next" },
      ],
      subflows: [
        {
          id: "checks",
          name: "Checks",
          entry: "s",
          nodes: [
            { id: "s", name: "S", kind: "start" },
            { id: "run", name: "Run", kind: "script", script: { path: "bin/check" } },
            {
              id: "go",
              name: "Go",
              kind: "agent",
              agentId: "dev",
              context: "from-step",
              sourceStepId: "draft",
            },
            { id: "o", name: "O", kind: "output" },
          ],
          edges: [
            { from: "s", to: "run", kind: "next" },
            { from: "run", to: "go", kind: "next" },
            { from: "go", to: "o", kind: "next" },
          ],
        },
      ],
    };
    expect(validateTeamFlow(nested)).toContainEqual(
      expect.objectContaining({ code: "missing-reference", path: "subflows.checks.nodes.go" }),
    );
    const inner = nested.subflows![0]!;
    const withRun = (change: (node: TeamFlowNode) => TeamFlowNode): TeamFlow => ({
      ...nested,
      subflows: [
        { ...inner, nodes: inner.nodes.map((node) => (node.id === "run" ? change(node) : node)) },
      ],
    });
    const { script: _script, ...bare } = inner.nodes.find((node) => node.id === "run")!;
    expect(validateTeamFlow(withRun(() => bare))).toContainEqual(
      expect.objectContaining({ code: "agent", path: "subflows.checks.nodes.run.script" }),
    );
  });
});

describe("addTeamFlowUsage", () => {
  it("adds known counters, keeps zero, leaves unknown unknown and never changes its inputs", () => {
    const first = { inputTokens: 100, cachedInputTokens: 80, outputTokens: 0, requests: 2 };
    const second = { inputTokens: 50, cachedInputTokens: 50, outputTokens: 7, requests: 1 };
    const frozenFirst = Object.freeze({ ...first });
    expect(addTeamFlowUsage(frozenFirst, second)).toEqual({
      inputTokens: 150,
      cachedInputTokens: 130,
      outputTokens: 7,
      requests: 3,
    });
    expect(frozenFirst).toEqual(first);
    expect(addTeamFlowUsage(undefined, undefined)).toBeUndefined();
    expect(addTeamFlowUsage(undefined, { outputTokens: 0 })).toEqual({ outputTokens: 0 });
    // A turn that reported nothing, or not every counter, makes the total a lower bound.
    expect(addTeamFlowUsage(first, undefined)).toEqual({ ...first, partial: true });
    expect(addTeamFlowUsage({ inputTokens: 1 }, { inputTokens: 2, requests: 1 })).toEqual({
      inputTokens: 3,
      requests: 1,
      partial: true,
    });
    expect(addTeamFlowUsage({ inputTokens: 1, partial: true }, { inputTokens: 2 })).toEqual({
      inputTokens: 3,
      partial: true,
    });
    expect(
      addTeamFlowUsage({ inputTokens: Number.MAX_SAFE_INTEGER }, { inputTokens: 5 })?.inputTokens,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
});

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

  it("lets a step read only results every route that reaches it has produced", () => {
    const step = (id: string, kind: TeamFlowNode["kind"] = "agent"): TeamFlowNode =>
      kind === "start" ? { id, name: id, kind } : { id, name: id, kind, agentId: "dev" };
    const flow = (
      steps: ReadonlyArray<TeamFlowNode>,
      edges: ReadonlyArray<[string, string, string?]>,
      reader: string,
      inputs: ReadonlyArray<string>,
    ): TeamFlow => ({
      ...starter(),
      nodes: [
        step("start", "start"),
        ...steps.map((node) =>
          node.id === reader ? { ...node, context: "selected" as const, inputs } : node,
        ),
        { id: "out", name: "Out", kind: "output" },
      ],
      edges: edges.map(([from, to, when]) => ({
        from,
        to,
        kind: "next" as const,
        ...(when === undefined ? {} : { when }),
      })),
    });
    const routed = (inputs: ReadonlyArray<string>) =>
      flow(
        [step("r", "router"), step("x"), step("y"), step("j")],
        [
          ["start", "r"],
          ["r", "x", "X"],
          ["r", "y", "Y"],
          ["x", "j"],
          ["y", "j"],
          ["j", "out"],
        ],
        "j",
        inputs,
      );
    // On route Y, `x` is skipped, so `j` would fail the run when it reads it.
    expect(validateTeamFlow(routed(["x"]))).toContainEqual(
      expect.objectContaining({ code: "context", path: "nodes.j" }),
    );
    expect(teamFlowReliableInputs(routed(["r"]), "j")).toEqual(new Set(["start", "r"]));
    expect(validateTeamFlow(routed(["r"]))).toEqual([]);

    const parallel = (inputs: ReadonlyArray<string>) =>
      flow(
        [step("a"), step("b"), step("j")],
        [
          ["start", "a"],
          ["start", "b"],
          ["a", "j"],
          ["b", "j"],
          ["j", "out"],
        ],
        "j",
        inputs,
      );
    expect(validateTeamFlow(parallel(["a", "b"]))).toEqual([]);
    expect(validateTeamFlow(parallel(["a"]))).toEqual([]);

    // A branch that rejoins inside another branch: the inner router always ran by the inner join.
    const nested = (reader: string, inputs: ReadonlyArray<string>) =>
      flow(
        [
          step("r1", "router"),
          step("r2", "router"),
          step("b"),
          step("c"),
          step("d"),
          step("j2"),
          step("j1"),
        ],
        [
          ["start", "r1"],
          ["r1", "r2", "Inner"],
          ["r1", "b", "Other"],
          ["r2", "c", "C"],
          ["r2", "d", "D"],
          ["c", "j2"],
          ["d", "j2"],
          ["j2", "j1"],
          ["b", "j1"],
          ["j1", "out"],
        ],
        reader,
        inputs,
      );
    expect(validateTeamFlow(nested("j2", ["r2"]))).toEqual([]);
    expect(validateTeamFlow(nested("j1", ["r1"]))).toEqual([]);
    expect(codes(nested("j1", ["r2"]))).toEqual(["context"]);
    expect(codes(nested("j2", ["c"]))).toEqual(["context"]);

    // A router whose branches meet again runs that meeting step whichever branch it takes.
    const merged = flow(
      [step("r", "router"), step("x"), step("y"), step("m"), step("n")],
      [
        ["start", "r"],
        ["start", "n"],
        ["r", "x", "X"],
        ["r", "y", "Y"],
        ["x", "m"],
        ["y", "m"],
        ["m", "n"],
        ["n", "out"],
      ],
      "n",
      ["m", "r"],
    );
    expect(validateTeamFlow(merged)).toEqual([]);

    // Thirty routers in a row give 2^30 routes; the check never lists them.
    const chain: Array<[string, string, string?]> = [["start", "r0"]];
    const routers = Array.from({ length: 30 }, (_, index) => index);
    for (const index of routers)
      chain.push(
        [`r${index}`, `x${index}`, "X"],
        [`r${index}`, `y${index}`, "Y"],
        [`x${index}`, `r${index + 1}`],
        [`y${index}`, `r${index + 1}`],
      );
    const long = flow(
      [
        ...routers.flatMap((index) => [
          step(`r${index}`, "router"),
          step(`x${index}`),
          step(`y${index}`),
        ]),
        step("r30"),
      ],
      [...chain, ["r30", "out"]],
      "r30",
      ["r0", "r29"],
    );
    expect(validateTeamFlow(long)).toEqual([]);
    expect(teamFlowReliableInputs(long, "r30").has("x29")).toBe(false);

    // Drafts with a loop, a missing step or no steps stay safe to ask about; a loop offers less.
    const loop = flow(
      [step("a"), step("b")],
      [
        ["start", "a"],
        ["a", "b"],
        ["b", "a"],
        ["b", "out"],
      ],
      "b",
      [],
    );
    expect(teamFlowReliableInputs(loop, "b")).toEqual(new Set(["a"]));
    expect(teamFlowReliableInputs(loop, "missing")).toEqual(new Set());
    expect(teamFlowReliableInputs({ nodes: [], edges: [] }, "start")).toEqual(new Set());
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
    expect(() => decodeFile(JSON.stringify({ ...file, formatVersion: 5 }))).toThrow();
    expect(() => decodeFile(JSON.stringify({ ...file, format: "other" }))).toThrow();
  });
});

describe("portable files with execution choices", () => {
  const chosen = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };

  it("versions a file that uses them, so an importer of the first format refuses it", () => {
    const file = exportTeamFlowFile(execution());
    expect(file.formatVersion).toBe(TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION);
    expect(exportTeamFlowFile(starter()).formatVersion).toBe(TEAM_FLOW_FILE_FORMAT_VERSION);
    expect(() => decodeOldFile(file)).toThrow();
    expect(() => decodeOldFile(exportTeamFlowFile(starter()))).not.toThrow();
    const explicitFull = {
      ...starter(),
      agents: starter().agents.map((agent) => ({ ...agent, execution: "full" as const })),
    };
    expect(exportTeamFlowFile(explicitFull).formatVersion).toBe(
      TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION,
    );
    // Clients ask the same question before saving to a server without the execution format.
    expect(teamFlowUsesExecution(execution())).toBe(true);
    expect(teamFlowUsesExecution(explicitFull)).toBe(true);
    expect(teamFlowUsesExecution(starter())).toBe(false);
    const nested = starter();
    expect(
      teamFlowUsesExecution({
        ...nested,
        subflows: [
          {
            id: "checks",
            name: "Checks",
            entry: "s",
            nodes: [
              { id: "s", name: "Start", kind: "start" },
              { id: "lint", name: "Lint", kind: "script", script: { path: "lint.sh" } },
              { id: "o", name: "Done", kind: "output" },
            ],
            edges: [],
          },
        ],
      }),
    ).toBe(true);
  });

  it("round-trips modes, scripts and sources without running or widening anything", () => {
    const decoded = decodeFile(encodeFile(exportTeamFlowFile(execution())));
    expect(decoded.flow.agents.find((agent) => agent.id === "writer")?.execution).toBe("text");
    const imported = importTeamFlowFile(
      decoded,
      Object.fromEntries(decoded.flow.agents.map((agent) => [agent.id, chosen])),
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.issues).toEqual([]);
    expect(imported.graph.agents.find((agent) => agent.id === "writer")?.execution).toBe("text");
    expect(imported.graph.agents.find((agent) => agent.id === "dev")?.execution).toBeUndefined();
    expect(imported.graph.nodes).toEqual(execution().nodes);
  });

  it("still imports a file of the first format as full agents", () => {
    const file = exportTeamFlowFile(starter());
    const imported = importTeamFlowFile(
      decodeFile(encodeFile(file)),
      Object.fromEntries(file.flow.agents.map((agent) => [agent.id, chosen])),
    );
    expect(
      imported.ok && imported.graph.agents.every((agent) => agent.execution === undefined),
    ).toBe(true);
  });
});

describe("conversation context", () => {
  const review = { id: "again", name: "Again", kind: "agent", agentId: "dev" } as const;
  /** Two developer steps that both keep their conversation, beside or after each other. */
  const twice = (beside: boolean): TeamFlow => ({
    name: "Twice",
    agents: starter().agents.filter((agent) => agent.id === "dev"),
    entry: "start",
    nodes: [
      { id: "start", name: "Start", kind: "start" },
      { ...review, id: "build", name: "Build", context: "conversation" },
      { ...review, context: "conversation" },
      { id: "out", name: "Answer", kind: "output" },
    ],
    edges: [
      { from: "start", to: "build", kind: "next" },
      { from: beside ? "start" : "build", to: "again", kind: "next" },
      ...(beside ? [{ from: "build", to: "out", kind: "next" } as const] : []),
      { from: "again", to: "out", kind: "next" },
    ],
  });

  it("refuses two steps at once in one agent's conversation, inside subflows too", () => {
    expect(validateTeamFlow(twice(false))).toEqual([]);
    expect(validateTeamFlow(twice(true))).toMatchObject([
      { code: "context", path: "nodes.again", message: expect.stringContaining('"Build"') },
    ]);
    const { agents, entry, nodes, edges } = twice(false);
    const nested: TeamFlow = {
      ...twice(true),
      nodes: twice(true).nodes.map((node) =>
        node.id === "again"
          ? { id: "again", name: "Again", kind: "subflow", subflowId: "part" }
          : node,
      ),
      subflows: [{ id: "part", name: "Part", entry, nodes, edges }],
    };
    expect(validateTeamFlow(nested)).toMatchObject([{ code: "context", path: "nodes.again" }]);
    expect(
      codes({ ...twice(false), agents: agents.map((a) => ({ ...a, execution: "text" as const })) }),
    ).toContain("context");
  });
});

describe("fields and conditions", () => {
  const yesNo = { name: "needsTests", values: ["yes", "no"] };
  const branch = { from: "pick", kind: "next" } as const;
  /** Build says whether tests are needed; a router without an agent reads it later. */
  const decided = (change: (graph: TeamFlow) => TeamFlow = (graph) => graph): TeamFlow =>
    change({
      name: "Decided",
      agents: starter().agents.filter((agent) => agent.id === "dev" || agent.id === "rev"),
      entry: "start",
      nodes: [
        { id: "start", name: "Start", kind: "start" },
        { id: "build", name: "Build", kind: "agent", agentId: "dev", fields: [yesNo] },
        { id: "test", name: "Test", kind: "agent", agentId: "rev" },
        {
          id: "review",
          name: "Review",
          kind: "agent",
          agentId: "rev",
          fields: [{ name: "verdict", values: ["pass", "fail"] }, { name: "note" }],
        },
        { id: "pick", name: "Pick", kind: "router" },
        { id: "long", name: "Long", kind: "output" },
        { id: "short", name: "Short", kind: "output" },
      ],
      edges: [
        { from: "start", to: "build", kind: "next" },
        { from: "build", to: "review", kind: "next" },
        { from: "build", to: "test", kind: "next", match: { field: "needsTests", equals: "Yes" } },
        {
          from: "review",
          to: "build",
          kind: "return",
          limit: 2,
          match: { field: "verdict", equals: "fail" },
        },
        { from: "review", to: "pick", kind: "next" },
        { from: "test", to: "pick", kind: "next" },
        {
          ...branch,
          to: "long",
          when: "Tested",
          match: { step: "build", field: "needsTests", equals: "yes" },
        },
        { ...branch, to: "short", when: "Otherwise" },
      ],
    });
  const changeEdge = (at: number, patch: Partial<TeamFlowEdge>) => (graph: TeamFlow) => ({
    ...graph,
    edges: graph.edges.map((edge, index) => (index === at ? { ...edge, ...patch } : edge)),
  });
  const at = (graph: TeamFlow) => validateTeamFlow(graph).map(({ code, path }) => [code, path]);

  it("takes conditional branches, returns and a router without an agent", () => {
    expect(validateTeamFlow(decided())).toEqual([]);
    // The tester can be skipped, so no later step may count on its result.
    expect([...teamFlowReliableInputs(decided(), "pick")].sort()).toEqual([
      "build",
      "review",
      "start",
    ]);
  });

  it.each([
    [
      "an unknown field",
      changeEdge(2, { match: { field: "tests", equals: "yes" } }),
      "missing-reference",
      "edges.2",
    ],
    [
      "a value the field lacks",
      changeEdge(2, { match: { field: "needsTests", equals: "maybe" } }),
      "route",
      "edges.2",
    ],
    [
      "a field of a step that may be skipped",
      (graph: TeamFlow) =>
        changeEdge(6, { match: { step: "test", field: "ok", equals: "yes" } })(
          changeNode(graph, "test", (node) => ({ ...node, fields: [{ name: "ok" }] })),
        ),
      "context",
      "edges.6",
    ],
    [
      "no unconditional next",
      changeEdge(1, { match: { request: "contains", text: "x" } }),
      "route",
      "nodes.build",
    ],
    [
      "a router without an agent and no fallback",
      changeEdge(7, { match: { request: "command", text: "x" } }),
      "agent",
      "nodes.pick.agentId",
    ],
    [
      "a first word that is a provider command",
      changeEdge(6, { match: { request: "command", text: "/ship" } }),
      "route",
      "nodes.pick.match",
    ],
    [
      "a condition beside a router's agent",
      (graph: TeamFlow) => changeNode(graph, "pick", (node) => ({ ...node, agentId: "rev" })),
      "route",
      "edges.6",
    ],
    [
      "fields on a step without an agent",
      (graph: TeamFlow) => changeNode(graph, "short", (node) => ({ ...node, fields: [yesNo] })),
      "agent",
      "nodes.short",
    ],
    [
      "a field listed twice",
      (graph: TeamFlow) =>
        changeNode(graph, "build", (node) => ({ ...node, fields: [yesNo, yesNo] })),
      "duplicate-id",
      "nodes.build",
    ],
    [
      "a return the agent decides beside one it does not",
      (graph: TeamFlow) => ({
        ...graph,
        nodes: [
          ...graph.nodes,
          { id: "plan", name: "Plan", kind: "agent" as const, agentId: "dev" },
        ],
        edges: [
          { from: "start", to: "plan", kind: "next" as const },
          { from: "plan", to: "build", kind: "next" as const },
          ...graph.edges.slice(1),
          { from: "review", to: "plan", kind: "return" as const, limit: 1 },
        ],
      }),
      "edge",
      "nodes.review",
    ],
  ] as ReadonlyArray<readonly [string, (graph: TeamFlow) => TeamFlow, string, string]>)(
    "refuses %s",
    (_, change, code, path) => {
      expect(at(decided(change))).toContainEqual([code, path]);
    },
  );
});

describe("the control format", () => {
  const chosen = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
  /** A change to the starter team or the execution team that needs format 3. */
  const uses: Record<string, TeamFlow> = {
    fields: changeNode(starter(), "review", (node) => ({
      ...node,
      fields: [{ name: "verdict", values: ["pass", "fail"], description: "Your judgement." }],
    })),
    conditions: {
      ...starter(),
      edges: starter().edges.map((edge) =>
        edge.kind === "next" && edge.to === "test"
          ? { ...edge, match: { request: "contains", text: "test" } }
          : edge,
      ),
    },
    "a router without an agent": {
      ...starter(),
      nodes: starter().nodes.map((node) =>
        node.id === "route" ? { id: "route", name: "Triage", kind: "router" } : node,
      ),
      edges: starter().edges.map((edge) =>
        edge.when === "Question" ? { ...edge, match: { request: "command", text: "ask" } } : edge,
      ),
    },
    "a consulted subflow": {
      ...starter(),
      nodes: starter().nodes.map((node) =>
        node.id === "consult"
          ? { id: "consult", name: "Study", kind: "subflow", subflowId: "study" }
          : node,
      ),
      subflows: [
        {
          id: "study",
          name: "Study",
          entry: "s",
          nodes: [
            { id: "s", name: "Start", kind: "start" },
            { id: "o", name: "Done", kind: "output", agentId: "rev" },
          ],
          edges: [{ from: "s", to: "o", kind: "next" }],
        },
      ],
    },
    "another step's worktree": changeNode(starter(), "test", (node) => ({
      ...node,
      workspaceFrom: "build",
    })),
    "skills of a step": changeNode(starter(), "build", (node) => ({ ...node, skills: ["tdd"] })),
    "a token budget": { ...starter(), budget: { tokens: 200_000 } },
    "a script approved once per run": changeNode(execution(), "lint", (node) => ({
      ...node,
      script: { ...node.script!, approval: "run" },
    })),
    conversation: changeNode(starter(), "build", (node) => ({ ...node, context: "conversation" })),
    subagents: {
      ...starter(),
      agents: starter().agents.map((agent) => ({ ...agent, subagents: true as const })),
    },
  };

  it("refuses a lean agent that may start subagents", () => {
    const graph = starter();
    const withAgent = (change: Partial<TeamFlow["agents"][number]>): TeamFlow => ({
      ...graph,
      agents: graph.agents.map((agent) => (agent.id === "dev" ? { ...agent, ...change } : agent)),
    });
    expect(validateTeamFlow(withAgent({ lean: "tools", subagents: true }))).toContainEqual(
      expect.objectContaining({
        code: "agent",
        path: "agents.dev",
        message: "A lean session cannot start subagents.",
      }),
    );
    expect(validateTeamFlow(withAgent({ lean: "tools" }))).toEqual([]);
  });

  it("refuses a lean text-only agent", () => {
    const graph = execution();
    const withAgent = (change: Partial<TeamFlow["agents"][number]>): TeamFlow => ({
      ...graph,
      agents: graph.agents.map((agent) =>
        agent.id === "writer" ? { ...agent, ...change } : agent,
      ),
    });
    expect(validateTeamFlow(withAgent({ lean: "tools" }))).toContainEqual(
      expect.objectContaining({
        code: "agent",
        path: "agents.writer",
        message: "A text-only agent has no session to make lean.",
      }),
    );
    expect(validateTeamFlow(withAgent({}))).toEqual([]);
  });

  it("gathers the skills a lean session keeps", () => {
    const graph = starter();
    const withSkills = (id: string, skills: ReadonlyArray<string>) => (node: TeamFlowNode) =>
      node.id === id ? { ...node, skills } : node;
    const flow: TeamFlow = {
      ...graph,
      agents: graph.agents.map((agent) =>
        agent.id === "dev" ? { ...agent, skills: ["a", "b"], lean: "project" as const } : agent,
      ),
      nodes: graph.nodes
        .map(withSkills("build", ["b", "c"]))
        .map(withSkills("test", ["d"]))
        .map(withSkills("consult", ["x"])),
    };
    const dev = flow.agents.find((agent) => agent.id === "dev")!;
    expect(teamFlowAgentLeanSession(flow, dev)).toEqual({
      level: "project",
      skills: ["a", "b", "c", "d"],
    });
    const nested: TeamFlow = {
      ...flow,
      subflows: [
        {
          id: "checks",
          name: "Checks",
          entry: "build",
          nodes: [{ ...flow.nodes.find((node) => node.id === "build")!, skills: ["e"] }],
          edges: [],
        },
      ],
    };
    expect(teamFlowAgentLeanSession(nested, dev)?.skills).toEqual(["a", "b", "c", "d", "e"]);
    const { lean: _lean, ...plain } = dev;
    expect(teamFlowAgentLeanSession(flow, plain)).toBeUndefined();
    expect(teamFlowAgentLeanSession(flow, { ...dev, execution: "text" })).toBeUndefined();
  });

  it("carries a lean agent through a file of its own format, which a format 3 reader refuses", () => {
    const graph: TeamFlow = {
      ...starter(),
      agents: starter().agents.map((agent) => ({ ...agent, lean: "tools" as const })),
    };
    expect(teamFlowReadableAt(graph, TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION)).toBe(false);
    expect(teamFlowReadableAt(graph, TEAM_FLOW_FILE_LEAN_FORMAT_VERSION)).toBe(true);
    const file = decodeFile(encodeFile(exportTeamFlowFile(graph)));
    expect(file.formatVersion).toBe(TEAM_FLOW_FILE_LEAN_FORMAT_VERSION);
    const imported = importTeamFlowFile(
      file,
      Object.fromEntries(graph.agents.map((agent) => [agent.id, chosen])),
    );
    expect(imported.ok && imported.graph.agents.map((agent) => agent.lean)).toEqual(
      graph.agents.map(() => "tools"),
    );
  });

  it.each(Object.entries(uses))(
    "carries %s through a file, and an older reader refuses it",
    (_, graph) => {
      expect(validateTeamFlow(graph)).toEqual([]);
      expect(teamFlowReadableAt(graph, TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION)).toBe(false);
      const file = decodeFile(encodeFile(exportTeamFlowFile(graph)));
      expect(file.formatVersion).toBe(TEAM_FLOW_FILE_CONTROL_FORMAT_VERSION);
      const imported = importTeamFlowFile(
        file,
        Object.fromEntries(graph.agents.map((agent) => [agent.id, chosen])),
      );
      expect(imported).toEqual({
        ok: true,
        graph: {
          ...graph,
          agents: graph.agents.map((agent) => ({ ...agent, modelSelection: chosen })),
        },
        issues: [],
      });
    },
  );
});

describe("readers of the first format", () => {
  // The agent and get input of T3 Code before the execution format, field for field.
  const decodeOldAgent = Schema.decodeUnknownSync(
    Schema.Struct({ id: Schema.String, name: Schema.String, modelSelection: Schema.Unknown }),
  );
  const decodeOldGetInput = Schema.decodeUnknownSync(
    Schema.Struct({ id: Schema.String, version: Schema.Number }),
  );

  it("needs the execution format only for a graph that uses it", () => {
    const writer = execution().agents.find((agent) => agent.id === "writer")!;
    // What a server must not hand such a reader: the text-only agent comes back as a full one.
    expect(decodeOldAgent(writer)).not.toHaveProperty("execution");
    expect(teamFlowFormatVersion(starter())).toBe(TEAM_FLOW_FILE_FORMAT_VERSION);
    expect(teamFlowFormatVersion(execution())).toBe(TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION);
    for (const formatVersion of [undefined, 1, 2, 3])
      expect(teamFlowReadableAt(starter(), formatVersion)).toBe(true);
    expect(teamFlowReadableAt(execution(), undefined)).toBe(false);
    expect(teamFlowReadableAt(execution(), TEAM_FLOW_FILE_FORMAT_VERSION)).toBe(false);
    expect(teamFlowReadableAt(execution(), TEAM_FLOW_FILE_EXECUTION_FORMAT_VERSION)).toBe(true);
  });

  it("stores a run that uses the format so an older server still sees a team, and nothing to run", () => {
    // That server's run payload: a step or a graph with a script fails, and the whole flow drops.
    const oldKind = Schema.Literals(TeamFlowNodeKind.literals.filter((kind) => kind !== "script"));
    const decodeOldRun = Schema.decodeUnknownSync(
      Schema.Struct({
        teamFlowRun: ForwardCompatibleOptional(
          Schema.Struct({
            ...OrchestrationV2TeamFlowRunState.fields,
            graph: Schema.optional(
              Schema.Struct({ nodes: Schema.Array(Schema.Struct({ kind: oldKind })) }),
            ),
            steps: Schema.Array(Schema.Struct({ kind: oldKind })),
          }),
        ),
      }),
    );
    const encodeStored = Schema.encodeSync(stored);
    const decodeStored = Schema.decodeSync(stored);
    const at = "2026-12-15T00:00:00.000Z";
    const state: OrchestrationV2TeamFlowRunState = {
      flowId: TeamFlowId.make("exec"),
      version: 1,
      status: "running",
      graph: execution(),
      request: "Ship it.",
      steps: [
        {
          key: "lint#1",
          nodeId: "lint",
          kind: "script",
          scope: [],
          attempt: 1,
          status: "pending",
          current: true,
        },
      ],
      pendingStops: ["lint#1"],
      edges: [],
      agentThreads: [],
      launches: 1,
      restarts: 0,
      startedAt: at,
      updatedAt: at,
    };
    const plain = encodeRunState(state);
    expect(decodeOldRun({ teamFlowRun: plain }).teamFlowRun).toBeUndefined();
    const raw = JSON.parse(JSON.stringify(encodeStored({ teamFlowRun: state })));
    expect(decodeOldRun(raw).teamFlowRun).toMatchObject({ status: "paused", steps: [], edges: [] });
    expect(decodeOldRun(raw).teamFlowRun).not.toHaveProperty("pendingStops");
    expect(decodeStored(raw).teamFlowRun).toEqual(state);

    // A long step text alone needs format 3, but a lean agent in the graph still needs format 4.
    const lean: OrchestrationV2TeamFlowRunState = {
      ...state,
      graph: {
        ...starter(),
        agents: starter().agents.map((agent) => ({ ...agent, lean: "tools" as const })),
      },
      steps: [{ ...state.steps[0]!, nodeId: "build", kind: "agent", result: "x".repeat(9_000) }],
    };
    const leanRaw = JSON.parse(JSON.stringify(encodeStored({ teamFlowRun: lean })));
    expect(leanRaw.teamFlowRun.executionRun.format).toBe(TEAM_FLOW_FILE_LEAN_FORMAT_VERSION);
    expect(decodeStored(leanRaw).teamFlowRun).toEqual(lean);
  });

  it("lets a client name its format to new servers and still reach older ones", () => {
    const decodeGet = Schema.decodeUnknownSync(TeamFlowGetInput);
    const decodePublish = Schema.decodeUnknownSync(TeamFlowPublishInput);
    expect(decodeGet({ id: "team", version: 2 })).toEqual({ id: "team", version: 2 });
    expect(decodeGet({ id: "team", version: 2, formatVersion: 2 }).formatVersion).toBe(2);
    expect(() => decodeGet({ id: "team", version: 2, formatVersion: 0 })).toThrow();
    expect(decodePublish({ graph: starter() }).formatVersion).toBeUndefined();
    expect(decodePublish({ graph: execution(), formatVersion: 2 }).formatVersion).toBe(2);
    // A server that predates the field drops it instead of refusing the request.
    expect(decodeOldGetInput({ id: "team", version: 2, formatVersion: 2 })).toEqual({
      id: "team",
      version: 2,
    });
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

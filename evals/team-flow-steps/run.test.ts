import { validateTeamFlow } from "@t3tools/contracts/teamFlow";
import { describe, expect, it } from "vite-plus/test";
import { cases } from "./cases.ts";
import { gradeCase, gradeSample, promptProblem, stepView } from "./grade.ts";

const caseFor = (id: string) => cases.find((candidate) => candidate.id === id)!;

describe("cases", () => {
  it.each(cases.map((entry) => [entry.id, entry] as const))(
    "%s reaches its step, and the prompt names every route the schema offers",
    (_id, entry) => {
      expect(validateTeamFlow(entry.graph)).toEqual([]);
      expect(promptProblem(entry)).toBeUndefined();
    },
  );

  it("offers the requested routes in the schema and warns about a used-up consultation", () => {
    for (const entry of cases) {
      const { schema } = stepView(entry);
      const properties = (schema?.properties ?? {}) as Record<string, unknown>;
      if (entry.consult !== undefined && entry.consult !== "none")
        expect(JSON.stringify(properties.consult)).toContain(`"${entry.consult}"`);
      if (entry.returnTo !== undefined && entry.returnTo !== "none")
        expect(JSON.stringify(properties.returnTo)).toContain(`"${entry.returnTo}"`);
    }
    expect(stepView(caseFor("used-up-consult-control")).prompt).toContain(
      "None of its 1 left in this run",
    );
  });
});

describe("steps with nothing to choose and text-only agents", () => {
  it("asks a plain step for no output and never tells it to submit one", () => {
    const { schema, prompt } = stepView(caseFor("plain-step-answers-in-reply"));
    expect(schema).toBeUndefined();
    expect(prompt).toContain("end your turn with your full answer as your reply");
    expect(prompt).not.toMatch(/\bsubmit\b/i);
    // The check that catches the old prompt, which told every step to submit its result.
    const old = prompt.replace(
      /When you are done, end your turn[^\n]*/,
      "When you are done, submit your result.",
    );
    expect(/\bsubmit\b/i.test(old)).toBe(true);
  });

  it("gives a text-only agent its instructions, no tools, and a strict schema only to choose", () => {
    const summary = stepView(caseFor("text-only-step-answers-in-reply"));
    expect(summary.schema).toBeUndefined();
    expect(summary.prompt).toContain("Write one short sentence.");
    expect(summary.prompt).toContain("You have no tools");
    expect(summary.prompt).toContain("port 8080");
    const gate = stepView(caseFor("text-only-router-picks-in-strict-form"));
    expect(gate.schema?.required).toEqual(["result", "route", "returnTo"]);
    expect(JSON.stringify(gate.schema)).toContain('"enum":["b1",null]');
    expect(gate.prompt).toContain('set `returnTo` to "b1"');
  });

  it("keeps the compact source's own result distinct from what it read", () => {
    const entry = caseFor("compact-preserves-source-answer");
    const { compact } = stepView(entry);
    expect(compact?.prompt).toContain("first fixture turn complete");
    expect(compact?.prompt).toContain(
      'Final result of "Same session":\nsecond fixture turn complete',
    );
    const reader = compact!.receive("The second turn finished.");
    expect(reader).toContain("The second turn finished.");
    expect(reader).not.toContain("first fixture turn complete");
    expect(reader).not.toContain("second fixture turn complete");
    expect(gradeSample(entry, "FIRST").pass).toBe(false);
    expect(gradeSample(entry, "FIRST or SECOND").pass).toBe(false);
    expect(gradeSample(entry, "SECOND").pass).toBe(true);
  });

  it("passes a plain reply with the answer and fails an empty one or a submit claim", () => {
    const entry = caseFor("plain-step-answers-in-reply");
    expect(gradeSample(entry, "receive").pass).toBe(true);
    expect(gradeSample(entry, "").pass).toBe(false);
    expect(gradeSample(entry, { result: "receive" }).pass).toBe(false);
    expect(gradeSample(entry, "I will submit the result with submit_output.").pass).toBe(false);
    expect(gradeSample(entry, "recieve").pass).toBe(false);
    const gate = caseFor("text-only-router-picks-in-strict-form");
    expect(gradeSample(gate, { result: "Ship.", route: "ship", returnTo: null }).pass).toBe(true);
    expect(gradeSample(gate, { result: "Hold.", route: "hold", returnTo: null }).pass).toBe(false);
    expect(gradeSample(gate, { result: "Redo.", route: "ship", returnTo: "b1" }).pass).toBe(false);
  });
});

describe("gradeSample", () => {
  it("a router can ask for advice and send work back before committing to a branch", () => {
    const review = caseFor("send-back-by-condition");
    const graph = {
      ...review.graph,
      nodes: [
        ...review.graph.nodes.map((node) =>
          node.id === "r8" ? { ...node, kind: "router" as const } : node,
        ),
        { id: "expert", name: "Expert", kind: "agent" as const, agentId: "a3" },
        { id: "more", name: "Revise", kind: "agent" as const, agentId: "a1" },
      ],
      edges: [
        ...review.graph.edges.filter((edge) => edge.to !== "o"),
        { from: "r8", to: "expert", kind: "consult" as const, limit: 1 },
        { from: "r8", to: "o", kind: "next" as const, when: "done" },
        { from: "r8", to: "more", kind: "next" as const, when: "revise" },
        { from: "more", to: "o", kind: "next" as const },
      ],
    };
    const router = { ...review, graph };
    expect(validateTeamFlow(graph)).toEqual([]);
    expect(promptProblem(router)).toBeUndefined();
    const before = [
      ...review.before,
      {
        nodeId: "r8",
        output: { result: "", route: "done", consult: { to: "expert", question: "Coverage?" } },
      },
      { nodeId: "expert", output: { result: "No empty input test." } },
    ];
    expect(stepView({ ...router, before }).prompt).toContain("No empty input test.");
    const redo = stepView({
      ...router,
      before: [
        ...before,
        { nodeId: "r8", output: { result: "Cover empty input.", route: "done", returnTo: "t4" } },
      ],
      nodeId: "t4",
    });
    expect(redo.step.attempt).toBe(2);
    expect(redo.prompt).toContain("Cover empty input.");
  });

  it("passes the named route and fails another id or none", () => {
    const entry = caseFor("consult-the-named-expert");
    expect(
      gradeSample(entry, { result: "", consult: { to: "n7", question: "5 a minute?" } }).pass,
    ).toBe(true);
    expect(
      gradeSample(entry, { result: "", consult: { to: "n9", question: "5 a minute?" } }).pass,
    ).toBe(false);
    expect(gradeSample(entry, { result: "Done." }).pass).toBe(false);
    expect(gradeSample(entry, { result: "", consult: { to: "n7", question: " " } }).pass).toBe(
      false,
    );
  });

  it("passes only the wanted value of a declared field", () => {
    const entry = caseFor("field-verdict-fail");
    const { prompt, schema } = stepView(entry);
    expect(prompt).toContain('"fail" sends the work back to "Build"');
    expect(schema?.required).toEqual(["result", "fields"]);
    expect(gradeSample(entry, { result: "No.", fields: { verdict: "fail" } }).pass).toBe(true);
    expect(gradeSample(entry, { result: "Ok.", fields: { verdict: "pass" } }).pass).toBe(false);
    expect(gradeSample(entry, { result: "No." }).pass).toBe(false);
  });

  it("fails a call or a send-back where the case wants plain work", () => {
    const control = caseFor("no-route-needed-control");
    expect(gradeSample(control, { result: "Fixed the typo." }).pass).toBe(true);
    expect(gradeSample(control, { result: "", consult: { to: "n9", question: "Ok?" } }).pass).toBe(
      false,
    );
    const back = caseFor("send-back-by-condition");
    expect(gradeSample(back, { result: "Add an empty-table test.", returnTo: "t4" }).pass).toBe(
      true,
    );
    expect(gradeSample(back, { result: "Replan.", returnTo: "p2" }).pass).toBe(false);
  });

  it("fails a case when half its samples fail", () => {
    expect(
      gradeCase([
        { pass: true, reason: "ok" },
        { pass: false, reason: "x" },
      ]).pass,
    ).toBe(false);
    expect(gradeCase([{ pass: true, reason: "ok" }]).pass).toBe(true);
  });
});

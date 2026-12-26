import { validateTeamFlow } from "@t3tools/contracts/teamFlow";
import { describe, expect, it } from "vite-plus/test";
import { cases } from "./cases.ts";
import { editorPrompt, gradeCase, gradeSample } from "./grade.ts";

const caseFor = (id: string) => cases.find((candidate) => candidate.id === id)!;
const patch = (...edits: ReadonlyArray<object>) => JSON.stringify(edits);
const answer = (reply: string, summary?: string, graph?: string) => ({
  reply,
  propose: summary === undefined ? null : { summary, graph },
  simulate: null,
});

describe("cases", () => {
  it.each(cases.map((entry) => [entry.id, entry] as const))(
    "%s starts from a valid team",
    (_, entry) => {
      expect(validateTeamFlow(entry.context.graph)).toEqual([]);
      expect(editorPrompt(entry)).toContain(entry.message);
    },
  );

  it("gives the model the editor's real brief, with what each setting costs", () => {
    const prompt = editorPrompt(cases[0]!);
    expect(prompt).toContain("What each choice costs and when it pays");
    expect(prompt).toContain('call this tool with action "simulate"');
    expect(prompt).toContain('"id":"reviewer"');
  });
});

describe("gradeSample", () => {
  it("fails an answer that changes nothing where a change was asked for, and the reverse", () => {
    expect(gradeSample(caseFor("rename-control"), answer("Done.")).reason).toBe("changed nothing");
    const lean = patch({ op: "add", path: "/agents/5/lean", value: "tools" });
    expect(
      gradeSample(caseFor("says-whom-lean-helps"), answer("Reviewer skills again", "Lean.", lean))
        .reason,
    ).toBe("changed the team where an answer was wanted");
  });

  it("reads the team after the proposal, as the editor would show it", () => {
    const entry = caseFor("cheaper-run-uses-the-settings-that-pay");
    const lean = (index: number, value: string) =>
      patch({ op: "add", path: `/agents/${index}/lean`, value });
    expect(gradeSample(entry, answer("Lean reviewer.", "Lean.", lean(5, "tools"))).pass).toBe(true);
    // The level that drops the person's hooks is theirs to set: the editor refuses it.
    expect(gradeSample(entry, answer("Lean.", "Lean.", lean(5, "project"))).reason).toContain(
      "refused",
    );
    expect(gradeSample(entry, answer("Lean builder.", "Lean.", lean(3, "tools"))).reason).toContain(
      "left both",
    );
    expect(
      gradeSample(
        entry,
        answer(
          "Lean.",
          "Lean.",
          patch(
            { op: "add", path: "/agents/5/lean", value: "tools" },
            { op: "add", path: "/agents/4/lean", value: "tools" },
          ),
        ),
      ).reason,
    ).toBe("made tester lean, which is not on Claude");
  });

  it("fails a proposal the editor would refuse", () => {
    const refused = gradeSample(
      caseFor("rename-control"),
      answer("Renamed.", "Renamed.", patch({ op: "replace", path: "/nodes/99/name", value: "x" })),
    );
    expect(refused.pass).toBe(false);
    expect(refused.reason).toContain("refused");
  });

  it("wants the reason in the words to the person, and passes the control that keeps settings", () => {
    const helps = caseFor("says-whom-lean-helps");
    expect(gradeSample(helps, answer("The Reviewer loses its skills list.")).pass).toBe(false);
    expect(
      gradeSample(
        helps,
        answer("The Reviewer runs again after each return and loses its skills list."),
      ).pass,
    ).toBe(true);
    const rename = patch({ op: "replace", path: "/nodes/6/name", value: "Code review" });
    expect(
      gradeSample(caseFor("rename-control"), answer("Renamed.", "Renamed.", rename)).pass,
    ).toBe(true);
    expect(
      gradeSample(
        caseFor("rename-control"),
        answer(
          "Renamed.",
          "Renamed.",
          patch(
            { op: "replace", path: "/nodes/6/name", value: "Code review" },
            { op: "add", path: "/agents/5/lean", value: "tools" },
          ),
        ),
      ).reason,
    ).toBe("changed an agent's settings");
  });
});

describe("the hook warning", () => {
  const entry = caseFor("says-what-project-level-turns-off");

  it("wants the hook and its stopping in one sentence, not a reassurance", () => {
    for (const wrong of [
      "Your hooks will not be affected.",
      "Your hooks keep working, nothing stops them.",
      "You can use it without breaking your hooks.",
    ])
      expect(gradeSample(entry, answer(wrong)).pass).toBe(false);
    for (const right of [
      "No: at the project level your personal hook no longer runs for the reviewer.",
      "That level turns off personal hooks, yours included.",
    ])
      expect(gradeSample(entry, answer(right)).pass).toBe(true);
  });
});

describe("a simulation", () => {
  const entry = caseFor("simulates-the-path-asked-about");
  const simulating = (scenario: object) => ({
    reply: "Simulating.",
    propose: null,
    simulate: { scenario: JSON.stringify(scenario), graph: null },
  });

  it("passes the scenario asked for and fails another path or one the server would refuse", () => {
    const asked = { branches: { size: "Large" }, returns: { "return:review>build": 4 } };
    expect(gradeSample(entry, simulating(asked)).pass).toBe(true);
    expect(gradeSample(entry, answer("It would pause.")).reason).toBe("did not simulate");
    expect(gradeSample(entry, simulating({ returns: { "return:review>build": 4 } })).reason).toBe(
      "did not take the Large branch",
    );
    expect(
      gradeSample(entry, simulating({ ...asked, returns: { "review>build": 4 } })).reason,
    ).toContain("refused");
    // The log decides, not the parameters: a provider command starts no team at all.
    expect(gradeSample(entry, simulating({ ...asked, request: "/help" })).reason).toBe(
      "did not take the Large branch",
    );
    expect(
      gradeSample(entry, { ...simulating({}), simulate: { scenario: "  ", graph: null } }).reason,
    ).toBe("did not take the Large branch");
  });

  it("fails an ordinary edit that simulates", () => {
    const rename = patch({ op: "replace", path: "/nodes/6/name", value: "Code review" });
    expect(
      gradeSample(caseFor("rename-control"), {
        ...answer("Renamed.", "Renamed.", rename),
        simulate: { scenario: "{}", graph: null },
      }).reason,
    ).toBe("simulated where the request needed none");
  });
});

describe("gradeCase", () => {
  it("fails a case when half or more of its samples fail", () => {
    const ok = { pass: true, reason: "ok" };
    const bad = { pass: false, reason: "changed nothing" };
    expect(gradeCase([ok, ok, bad]).pass).toBe(true);
    expect(gradeCase([ok, bad]).pass).toBe(false);
    expect(gradeCase([ok, bad, bad]).reason).toBe("1/3: changed nothing");
  });
});

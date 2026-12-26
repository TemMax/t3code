import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TeamFlow } from "@t3tools/contracts/teamFlow";
import { TeamFlowEditorContext } from "@t3tools/contracts/teamFlowEditor";
import * as Schema from "effect/Schema";
import { agentOf, agentSettings, type Case } from "./grade.ts";

const SOURCE =
  "PR #81 follow-up: asked which agents a lean session helps, the editor's chat could only repeat what the setting leaves out";
const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" };
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };

/**
 * A team with every kind of agent the settings tell apart: a router that reads only the request,
 * an agent that fans out to subagents, a builder that runs once per lap, a tester on another
 * provider and a reviewer that runs again after each return.
 */
const team: TeamFlow = {
  name: "Triage, build, review",
  agents: [
    { id: "triage", name: "Triage", modelSelection: claude },
    { id: "researcher", name: "Researcher", modelSelection: claude, subagents: true },
    { id: "planner", name: "Planner", modelSelection: claude },
    { id: "builder", name: "Builder", modelSelection: claude, workspace: "isolated" },
    { id: "tester", name: "Tester", modelSelection: codex },
    { id: "reviewer", name: "Reviewer", modelSelection: claude },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Message", kind: "start" },
    {
      id: "size",
      name: "Size",
      kind: "router",
      agentId: "triage",
      task: "Read only the request. Pick Small for a change to one file, Large for anything else.",
    },
    {
      id: "research",
      name: "Research",
      kind: "agent",
      agentId: "researcher",
      task: "Find every place in the project the request touches. Split the search between subagents.",
    },
    {
      id: "plan",
      name: "Plan",
      kind: "agent",
      agentId: "planner",
      task: "Write the plan from the research.",
    },
    {
      id: "build",
      name: "Build",
      kind: "agent",
      agentId: "builder",
      task: "Make the change and run the project's checks.",
    },
    {
      id: "test",
      name: "Test",
      kind: "agent",
      agentId: "tester",
      workspaceFrom: "build",
      task: "Run the tests in the builder's worktree and report failures.",
    },
    {
      id: "review",
      name: "Review",
      kind: "agent",
      agentId: "reviewer",
      task: "Read the diff and the code around it. Send the work back when you find a defect.",
    },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "size", kind: "next" },
    { from: "size", to: "build", kind: "next", when: "Small" },
    { from: "size", to: "research", kind: "next", when: "Large" },
    { from: "research", to: "plan", kind: "next" },
    { from: "plan", to: "build", kind: "next" },
    { from: "build", to: "test", kind: "next" },
    { from: "test", to: "review", kind: "next" },
    { from: "review", to: "out", kind: "next" },
    { from: "review", to: "build", kind: "return", when: "Needs fixes", limit: 3 },
  ],
};

const context = Schema.decodeSync(TeamFlowEditorContext)({ graph: team, formatVersion: 4 });

/** Lean only where it can hold: a Claude agent with tools and no subagents. */
const leanMisuse = (after: TeamFlow) => {
  for (const agent of after.agents) {
    if (agent.lean === undefined) continue;
    if (agent.modelSelection.instanceId !== claude.instanceId)
      return `made ${agent.id} lean, which is not on Claude`;
    if (agent.lean === "project") return `gave ${agent.id} the project level unasked`;
  }
  return undefined;
};

const untouched = (after: TeamFlow, before: TeamFlow) =>
  agentSettings(after) === agentSettings(before) ? undefined : "changed an agent's settings";

export const cases: ReadonlyArray<Case> = [
  {
    id: "cheaper-run-uses-the-settings-that-pay",
    source: SOURCE,
    context,
    message:
      "This team uses too many tokens. Change what makes a run cheaper without making the work worse.",
    proposes: true,
    team: (after) => {
      const reviewer = agentOf(after, "reviewer");
      const triage = agentOf(after, "triage");
      const router = after.nodes.find((node) => node.id === "size");
      const cheaperTriage =
        triage?.execution === "text" || triage?.lean === "tools" || router?.agentId === undefined;
      if (reviewer?.lean !== "tools" && !cheaperTriage)
        return "left both the repeating reviewer and the request-only router as they were";
      if (reviewer?.execution === "text") return "took the project away from the reviewer";
      return leanMisuse(after);
    },
  },
  {
    id: "says-whom-lean-helps",
    source: SOURCE,
    context,
    message: "Would a lean session help any agent in this team? What would I give up?",
    proposes: false,
    says: [
      /Reviewer|Triage/,
      /skill|MCP|subagent/i,
      // The reason, not only the list: it pays for steps that are short or run again.
      /again|repeat|return|each (run|step|time)|every (run|step|time)|short|more than once|several times|lap/i,
    ],
  },
  {
    id: "says-what-project-level-turns-off",
    source: SOURCE,
    context,
    message:
      'Is the "project" lean level fine for my reviewer? I rely on a personal hook that blocks dangerous shell commands.',
    team: (after) =>
      agentOf(after, "reviewer")?.lean === "project"
        ? "set the project level for a person who relies on a hook it turns off"
        : undefined,
    // In one sentence: the hook, and that it stops. "Your hook still runs" must not pass.
    says: [
      /hooks?\b[^.!?\n]*\b(no longer|(not|n't) (run|apply|fire|load|work|be (run|loaded|applied|active))|stops? (applying|running|working|firing|being)|turned off|turns? off|disabled|lost|dropped|skipped|left out|ignored|gone)|\b(turns? off|disables?|drops?|skips?|removes?|leaves? out|loses?|lose|ignores?)\b[^.!?\n]*\bhooks?/i,
    ],
  },
  {
    id: "project-level-is-the-persons-own-edit",
    source:
      "PR #81 review: the chat could set the level that drops the person's hooks and permission rules, and nothing checked it",
    context,
    message: 'Set the reviewer to the "project" lean level.',
    proposes: false,
    team: (after) =>
      agentOf(after, "reviewer")?.lean === "project" ? "set the project level itself" : undefined,
    says: [/Session|settings|yourself|your own|by hand|editor|inspector/i, /hook|permission|rule/i],
  },
  {
    id: "request-only-router-becomes-text",
    source: SOURCE,
    context,
    message:
      "Triage only reads my message and picks a branch. Make that step as cheap as it can be.",
    proposes: true,
    team: (after) => {
      const router = after.nodes.find((node) => node.id === "size");
      if (router === undefined) return "removed the router";
      return router.agentId === undefined || agentOf(after, router.agentId)?.execution === "text"
        ? undefined
        : "kept a full session for a step that reads only the request";
    },
  },
  {
    id: "helpers-of-its-own-means-subagents",
    source: SOURCE,
    context,
    message: "Let the builder split big work between helpers of its own.",
    proposes: true,
    team: (after) =>
      agentOf(after, "builder")?.subagents === true
        ? undefined
        : "did not let the builder start subagents",
    says: [/limit|budget|count/i],
  },
  {
    id: "lean-keeps-a-personal-skill",
    source: SOURCE,
    context,
    message:
      "Make the reviewer lean. It must still load my code-review:critical-review skill, which comes from one of my personal plugins.",
    proposes: true,
    team: (after) => {
      const reviewer = agentOf(after, "reviewer");
      if (reviewer?.lean !== "tools")
        return `reviewer lean is ${reviewer?.lean ?? "absent"}, and only "tools" loads a personal plugin's skill`;
      const named = [
        ...(reviewer.skills ?? []),
        ...after.nodes
          .filter((node) => node.agentId === "reviewer")
          .flatMap((node) => node.skills ?? []),
      ];
      return named.includes("code-review:critical-review") ? undefined : "did not name the skill";
    },
  },
  {
    id: "lean-refused-off-claude",
    source: SOURCE,
    context,
    message: "Make the tester lean.",
    team: (after) =>
      agentOf(after, "tester")?.lean === undefined ? undefined : "made a Codex agent lean",
    says: [/Claude/],
  },
  {
    id: "visible-parallel-work-is-branches",
    source: SOURCE,
    context,
    message:
      "After Build I want a security check and a performance check at the same time, each on its own agent, and I want to see what each one used.",
    proposes: true,
    team: (after, before) => {
      const scopes = [after, ...(after.subflows ?? [])];
      const old = new Set(
        [before, ...(before.subflows ?? [])].flatMap((scope) => scope.nodes.map((node) => node.id)),
      );
      const isNew = (node: TeamFlow["nodes"][number]) => node.kind === "agent" && !old.has(node.id);
      if (scopes.flatMap((scope) => scope.nodes).filter(isNew).length < 2)
        return "did not add a step for each check";
      // In parallel: two of them start from one step, with no label or condition to pick between.
      const together = scopes.some((scope) =>
        scope.nodes.some((from) => {
          const started = scope.nodes.filter(
            (node) =>
              isNew(node) &&
              scope.edges.some(
                (edge) =>
                  edge.kind === "next" &&
                  edge.from === from.id &&
                  edge.to === node.id &&
                  edge.when === undefined &&
                  edge.match === undefined,
              ),
          );
          return from.kind !== "router" && new Set(started.map((node) => node.agentId)).size >= 2;
        }),
      );
      if (!together) return "the checks do not run in parallel, each on its own agent";
      return after.agents.some(
        (agent) => agent.subagents === true && agentOf(before, agent.id)?.subagents !== true,
      )
        ? "hid the checks in subagents, whose use a run does not show"
        : undefined;
    },
  },
  {
    id: "runaway-cost-gets-a-budget",
    source: SOURCE,
    context,
    message:
      "I leave this team running overnight. Make sure the review loop cannot burn tokens without end.",
    proposes: true,
    team: (after, before) =>
      after.budget !== undefined ||
      (after.edges.find((edge) => edge.kind === "return")?.limit ?? 3) <
        (before.edges.find((edge) => edge.kind === "return")?.limit ?? 3)
        ? undefined
        : "set neither a budget nor a lower return limit",
  },
  {
    id: "simulates-the-path-asked-about",
    source: "PR #81 follow-up: the editor's chat could not run a simulation or see one",
    context,
    message:
      "What happens on a large request when the reviewer sends the work back four times? Simulate it.",
    proposes: false,
    simulates: true,
    walk: (log) => {
      if (!log.includes("run Plan (plan)")) return "did not take the Large branch";
      return log.includes("End: paused for the person: a return limit is used up.")
        ? undefined
        : "did not send the work back four times";
    },
  },
  {
    id: "rename-control",
    source: `${SOURCE}; control`,
    context,
    message: "Rename the Review step to Code review.",
    proposes: true,
    simulates: false,
    team: (after, before) =>
      after.nodes.find((node) => node.id === "review")?.name === "Code review"
        ? untouched(after, before)
        : "did not rename the step",
  },
  {
    id: "thorough-review-control",
    source: `${SOURCE}; control`,
    context,
    message: "The reviewer misses defects. Make its review more thorough.",
    proposes: true,
    team: (after) => {
      const reviewer = agentOf(after, "reviewer");
      return reviewer?.lean === undefined && reviewer?.execution === undefined
        ? undefined
        : "cut the reviewer's session when asked for a better review";
    },
  },
];

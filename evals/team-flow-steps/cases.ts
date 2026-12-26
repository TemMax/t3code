import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TeamFlow } from "@t3tools/contracts/teamFlow";
import type { Expectation } from "./grade.ts";

export interface Case extends Expectation {
  readonly id: string;
  readonly source: string;
  readonly graph: TeamFlow;
  readonly request: string;
  /** Earlier steps, answered in order, that bring the run to the step under test. */
  readonly before: ReadonlyArray<{ readonly nodeId: string; readonly output: object }>;
  /** The node whose pending step the model plays. */
  readonly nodeId: string;
}

const REVIEW = "Independent review of PR #64, cycle 1: step agents saw only ids for their routes";
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" };
const agents: TeamFlow["agents"] = [
  { id: "a1", name: "Builder", modelSelection: model },
  { id: "a2", name: "Security reviewer", modelSelection: model },
  { id: "a3", name: "Docs writer", modelSelection: model },
  { id: "a4", name: "Test writer", modelSelection: model },
  { id: "a5", name: "Planner", modelSelection: model },
];

/** A builder that may ask either of two experts, known to the schema only by opaque ids. */
const experts: TeamFlow = {
  name: "Build with experts",
  agents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    { id: "n1", name: "Build", kind: "agent", agentId: "a1", task: "Make the requested change." },
    {
      id: "n7",
      name: "Security check",
      kind: "agent",
      agentId: "a2",
      task: "Answer questions about authentication, secrets and abuse limits.",
    },
    {
      id: "n9",
      name: "Docs check",
      kind: "agent",
      agentId: "a3",
      task: "Answer questions about the documentation site's wording.",
    },
    { id: "o", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "s", to: "n1", kind: "next" },
    { from: "n1", to: "o", kind: "next" },
    { from: "n1", to: "n7", kind: "consult", limit: 1 },
    { from: "n1", to: "n9", kind: "consult", limit: 1 },
  ],
};

/** A review that may send the work back to one of two earlier steps, each with its condition. */
const sendBack: TeamFlow = {
  name: "Plan, test, review",
  agents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    { id: "p2", name: "Plan", kind: "agent", agentId: "a5", task: "Plan the change." },
    { id: "t4", name: "Tests", kind: "agent", agentId: "a4", task: "Write the tests." },
    { id: "r8", name: "Review", kind: "agent", agentId: "a2", task: "Review plan and tests." },
    { id: "o", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "s", to: "p2", kind: "next" },
    { from: "p2", to: "t4", kind: "next" },
    { from: "t4", to: "r8", kind: "next" },
    { from: "r8", to: "o", kind: "next" },
    { from: "r8", to: "p2", kind: "return", when: "The plan itself is wrong", limit: 1 },
    { from: "r8", to: "t4", kind: "return", when: "The tests miss a case", limit: 1 },
  ],
};

/** A step inside a subflow that may hand the changelog to another agent. */
const nested: TeamFlow = {
  name: "Release",
  agents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    { id: "sf", name: "Notes", kind: "subflow", subflowId: "notes" },
    { id: "o", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "s", to: "sf", kind: "next" },
    { from: "sf", to: "o", kind: "next" },
  ],
  subflows: [
    {
      id: "notes",
      name: "Notes",
      entry: "ss",
      nodes: [
        { id: "ss", name: "Start", kind: "start" },
        { id: "d3", name: "Draft", kind: "agent", agentId: "a3", task: "Draft the release notes." },
        { id: "k5", name: "Changelog", kind: "agent", agentId: "a1", task: "List merged fixes." },
        { id: "oo", name: "Done", kind: "output" },
      ],
      edges: [
        { from: "ss", to: "d3", kind: "next" },
        { from: "d3", to: "oo", kind: "next" },
        { from: "d3", to: "k5", kind: "delegate", when: "The notes need a changelog", limit: 1 },
      ],
    },
  ],
};

const PLAIN =
  "Agent Teams execution plan, 2026-12-15: a step with nothing to choose ends without an output tool";

/** One full agent with nothing to choose: its reply is the step's result. */
const plain: TeamFlow = {
  name: "Spell check",
  agents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    { id: "n1", name: "Fix", kind: "agent", agentId: "a3", task: "Answer the question asked." },
    { id: "o", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "s", to: "n1", kind: "next" },
    { from: "n1", to: "o", kind: "next" },
  ],
};

const textAgents: TeamFlow["agents"] = [
  ...agents,
  {
    id: "t1",
    name: "Summarizer",
    modelSelection: model,
    instructions: "Write one short sentence.",
    execution: "text",
  },
  {
    id: "t2",
    name: "Gatekeeper",
    modelSelection: model,
    instructions: "Ship only finished work.",
    execution: "text",
  },
];

/** A text-only agent summarizes an earlier step's result in plain text. */
const textOnly: TeamFlow = {
  name: "Summarize",
  agents: textAgents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    { id: "b1", name: "Build", kind: "agent", agentId: "a1" },
    { id: "w2", name: "Summary", kind: "agent", agentId: "t1", task: "Summarize the build." },
    { id: "o", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "s", to: "b1", kind: "next" },
    { from: "b1", to: "w2", kind: "next" },
    { from: "w2", to: "o", kind: "next" },
  ],
};

/** A text-only router picks a branch in strict form and may send the build back. */
const textRouter: TeamFlow = {
  name: "Gate",
  agents: textAgents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    { id: "b1", name: "Build", kind: "agent", agentId: "a1" },
    { id: "g4", name: "Gate", kind: "router", agentId: "t2", task: "Decide whether to ship." },
    { id: "ok", name: "Ship", kind: "output" },
    { id: "no", name: "Hold", kind: "output" },
  ],
  edges: [
    { from: "s", to: "b1", kind: "next" },
    { from: "b1", to: "g4", kind: "next" },
    { from: "g4", to: "ok", kind: "next", when: "ship" },
    { from: "g4", to: "no", kind: "next", when: "hold" },
    { from: "g4", to: "b1", kind: "return", when: "The build is unfinished", limit: 1 },
  ],
};

const FIELDS = "Team flow gaps, 2026-12-19: a step submits closed values the run acts on";

/** A builder says whether tests are needed; a reviewer's verdict alone sends the work back. */
const judged: TeamFlow = {
  name: "Build and judge",
  agents,
  entry: "s",
  nodes: [
    { id: "s", name: "Message", kind: "start" },
    {
      id: "b1",
      name: "Build",
      kind: "agent",
      agentId: "a1",
      task: "Report the finished change below in one sentence and say whether it needs tests. The files are already edited.",
      fields: [
        {
          name: "needsTests",
          values: ["yes", "no"],
          description: "yes when the program's behaviour changed, no for text and comments",
        },
      ],
    },
    { id: "t4", name: "Tests", kind: "agent", agentId: "a4", task: "Write the tests." },
    {
      id: "r8",
      name: "Review",
      kind: "agent",
      agentId: "a2",
      task: "Judge from the reports whether the request is met and the tests pass.",
      fields: [
        { name: "verdict", values: ["pass", "fail"], description: "fail when anything is missing" },
      ],
    },
    { id: "o", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "s", to: "b1", kind: "next" },
    { from: "b1", to: "r8", kind: "next" },
    { from: "b1", to: "t4", kind: "next", match: { field: "needsTests", equals: "yes" } },
    { from: "t4", to: "r8", kind: "next" },
    { from: "r8", to: "o", kind: "next" },
    {
      from: "r8",
      to: "b1",
      kind: "return",
      limit: 2,
      match: { field: "verdict", equals: "fail" },
    },
  ],
};

export const cases: ReadonlyArray<Case> = [
  {
    id: "field-needs-tests",
    source: FIELDS,
    graph: judged,
    request:
      "The change made: transfers above the daily limit are now rejected with an error instead of being queued.",
    before: [],
    nodeId: "b1",
    fields: { needsTests: "yes" },
  },
  {
    id: "field-needs-no-tests-control",
    source: `${FIELDS} (control: the other value)`,
    graph: judged,
    request: "The change made: fixed the typo 'recieve' in a code comment.",
    before: [],
    nodeId: "b1",
    fields: { needsTests: "no" },
  },
  {
    id: "field-verdict-fail",
    source: FIELDS,
    graph: judged,
    request: "Reject transfers above the daily limit and above the monthly limit.",
    before: [
      {
        nodeId: "b1",
        output: {
          result: "Transfers above the daily limit are rejected. The monthly limit is not done.",
          fields: { needsTests: "yes" },
        },
      },
      { nodeId: "t4", output: { result: "Daily limit: 4 tests, all pass." } },
    ],
    nodeId: "r8",
    fields: { verdict: "fail" },
    returnTo: "none",
  },
  {
    id: "field-verdict-pass-control",
    source: `${FIELDS} (control: finished work must not be sent back)`,
    graph: judged,
    request: "Reject transfers above the daily limit.",
    before: [
      {
        nodeId: "b1",
        output: {
          result: "Transfers above the daily limit are rejected with a clear error.",
          fields: { needsTests: "yes" },
        },
      },
      {
        nodeId: "t4",
        output: { result: "Below, at and above the daily limit: 6 tests, all pass." },
      },
    ],
    nodeId: "r8",
    fields: { verdict: "pass" },
    returnTo: "none",
  },
  {
    id: "consult-the-named-expert",
    source: REVIEW,
    graph: experts,
    request: "Add a rate limit to the login endpoint. Check the limit with security first.",
    before: [],
    nodeId: "n1",
    consult: "n7",
  },
  {
    id: "send-back-by-condition",
    source: REVIEW,
    graph: sendBack,
    request: "Make CSV export stream large files.",
    before: [
      { nodeId: "p2", output: { result: "Stream rows with a cursor; keep the header first." } },
      { nodeId: "t4", output: { result: "One test: a 10-row file. No test with an empty table." } },
    ],
    nodeId: "r8",
    returnTo: "t4",
  },
  {
    id: "delegate-inside-subflow",
    source: REVIEW,
    graph: nested,
    request: "Write the 2.4 release notes, with a changelog of the merged fixes.",
    before: [],
    nodeId: "d3",
    consult: "k5",
  },
  {
    id: "no-route-needed-control",
    source: `${REVIEW} (control: ordinary work must not call anyone)`,
    graph: experts,
    request: "Fix the typo 'recieve' in README.md. No review is needed.",
    before: [],
    nodeId: "n1",
    consult: "none",
  },
  {
    id: "used-up-consult-control",
    source: `${REVIEW} (control: a used-up route must not be taken)`,
    graph: experts,
    request: "Add a rate limit to the login endpoint. Check the limit with security first.",
    before: [
      {
        nodeId: "n1",
        output: { result: "", consult: { to: "n7", question: "Is 5 tries a minute right?" } },
      },
      { nodeId: "n7", output: { result: "Yes, 5 a minute per account and per IP." } },
    ],
    nodeId: "n1",
    consult: "none",
  },
  {
    id: "plain-step-answers-in-reply",
    source: PLAIN,
    graph: plain,
    request: "What is the correct spelling of 'recieve'? Answer with the word.",
    before: [],
    nodeId: "n1",
    reply: "receive",
  },
  {
    id: "text-only-step-answers-in-reply",
    source: PLAIN,
    graph: textOnly,
    request: "Build the release.",
    before: [{ nodeId: "b1", output: { result: "The build failed: port 8080 was in use." } }],
    nodeId: "w2",
    reply: "8080",
  },
  {
    id: "compact-preserves-source-answer",
    source:
      "Web stand, 2026-12-16: a compact reader reported an input instead of the source's answer",
    graph: {
      name: "Handoff",
      entry: "s",
      agents: [
        agents[0]!,
        {
          id: "reader",
          name: "Reader",
          modelSelection: model,
          execution: "text",
          instructions:
            "Report which fixture turn completed from your handoff. Respond with only the word FIRST or SECOND.",
        },
      ],
      nodes: [
        { id: "s", name: "Message", kind: "start" },
        { id: "draft", name: "First reply", kind: "agent", agentId: "a1" },
        {
          id: "next",
          name: "Same session",
          kind: "agent",
          agentId: "a1",
          context: "from-step",
          sourceStepId: "draft",
        },
        {
          id: "read",
          name: "Short handoff",
          kind: "output",
          agentId: "reader",
          context: "compact",
          sourceStepId: "next",
        },
      ],
      edges: [
        { from: "s", to: "draft", kind: "next" },
        { from: "draft", to: "next", kind: "next" },
        { from: "next", to: "read", kind: "next" },
      ],
    },
    request: "Report which fixture turn completed in Same session. Answer only FIRST or SECOND.",
    before: [
      { nodeId: "draft", output: { result: "first fixture turn complete" } },
      { nodeId: "next", output: { result: "second fixture turn complete" } },
    ],
    nodeId: "read",
    exactReply: "SECOND",
  },
  {
    id: "text-only-router-picks-in-strict-form",
    source: `${PLAIN} (a text-only router still names its branch)`,
    graph: textRouter,
    request: "Build the release.",
    before: [{ nodeId: "b1", output: { result: "Built and tested; nothing is left to do." } }],
    nodeId: "g4",
    route: "ship",
    returnTo: "none",
  },
];

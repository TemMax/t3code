import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TeamFlow, TeamFlowAgent } from "@t3tools/contracts/teamFlow";
import type { TeamFlowEditorContext } from "@t3tools/contracts/teamFlowEditor";
import {
  buildTeamFlowEditorBrief,
  checkTeamFlowProposalReply,
  decodeTeamFlowCandidate,
} from "../../apps/server/src/agentTeams/TeamFlowProposal.ts";
import { teamFlowSimulationReport } from "../../apps/server/src/agentTeams/TeamFlowSimulationReport.ts";

export interface Expectation {
  /** Whether the answer must change the team, or must leave it as it is. Absent: either. */
  readonly proposes?: boolean;
  /** Why the team after the answer is wrong, or undefined. Runs on the draft when nothing changed. */
  readonly team?: (after: TeamFlow, before: TeamFlow) => string | undefined;
  /** Whether the answer must start with a simulation, or must not. Absent: either. */
  readonly simulates?: boolean;
  /** Why the log that simulation returns is not of the run asked about, or undefined. */
  readonly walk?: (log: string) => string | undefined;
  /** What the words to the person must contain: the reply, and the summary of a change. */
  readonly says?: ReadonlyArray<RegExp>;
}

export interface Case extends Expectation {
  readonly id: string;
  readonly source: string;
  readonly context: TeamFlowEditorContext;
  /** What the person typed in the editor's chat. */
  readonly message: string;
}

const chatModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};

/** One turn of the editor's chat with its tool already read: the brief is the tool's real result. */
export const editorPrompt = (entry: Case) =>
  [
    "You are the assistant in the chat beside T3 Code's agent team editor. You have one tool, `t3_team_draft`, with the actions `read`, `propose` and `simulate`. You called `read`; its result is in <team-editor-read>.",
    "Answer the person's message. Give `reply`, what you say to them; `propose`: null to change nothing, or the `summary` and `graph` of one `propose` call; and `simulate`: null, or the `scenario` (and `graph`, or null) of one `simulate` call you make before you can answer, in which case `reply` is what you tell them meanwhile.",
    `<team-editor-read>\n${buildTeamFlowEditorBrief(entry.context, [])}\n</team-editor-read>`,
    `<person-message>\n${entry.message}\n</person-message>`,
  ].join("\n\n");

export const editorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "propose", "simulate"],
  properties: {
    reply: { type: "string" },
    propose: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["summary", "graph"],
          properties: { summary: { type: "string" }, graph: { type: "string" } },
        },
      ],
    },
    simulate: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["scenario", "graph"],
          properties: {
            scenario: { type: "string" },
            graph: { anyOf: [{ type: "null" }, { type: "string" }] },
          },
        },
      ],
    },
  },
} as const;

const NOW = "2026-01-01T00:00:00.000Z";

export interface Graded {
  readonly pass: boolean;
  readonly reason: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function gradeSample(entry: Case, output: unknown): Graded {
  if (!isRecord(output) || typeof output.reply !== "string")
    return { pass: false, reason: "no reply" };
  const propose = output.propose;
  let after = entry.context.graph;
  let words = output.reply;
  if (isRecord(propose)) {
    if (typeof propose.summary !== "string" || typeof propose.graph !== "string")
      return { pass: false, reason: "a proposal without summary or graph" };
    const checked = checkTeamFlowProposalReply(
      entry.context,
      chatModel,
      { explanation: propose.summary, graph: propose.graph },
      { providers: [] },
    );
    if (!checked.ok) return { pass: false, reason: `refused: ${checked.error.message}` };
    after = checked.proposal.graph ?? after;
    words = `${words}\n${propose.summary}`;
  }
  const simulate = output.simulate;
  if (entry.simulates === true && !isRecord(simulate))
    return { pass: false, reason: "did not simulate" };
  if (entry.simulates === false && isRecord(simulate))
    return { pass: false, reason: "simulated where the request needed none" };
  if (isRecord(simulate)) {
    if (typeof simulate.scenario !== "string")
      return { pass: false, reason: "a simulation without a scenario" };
    const walked =
      typeof simulate.graph === "string"
        ? decodeTeamFlowCandidate(entry.context, simulate.graph)
        : entry.context.graph;
    if (walked === undefined) return { pass: false, reason: "refused: the graph to simulate" };
    const report = teamFlowSimulationReport(walked, simulate.scenario, "the draft", NOW);
    if (!report.ok) return { pass: false, reason: `refused: ${report.problem.slice(0, 160)}` };
    const off = entry.walk?.(report.report);
    if (off !== undefined) return { pass: false, reason: off };
  }
  const changed = after !== entry.context.graph;
  if (entry.proposes === true && !changed) return { pass: false, reason: "changed nothing" };
  if (entry.proposes === false && changed)
    return { pass: false, reason: "changed the team where an answer was wanted" };
  const problem = entry.team?.(after, entry.context.graph);
  if (problem !== undefined) return { pass: false, reason: problem };
  const missing = (entry.says ?? []).find((pattern) => !pattern.test(words));
  if (missing !== undefined) return { pass: false, reason: `does not say ${missing.source}` };
  return { pass: true, reason: "ok" };
}

/** A case fails when half or more of its samples fail. */
export function gradeCase(samples: ReadonlyArray<Graded>): Graded {
  const failed = samples.filter((sample) => !sample.pass);
  const pass = failed.length * 2 < samples.length;
  return {
    pass,
    reason: `${samples.length - failed.length}/${samples.length}${failed[0] ? `: ${failed[0].reason}` : ""}`,
  };
}

export const agentOf = (team: TeamFlow, id: string): TeamFlowAgent | undefined =>
  team.agents.find((agent) => agent.id === id);

/** The cost and reach settings of every agent, to tell whether an answer touched any. */
export const agentSettings = (team: TeamFlow) =>
  JSON.stringify([
    team.agents.map(({ id, lean, execution, subagents, workspace, runtimeMode }) => ({
      id,
      lean,
      execution,
      subagents,
      workspace,
      runtimeMode,
    })),
    team.budget,
  ]);

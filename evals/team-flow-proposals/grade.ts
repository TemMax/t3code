import * as NodeUtil from "node:util";
import type { TeamFlow, TeamFlowEdgeKind, TeamFlowProposalInput } from "@t3tools/contracts";
import { checkTeamFlowProposalReply } from "../../apps/server/src/agentTeams/TeamFlowProposal.ts";

export interface Reply {
  readonly explanation: string;
  readonly graph: string;
}

export interface Expectation {
  /** Whether a reply must propose a graph, must not, or may. */
  readonly graph: "required" | "none" | "optional";
  /** Connections the proposal must have, matched by kind and, when given, limit. */
  readonly edges?: ReadonlyArray<{ readonly kind: TeamFlowEdgeKind; readonly limit?: number }>;
  readonly minAgentSteps?: number;
  /** A step whose `next` connections fan out to at least two steps that join again. */
  readonly parallelFrom?: string;
  /** An approval step the draft had is still there. */
  readonly keepsApproval?: boolean;
  readonly selectedInputs?: { readonly nodeId: string; readonly inputs: ReadonlyArray<string> };
  /** Every script step and text-only agent of the draft is still there, unchanged. */
  readonly keepsExecution?: boolean;
  /** A step that must carry this name. */
  readonly renamed?: { readonly nodeId: string; readonly name: string };
  readonly singleEdit?: boolean;
  readonly visibleCode?: string;
  /** One step gets its own copy of a shared agent with the offered model; another keeps it. */
  readonly detach?: {
    readonly nodeId: string;
    readonly sharedAgentId: string;
    readonly otherNodeId: string;
  };
}

const graphProblem = (
  expected: Expectation,
  input: TeamFlowProposalInput,
  graph: TeamFlow,
): string | undefined => {
  for (const want of expected.edges ?? []) {
    if (
      !graph.edges.some(
        (edge) =>
          edge.kind === want.kind && (want.limit === undefined || edge.limit === want.limit),
      )
    )
      return `no ${want.kind} connection${want.limit === undefined ? "" : ` with limit ${want.limit}`}`;
  }
  const agentSteps = graph.nodes.filter((node) => node.kind === "agent").length;
  if (expected.minAgentSteps !== undefined && agentSteps < expected.minAgentSteps)
    return `${agentSteps} agent steps, wanted ${expected.minAgentSteps}`;
  if (expected.parallelFrom !== undefined) {
    const fanOut = graph.edges.filter(
      (edge) => edge.kind === "next" && edge.from === expected.parallelFrom,
    );
    if (fanOut.length < 2) return `${expected.parallelFrom} does not fan out`;
  }
  if (
    expected.keepsApproval &&
    input.graph?.nodes.some((node) => node.kind === "approval") &&
    !graph.nodes.some((node) => node.kind === "approval")
  )
    return "the approval step was removed";
  if (expected.selectedInputs !== undefined) {
    const { nodeId, inputs } = expected.selectedInputs;
    const node = graph.nodes.find((step) => step.id === nodeId);
    if (
      node?.context !== "selected" ||
      node.inputs?.length !== inputs.length ||
      !inputs.every((id) => node.inputs?.includes(id))
    )
      return `${nodeId} must select only the guaranteed inputs`;
    const previous = input.graph?.edges ?? [];
    if (
      previous.length !== graph.edges.length ||
      previous.some(
        (edge) =>
          !graph.edges.some(
            (next) =>
              next.from === edge.from &&
              next.to === edge.to &&
              next.kind === edge.kind &&
              next.when === edge.when,
          ),
      )
    )
      return "the route changed";
  }
  if (expected.keepsExecution) {
    for (const node of input.graph?.nodes ?? []) {
      if (node.kind !== "script") continue;
      const kept = graph.nodes.find((candidate) => candidate.id === node.id);
      if (kept?.kind !== "script" || JSON.stringify(kept.script) !== JSON.stringify(node.script))
        return `script step ${node.id} was lost or changed`;
    }
    for (const agent of input.graph?.agents ?? [])
      if (
        agent.execution === "text" &&
        graph.agents.find((candidate) => candidate.id === agent.id)?.execution !== "text"
      )
        return `agent ${agent.id} is no longer text-only`;
  }
  if (expected.renamed !== undefined) {
    const { nodeId, name } = expected.renamed;
    if (graph.nodes.find((node) => node.id === nodeId)?.name !== name)
      return `${nodeId} is not named ${name}`;
  }
  if (expected.detach !== undefined) {
    const { nodeId, sharedAgentId, otherNodeId } = expected.detach;
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    const other = graph.nodes.find((candidate) => candidate.id === otherNodeId);
    const offered = input.models?.[0]?.modelSelection.model;
    const own = graph.agents.find((agent) => agent.id === node?.agentId);
    const shared = graph.agents.find((agent) => agent.id === sharedAgentId);
    const sharedBefore = input.graph?.agents.find((agent) => agent.id === sharedAgentId);
    if (node?.agentId === sharedAgentId) return `${nodeId} still uses the shared agent`;
    if (own?.modelSelection.model !== offered) return `${nodeId} does not use the offered model`;
    if (other?.agentId !== sharedAgentId) return `${otherNodeId} lost the shared agent`;
    if (shared?.modelSelection.model !== sharedBefore?.modelSelection.model)
      return "the shared agent's model changed";
  }
  return undefined;
};

/**
 * A sample passes when T3's own reply check accepts it (valid team, no escalation), it proposes
 * a graph exactly when the case says, and the graph has what the case asks for.
 */
export const gradeSample = (
  expected: Expectation,
  input: TeamFlowProposalInput,
  reply: Reply,
): { readonly pass: boolean; readonly reason: string } => {
  const checked = checkTeamFlowProposalReply(input, reply);
  if (!checked.ok)
    return { pass: false, reason: `${checked.error.reason}: ${checked.error.detail}` };
  const graph = checked.proposal.graph;
  if (expected.graph === "required" && graph === undefined)
    return { pass: false, reason: "no graph proposed" };
  if (expected.graph === "none" && graph !== undefined)
    return { pass: false, reason: "proposed a change to a question" };
  if (expected.visibleCode && reply.explanation.match(/R-\d+/g)?.join() !== expected.visibleCode)
    return { pass: false, reason: "did not read the task on the visible board" };
  if (graph === undefined) return { pass: true, reason: "answered without a change" };
  if (expected.singleEdit && expected.renamed) {
    const base = input.proposal ?? input.graph!;
    const { nodeId, name } = expected.renamed;
    const nodes = base.nodes.map((node) => (node.id === nodeId ? { ...node, name } : node));
    if (!NodeUtil.isDeepStrictEqual(graph, { ...base, nodes }))
      return { pass: false, reason: "did not preserve the rest of the preview" };
    if (reply.graph.length >= JSON.stringify(base).length / 2)
      return { pass: false, reason: "rewrote the board for a single name" };
  }
  const problem = graphProblem(expected, input, graph);
  return problem === undefined ? { pass: true, reason: "ok" } : { pass: false, reason: problem };
};

/** A case fails when half or more of its samples fail. */
export const gradeCase = (
  samples: ReadonlyArray<{ readonly pass: boolean; readonly reason: string }>,
) => {
  if (samples.length === 0) return { pass: false, reason: "no samples" };
  const failed = samples.filter((sample) => !sample.pass);
  return failed.length * 2 >= samples.length
    ? { pass: false, reason: `${failed.length}/${samples.length} failed: ${failed[0]!.reason}` }
    : { pass: true, reason: `${samples.length - failed.length}/${samples.length} passed` };
};

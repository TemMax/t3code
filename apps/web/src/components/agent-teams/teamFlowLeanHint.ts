import {
  isTextOnlyTeamFlowAgent,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowEdge,
  type TeamFlowNode,
} from "@t3tools/contracts/teamFlow";

const scopes = (graph: TeamFlow) => [graph, ...(graph.subflows ?? [])];

/** Whether an agent that only reviews or routes would cost fewer tokens in a lean session. */
export const suggestsLeanSession = (graph: TeamFlow, agent: TeamFlowAgent): boolean => {
  if (
    agent.lean !== undefined ||
    isTextOnlyTeamFlowAgent(agent) ||
    agent.subagents === true ||
    (agent.skills ?? []).length > 0
  )
    return false;
  const steps: Array<{ node: TeamFlowNode; edges: ReadonlyArray<TeamFlowEdge> }> = [];
  for (const scope of scopes(graph))
    for (const node of scope.nodes)
      if (node.agentId === agent.id) steps.push({ node, edges: scope.edges });
  return (
    steps.length > 0 &&
    steps.every(
      ({ node, edges }) =>
        (node.skills ?? []).length === 0 &&
        (node.kind === "router" ||
          edges.some((edge) => edge.from === node.id && edge.kind === "return")),
    )
  );
};

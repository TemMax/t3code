import type {
  OrchestrationV2TeamFlowRunState,
  OrchestrationV2TeamFlowStep,
  TeamFlow,
  TeamFlowAgent,
  TeamFlowEdge,
  TeamFlowNode,
} from "@t3tools/contracts";
import { teamFlowNodeOf, teamFlowScope, teamFlowStepInputs } from "@t3tools/shared/teamFlowRuntime";

const PURPOSE_MAX = 200;

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

const FINISH =
  "Do this step yourself: start no subagents or other threads. When you are done, submit your result.";

/**
 * The consult, delegate and send-back routes the step's output schema offers, by name. The schema
 * carries only node ids, so without this an agent cannot tell what each id is for. Only the
 * target step's name, agent name and task or the connection's condition are shown: never its
 * instructions, model or workspace.
 */
function teamFlowStepRoutes(
  graph: TeamFlow,
  state: OrchestrationV2TeamFlowRunState,
  step: OrchestrationV2TeamFlowStep,
  node: TeamFlowNode,
): string[] {
  if (step.callerKey !== undefined) return [];
  const scope = teamFlowScope(graph, step.scope);
  if (scope === undefined) return [];
  const path = step.scope.map((part) => part.split("#")[0]!);
  const left = (edge: TeamFlowEdge) => {
    const limit = edge.limit ?? 0;
    const used =
      state.edges.find(
        (use) =>
          use.from === edge.from &&
          use.to === edge.to &&
          use.kind === edge.kind &&
          (use.subflowPath ?? []).join("/") === path.join("/"),
      )?.used ?? 0;
    const remaining = Math.max(0, limit - used);
    if (remaining > 0) return `${remaining} of ${limit} left in this run.`;
    const consequence =
      edge.kind === "return"
        ? "Sending work back again pauses the run for a person."
        : "Another request will be refused.";
    return `None of its ${limit} left in this run. ${consequence} Finish without it.`;
  };
  const describe = (edge: TeamFlowEdge) => {
    const target = scope.nodes.find((candidate) => candidate.id === edge.to);
    const agentName = graph.agents.find((agent) => agent.id === target?.agentId)?.name;
    const name = `"${target?.name ?? edge.to}"${agentName === undefined ? "" : ` (agent "${agentName}")`}`;
    const purpose =
      edge.when !== undefined
        ? ` Use it when: ${oneLine(edge.when, PURPOSE_MAX)}.`
        : target?.task !== undefined && target.task.trim() !== ""
          ? ` Its task: ${oneLine(target.task, PURPOSE_MAX)}`
          : "";
    return { name, purpose };
  };
  const lines: string[] = [];
  if (step.callsRefused !== true) {
    for (const edge of scope.edges) {
      if (edge.from !== node.id || (edge.kind !== "consult" && edge.kind !== "delegate")) continue;
      const { name, purpose } = describe(edge);
      lines.push(
        edge.kind === "delegate"
          ? `- Hand part of your work to ${name}: set \`consult.to\` to "${edge.to}" and \`consult.question\` to the part it does, then end your turn. Its result comes back to you in this thread and you finish the step.${purpose} ${left(edge)}`
          : `- Ask ${name}: set \`consult.to\` to "${edge.to}" and \`consult.question\` to your question, then end your turn. Its answer comes back to you in this thread.${purpose} ${left(edge)}`,
      );
    }
  }
  for (const edge of scope.edges) {
    if (edge.from !== node.id || edge.kind !== "return") continue;
    const { name, purpose } = describe(edge);
    lines.push(
      `- Send the work back to ${name} to be redone: set \`returnTo\` to "${edge.to}" and say in \`result\` what to fix.${purpose} ${left(edge)}`,
    );
  }
  if (lines.length === 0) return [];
  return [
    "Besides finishing, the result you submit can do only this. It reaches these steps through these fields alone: you get no other tools, skills or threads for them, and each one sees only what you put in the field.",
    ...(node.kind === "router"
      ? [
          "Supply a route with your answer. If you ask for help, the route is provisional. Choose again after the reply. A send-back takes priority over the route.",
        ]
      : []),
    ...lines,
  ];
}

/** What a step's agent is told. Its instructions reach it apart from this, as private context. */
export function teamFlowStepPrompt(input: {
  readonly graph: TeamFlow;
  readonly state: OrchestrationV2TeamFlowRunState;
  readonly step: OrchestrationV2TeamFlowStep;
  readonly agent: TeamFlowAgent;
  readonly node: TeamFlowNode;
  readonly transcript: string | undefined;
  /** The step goes on in a thread that already worked on it. */
  readonly resumes: boolean;
}): string {
  const { graph, state, step, agent, node } = input;
  const routes = teamFlowStepRoutes(graph, state, step, node);
  const withRoutes = routes.length === 0 ? [] : ["", ...routes];
  if (input.resumes && step.resume !== undefined)
    return [step.resume, ...withRoutes, "", FINISH].join("\n");
  const skills = (agent.skills ?? []).map((skill) => `$${skill}`).join(" ");
  const lines: string[] = [];
  if (skills !== "") lines.push(skills, "");
  if (step.callerKey !== undefined) {
    const caller = state.steps.find((candidate) => candidate.key === step.callerKey);
    const callerNode = caller === undefined ? undefined : teamFlowNodeOf(graph, caller);
    lines.push(
      `You are "${agent.name}" in the team flow "${graph.name}". ${callerNode?.name ?? "Another step"} ${step.callKind === "delegate" ? "hands you this part of its work" : "asks you"}:`,
      "",
      step.input ?? "",
      "",
      `Answer only that${step.callKind === "delegate" ? " part" : ""}; the step that asked goes on with your answer. ${FINISH}`,
    );
    return lines.join("\n");
  }
  lines.push(
    `You are "${agent.name}", doing the step "${node.name}" of the team flow "${graph.name}".`,
  );
  if (node.task !== undefined && node.task.trim() !== "") lines.push("", "Your task:", node.task);
  if (node.kind === "router") lines.push("", "Decide which branch the work takes next.");
  if (state.request !== undefined && node.context !== "selected") {
    lines.push("", "The request:", state.request);
  }
  if (input.transcript !== undefined && input.transcript !== "") {
    lines.push("", "The conversation before it:", input.transcript);
  }
  const inputs = teamFlowStepInputs(state, step);
  if (inputs.ok && inputs.inputs.length > 0) {
    lines.push("", "Results of the steps before yours:");
    for (const earlier of inputs.inputs) lines.push("", `## ${earlier.name}`, "", earlier.result);
  }
  if (step.feedback !== undefined) {
    lines.push("", "This step runs again because:", step.feedback);
  }
  lines.push(...withRoutes, "", FINISH);
  return lines.join("\n");
}

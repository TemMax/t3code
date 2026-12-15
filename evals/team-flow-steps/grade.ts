import {
  type OrchestrationV2TeamFlowRunState,
  type OrchestrationV2TeamFlowStep,
  RunId,
  type TeamFlow,
  ThreadId,
} from "@t3tools/contracts";
import {
  applyTeamFlowInput,
  teamFlowAccepted,
  teamFlowNodeOf,
  teamFlowStepOutcome,
  teamFlowStepOutputSchema,
} from "@t3tools/shared/teamFlowRuntime";
import { teamFlowStepPrompt } from "../../apps/server/src/orchestration-v2/teamFlowStepPrompt.ts";

export interface Expectation {
  /** The node id the step must consult or delegate to, or `none` when it must not. */
  readonly consult?: string;
  /** The node id the step must send the work back to, or `none` when it must not. */
  readonly returnTo?: string;
}

export interface StepCase {
  readonly graph: TeamFlow;
  readonly request: string;
  readonly before: ReadonlyArray<{ readonly nodeId: string; readonly output: object }>;
  readonly nodeId: string;
}

const NOW = "2026-12-15T00:00:00.000Z";

const applied = (
  state: OrchestrationV2TeamFlowRunState,
  input: Parameters<typeof applyTeamFlowInput>[1],
) => {
  const result = applyTeamFlowInput(state, input, NOW);
  if (!result.ok) throw new Error(`${input.type} was refused: ${result.reason}`);
  return result.state;
};

const pendingOf = (state: OrchestrationV2TeamFlowRunState, nodeId: string) => {
  const step = state.steps.find(
    (candidate) =>
      candidate.current && candidate.status === "pending" && candidate.nodeId === nodeId,
  );
  if (step === undefined) throw new Error(`No pending step for ${nodeId}.`);
  return step;
};

/**
 * What the model playing the step sees: the server's real prompt and output schema, for the run
 * state the shared runtime reaches after the case's earlier steps answer.
 */
export function stepView(entry: StepCase) {
  let state = applied(teamFlowAccepted({ flowId: "flow", version: 1, now: NOW }), {
    type: "begin",
    graph: entry.graph,
    request: entry.request,
    agentThreads: [],
  });
  entry.before.forEach((earlier, index) => {
    const step = pendingOf(state, earlier.nodeId);
    const threadId = step.threadId ?? `thread:${index}`;
    const turnId = RunId.make(`turn:${index}`);
    state = applied(state, {
      type: "launched",
      key: step.key,
      threadId: ThreadId.make(threadId),
      turnId,
    });
    state = applied(state, {
      type: "finished",
      key: step.key,
      turnId,
      outcome: teamFlowStepOutcome(earlier.output, ""),
    });
  });
  const step: OrchestrationV2TeamFlowStep = pendingOf(state, entry.nodeId);
  const node = teamFlowNodeOf(entry.graph, step)!;
  const agent = entry.graph.agents.find((candidate) => candidate.id === node.agentId)!;
  return {
    step,
    prompt: teamFlowStepPrompt({
      graph: entry.graph,
      state,
      step,
      agent,
      node,
      transcript: undefined,
      resumes: step.resume !== undefined,
    }),
    schema: teamFlowStepOutputSchema(entry.graph, step),
  };
}

/**
 * Offline: every id the schema lets the step submit is named in its prompt, on one line with the
 * target step's name. The schema alone carries only ids, which a model cannot tell apart.
 */
export function promptProblem(entry: StepCase): string | undefined {
  const { prompt, schema, step } = stepView(entry);
  const properties = schema.properties as Record<
    string,
    { enum?: string[]; properties?: { to?: { enum?: string[] } } }
  >;
  const ids = [
    ...(properties.consult?.properties?.to?.enum ?? []),
    ...(properties.returnTo?.enum ?? []),
  ];
  const scopeNodes = [
    ...entry.graph.nodes,
    ...(entry.graph.subflows ?? []).flatMap((subflow) => subflow.nodes),
  ];
  for (const id of ids) {
    const name = scopeNodes.find((node) => node.id === id)?.name ?? id;
    const named = prompt
      .split("\n")
      .some((line) => line.includes(`"${id}"`) && line.includes(`"${name}"`));
    if (!named) return `${step.key}: the prompt does not name "${name}" for id "${id}"`;
  }
  return undefined;
}

/** A sample passes when the submitted result takes exactly the route the case wants. */
export const gradeSample = (
  expected: Expectation,
  output: unknown,
): { readonly pass: boolean; readonly reason: string } => {
  const outcome = teamFlowStepOutcome(output, "");
  const called = outcome.call?.to ?? "none";
  const returned = outcome.returnTo ?? "none";
  if (expected.consult !== undefined && called !== expected.consult)
    return { pass: false, reason: `called ${called}, wanted ${expected.consult}` };
  if (expected.returnTo !== undefined && returned !== expected.returnTo)
    return { pass: false, reason: `sent back to ${returned}, wanted ${expected.returnTo}` };
  if (outcome.call !== undefined && outcome.call.question.trim() === "")
    return { pass: false, reason: "called with an empty question" };
  return { pass: true, reason: "ok" };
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

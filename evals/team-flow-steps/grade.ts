import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2TeamFlowRunState,
  OrchestrationV2TeamFlowStep,
} from "@t3tools/contracts/orchestrationV2";
import { isTextOnlyTeamFlowAgent, type TeamFlow } from "@t3tools/contracts/teamFlow";
import {
  applyTeamFlowInput,
  teamFlowAccepted,
  teamFlowNodeOf,
  teamFlowSourceStep,
  teamFlowStepDecides,
  teamFlowStepExecution,
  teamFlowStepOutcome,
  teamFlowStepOutputSchema,
  teamFlowTextStepOutputSchema,
} from "@t3tools/shared/teamFlowRuntime";
import {
  teamFlowCompactPrompt,
  teamFlowPromptHasRequest,
  teamFlowStepPrompt,
} from "../../apps/server/src/orchestration-v2/teamFlowStepPrompt.ts";

export interface Expectation {
  /** The node id the step must consult or delegate to, or `none` when it must not. */
  readonly consult?: string;
  /** The node id the step must send the work back to, or `none` when it must not. */
  readonly returnTo?: string;
  /** The branch a router must take. */
  readonly route?: string;
  /** The values the step must submit for its declared fields. */
  readonly fields?: Readonly<Record<string, string>>;
  /** A step with nothing to choose: its plain reply must be the answer and contain this. */
  readonly reply?: string;
  readonly exactReply?: string;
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
    const threadless = teamFlowStepExecution(entry.graph, step) !== "thread";
    state = applied(state, {
      type: "launched",
      key: step.key,
      ...(threadless ? {} : { threadId: ThreadId.make(threadId) }),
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
  const textOnly = isTextOnlyTeamFlowAgent(agent);
  // As the runtime asks: a text-only agent in strict form, a step with nothing to choose for none.
  const schema = textOnly
    ? teamFlowTextStepOutputSchema(entry.graph, step)
    : teamFlowStepDecides(entry.graph, step)
      ? teamFlowStepOutputSchema(entry.graph, step)
      : undefined;
  const source = teamFlowSourceStep(state, step);
  if (!source.ok) throw new Error(source.reason);
  const from = node.context === "compact" ? source.source : undefined;
  const receive = (summary?: string) =>
    teamFlowStepPrompt({
      graph: entry.graph,
      state,
      step,
      agent,
      node,
      transcript: undefined,
      resumes: !textOnly && step.resume !== undefined,
      hasRequest: teamFlowPromptHasRequest(entry.graph, state, step, node, step.threadId),
      answer: schema === undefined ? "reply" : "submit",
      textOnly,
      handoff:
        from && summary !== undefined
          ? { from: teamFlowNodeOf(entry.graph, from)?.name ?? from.nodeId, summary }
          : undefined,
    });
  return {
    step,
    textOnly,
    prompt: receive(),
    compact: from
      ? {
          prompt: teamFlowCompactPrompt({ graph: entry.graph, state, source: from, next: node }),
          receive,
        }
      : undefined,
    schema,
  };
}

/**
 * Offline: every id the schema lets the step submit is named in its prompt, on one line with the
 * target step's name. The schema alone carries only ids, which a model cannot tell apart.
 */
export function promptProblem(entry: StepCase): string | undefined {
  const { prompt, schema, step, textOnly } = stepView(entry);
  // With no output asked for, a prompt that says to submit one sends the agent after a tool.
  if (schema === undefined && /\bsubmit\b/i.test(prompt))
    return `${step.key}: the prompt asks to submit a result, but the step asks for no output`;
  if (textOnly && !prompt.includes("You have no tools"))
    return `${step.key}: a text-only prompt does not say it has no tools`;
  if (textOnly && prompt.includes("consult.to"))
    return `${step.key}: a text-only prompt offers a call it cannot make`;
  const properties = (schema?.properties ?? {}) as Record<
    string,
    { enum?: unknown[]; properties?: Record<string, { enum?: unknown[] }> }
  >;
  for (const [name, field] of Object.entries(properties.fields?.properties ?? {})) {
    const missing = (field.enum ?? []).find((value) => !prompt.includes(`"${String(value)}"`));
    if (!prompt.includes(`\`${name}\``) || missing !== undefined)
      return `${step.key}: the prompt does not explain the field "${name}"`;
  }
  // A strict schema adds `null` for "none"; only node ids need naming.
  const ids = [
    ...(properties.consult?.properties?.to?.enum ?? []),
    ...(properties.returnTo?.enum ?? []),
  ].filter((id): id is string => typeof id === "string");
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
  if (expected.exactReply !== undefined) {
    return typeof output === "string" && output.trim() === expected.exactReply
      ? { pass: true, reason: "ok" }
      : { pass: false, reason: `expected only "${expected.exactReply}"` };
  }
  if (expected.reply !== undefined) {
    // A plain step's reply is its result; a structured object or a tool claim is not an answer.
    if (typeof output !== "string" || output.trim() === "")
      return { pass: false, reason: "no plain reply" };
    if (/submit_output|\bsubmit (?:my|the|your) result/i.test(output))
      return { pass: false, reason: "replied with a submit claim instead of the answer" };
    if (!output.toLowerCase().includes(expected.reply.toLowerCase()))
      return { pass: false, reason: `the reply lacks "${expected.reply}"` };
    return { pass: true, reason: "ok" };
  }
  const outcome = teamFlowStepOutcome(output, "");
  if (expected.route !== undefined && outcome.route !== expected.route)
    return {
      pass: false,
      reason: `took route ${outcome.route ?? "none"}, wanted ${expected.route}`,
    };
  for (const [name, value] of Object.entries(expected.fields ?? {}))
    if (outcome.fields?.[name] !== value)
      return {
        pass: false,
        reason: `field ${name} is ${outcome.fields?.[name] ?? "missing"}, wanted ${value}`,
      };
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

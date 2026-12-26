/**
 * How a team flow run moves: which steps start, wait, rerun or end the run. Pure, so the server's
 * runtime and a client's simulation follow the same rules. The server keeps the state on the run
 * and applies one input at a time; this module never starts agents itself.
 */
import {
  type OrchestrationV2TeamFlowInput,
  type OrchestrationV2TeamFlowRunState,
  type OrchestrationV2TeamFlowStep,
  TEAM_FLOW_TEXT_MAX_CHARS,
  teamFlowApprovalRequestId,
} from "@t3tools/contracts/orchestrationV2";
import {
  type TeamFlow,
  type TeamFlowEdge,
  type TeamFlowEdgeUse,
  type TeamFlowField,
  type TeamFlowNode,
  type TeamFlowProgress,
  type TeamFlowScript,
  type TeamFlowStepProgress,
  TEAM_FLOW_FIELD_VALUE_MAX_CHARS,
  addTeamFlowUsage,
  isTextOnlyTeamFlowAgent,
  teamFlowScriptApprovalQuestion,
  validateTeamFlow,
} from "@t3tools/contracts/teamFlow";

/** Agent turns and script runs one run may start, counted before each one. */
const TEAM_FLOW_MAX_LAUNCHES = 128;
/** Restarts during active work. A pause or a wait for input alone costs no retries. */
export const TEAM_FLOW_MAX_RESTARTS = 5;
const MAX_STEPS = 512;
const TEXT_MAX = TEAM_FLOW_TEXT_MAX_CHARS;
const REASON_MAX = 8_000;
const SUMMARY_MAX = 500;
const ENDED_RESULT_MAX = SUMMARY_MAX;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Step = Mutable<OrchestrationV2TeamFlowStep>;
type State = Omit<Mutable<OrchestrationV2TeamFlowRunState>, "steps" | "edges" | "agentThreads"> & {
  steps: Step[];
  edges: Array<Mutable<TeamFlowEdgeUse>>;
  agentThreads: Array<OrchestrationV2TeamFlowRunState["agentThreads"][number]>;
};

export interface TeamFlowApprovalOpened {
  readonly key: string;
  readonly nodeName: string;
  readonly question: string;
  /** Set when the approval is to run this attempt of a script step: exactly what would run. */
  readonly script?: TeamFlowScript;
  /** The digest the run pinned for that script's file. */
  readonly sha256?: string;
}

/** The digest `state` pinned for the script file at `path`, if any. */
export const teamFlowScriptDigest = (
  state: Pick<OrchestrationV2TeamFlowRunState, "scriptDigests">,
  path: string,
) => state.scriptDigests?.find((pin) => pin.path === path)?.sha256;

/** Every distinct script path a graph names, subflows included. */
export const teamFlowScriptPaths = (graph: TeamFlow) => [
  ...new Set(
    [...graph.nodes, ...(graph.subflows ?? []).flatMap((subflow) => subflow.nodes)].flatMap(
      (node) => (node.kind === "script" && node.script !== undefined ? [node.script.path] : []),
    ),
  ),
];

export interface TeamFlowApprovalClosed {
  readonly key: string;
  readonly outcome: "accepted" | "declined" | "cancelled";
}

export type TeamFlowEnding =
  | { readonly status: "completed"; readonly output: string }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "declined"; readonly reason: string };

export interface TeamFlowTransition {
  readonly state: OrchestrationV2TeamFlowRunState;
  /** Approval steps that began to wait: their requests open on the parent thread. */
  readonly opened: ReadonlyArray<TeamFlowApprovalOpened>;
  /** Approval requests that close: decided, or their step was replaced or stopped. */
  readonly closed: ReadonlyArray<TeamFlowApprovalClosed>;
  /** Set when this input ends the run. */
  readonly ended: TeamFlowEnding | undefined;
  /** Set when the run paused itself over its token budget: what to tell the person. */
  readonly budget?: { readonly ceiling: number; readonly notice: string };
}

export type TeamFlowApplyResult =
  | ({ readonly ok: true } & TeamFlowTransition)
  | { readonly ok: false; readonly reason: string };

interface Scope {
  readonly id?: string;
  readonly entry: string;
  readonly nodes: ReadonlyArray<TeamFlowNode>;
  readonly edges: ReadonlyArray<TeamFlowEdge>;
}

const ACTIVE = new Set(["pending", "running", "waiting-approval"]);
const HELD = new Set(["failed", "exhausted"]);
const TERMINAL_RUN = new Set(["completed", "failed", "cancelled"]);

const clip = (text: string, max: number) => {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
};
const cutMarker = (count: number) =>
  `\n\n[… ${count} characters were cut here: a text between steps keeps at most ${TEXT_MAX} …]\n\n`;
/** A step's text within `max`: a longer one keeps its head and tail around a note of the cut. */
const cut = (text: string, max: number = TEXT_MAX) => {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const room = Math.max(0, max - cutMarker(trimmed.length).length);
  const tail = Math.floor(room * 0.4);
  return `${trimmed.slice(0, room - tail)}${cutMarker(trimmed.length - room)}${trimmed.slice(trimmed.length - tail)}`;
};
const headed = (heading: string, text: string) =>
  `${heading}\n\n${cut(text, TEXT_MAX - heading.length - 2)}`;

interface Section {
  readonly title: string;
  readonly text: string;
}
/** Texts under their titles within the limit; when they do not fit, they share the room evenly. */
const sections = (parts: ReadonlyArray<Section>, max: number = TEXT_MAX) => {
  const heading = (part: Section) => `## ${part.title}\n\n`;
  let room =
    max - parts.reduce((sum, part) => sum + heading(part).length, 0) - 2 * (parts.length - 1);
  let left = parts.length;
  const rooms = new Map<Section, number>();
  for (const part of [...parts].sort((a, b) => a.text.length - b.text.length)) {
    const given = Math.min(part.text.length, Math.floor(room / left));
    rooms.set(part, given);
    room -= given;
    left -= 1;
  }
  return parts.map((part) => `${heading(part)}${cut(part.text, rooms.get(part))}`).join("\n\n");
};
// Stands in for the graph of a run that ended before it read its version.
const NO_GRAPH: TeamFlow = { name: "-", agents: [], entry: "start", nodes: [], edges: [] };
const sameLabel = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
const scopeKey = (scope: ReadonlyArray<string>) => scope.join("/");
const sameScope = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((part, index) => part === b[index]);
const insideScope = (scope: ReadonlyArray<string>, outer: ReadonlyArray<string>) =>
  scope.length > outer.length && outer.every((part, index) => scope[index] === part);
const teamFlowStepKey = (scope: ReadonlyArray<string>, nodeId: string, attempt: number) =>
  `${scope.length === 0 ? "" : `${scopeKey(scope)}/`}${nodeId}#${attempt}`;
const subflowPathOf = (scope: ReadonlyArray<string>) => scope.map((part) => part.split("#")[0]!);

/** The nodes and edges a step's scope runs: the top graph, or the subflow it is inside. */
export function teamFlowScope(graph: TeamFlow, scope: ReadonlyArray<string>): Scope | undefined {
  let current: Scope = graph;
  for (const part of scope) {
    const nodeId = part.split("#")[0];
    const node = current.nodes.find(
      (candidate) => candidate.id === nodeId && candidate.kind === "subflow",
    );
    const subflow = graph.subflows?.find((candidate) => candidate.id === node?.subflowId);
    if (subflow === undefined) return undefined;
    current = subflow;
  }
  return current;
}

/** The step that runs the subflow a scope is the inside of, or undefined at the top. */
function teamFlowSubflowStep(
  state: Pick<OrchestrationV2TeamFlowRunState, "steps">,
  scope: ReadonlyArray<string>,
): OrchestrationV2TeamFlowStep | undefined {
  const [nodeId, attempt] = scope.at(-1)?.split("#") ?? [];
  if (nodeId === undefined) return undefined;
  const key = teamFlowStepKey(scope.slice(0, -1), nodeId, Number(attempt));
  return state.steps.find((step) => step.key === key);
}

export const teamFlowNodeOf = (graph: TeamFlow, step: Pick<Step, "scope" | "nodeId">) =>
  teamFlowScope(graph, step.scope)?.nodes.find((node) => node.id === step.nodeId);

/**
 * How a step's work runs: `thread`, a full agent's turn in a thread; `text`, a text-only agent's
 * tool-free answer; `script`, an approved project executable. Undefined for steps the run settles
 * itself: start, approval, subflow and an output without an agent.
 */
export type TeamFlowStepExecution = "thread" | "text" | "script";

export function teamFlowStepExecution(
  graph: TeamFlow,
  step: Pick<Step, "scope" | "nodeId">,
): TeamFlowStepExecution | undefined {
  const node = teamFlowNodeOf(graph, step);
  if (node === undefined) return undefined;
  if (node.kind === "script") return "script";
  if (node.agentId === undefined) return undefined;
  const agent = graph.agents.find((candidate) => candidate.id === node.agentId);
  if (agent === undefined) return undefined;
  return isTextOnlyTeamFlowAgent(agent) ? "text" : "thread";
}

const routeLabels = (scope: Scope, nodeId: string) =>
  scope.edges.flatMap((edge) =>
    edge.kind === "next" && edge.from === nodeId && edge.when !== undefined ? [edge.when] : [],
  );
const returnEdges = (scope: Scope, nodeId: string) =>
  scope.edges.filter((edge) => edge.kind === "return" && edge.from === nodeId);
/** A step's current attempt, calls apart. */
const currentStep = (
  state: Pick<OrchestrationV2TeamFlowRunState, "steps">,
  scope: ReadonlyArray<string>,
  nodeId: string | undefined,
) =>
  state.steps.findLast(
    (step) =>
      step.current &&
      step.callerKey === undefined &&
      step.nodeId === nodeId &&
      sameScope(step.scope, scope),
  );

/** Whether the `match` of an edge that leaves `source` holds; an edge without one always does. */
function matchHolds(
  state: Pick<OrchestrationV2TeamFlowRunState, "steps" | "request">,
  edge: TeamFlowEdge,
  source: Pick<Step, "scope" | "fields">,
): boolean {
  const match = edge.match;
  if (match === undefined) return true;
  if ("field" in match) {
    const named =
      match.step === undefined || match.step === edge.from
        ? source
        : currentStep(state, source.scope, match.step);
    return sameLabel(named?.fields?.[match.field], match.equals);
  }
  const request = (state.request ?? "").trim().toLowerCase();
  const text = match.text.trim().toLowerCase();
  switch (match.request) {
    case "command":
      return request.split(/\s+/)[0] === text;
    case "starts-with":
      return request.startsWith(text);
    case "contains":
      return request.includes(text);
  }
}

/** Whether a completed `source` hands its work on through the `next` edge. */
const edgeTaken = (
  state: OrchestrationV2TeamFlowRunState | State,
  scope: Scope,
  edge: TeamFlowEdge,
  source: OrchestrationV2TeamFlowStep,
) =>
  scope.nodes.find((node) => node.id === edge.from)?.kind === "router"
    ? sameLabel(edge.when, source.branch)
    : matchHolds(state, edge, source);

/** What a step submitted for its declared fields, or why it cannot count as finished. */
function readFields(
  declared: ReadonlyArray<TeamFlowField>,
  given: Readonly<Record<string, string>> | undefined,
): { readonly fields: Record<string, string> } | { readonly problem: string } {
  const fields: Record<string, string> = {};
  for (const { name, values } of declared) {
    const value = given?.[name]?.trim() ?? "";
    if (value === "") return { problem: `The step gave no value for its field "${name}".` };
    const listed = values?.find((candidate) => sameLabel(candidate, value));
    if (values !== undefined && listed === undefined)
      return {
        problem: `The step gave "${clip(value, 40)}" for its field "${name}", which allows only ${values.join(", ")}.`,
      };
    fields[name] = listed ?? clip(value, TEAM_FLOW_FIELD_VALUE_MAX_CHARS);
  }
  return { fields };
}

/** A step's fields as the next steps read them, under its result. */
export const teamFlowFieldsText = (fields: Readonly<Record<string, string>>) =>
  Object.entries(fields)
    .map(([name, value]) => `- ${name}: ${value}`)
    .join("\n");

const callEdges = (scope: Scope, nodeId: string) =>
  scope.edges.filter(
    (edge) => (edge.kind === "consult" || edge.kind === "delegate") && edge.from === nodeId,
  );

/**
 * The JSON Schema a step's agent submits its result in. It lists only the branches, returns and
 * calls the graph gives the step, so the runtime takes nothing the graph does not allow.
 */
export function teamFlowStepOutputSchema(
  graph: TeamFlow,
  step: Pick<Step, "scope" | "nodeId" | "callerKey" | "callsRefused">,
): Record<string, unknown> {
  const scope = teamFlowScope(graph, step.scope);
  const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
  const properties: Record<string, unknown> = {
    result: {
      type: "string",
      description: "Your full answer for this step. The steps after it read only this.",
    },
  };
  const required = ["result"];
  const fields = node?.fields ?? [];
  if (fields.length > 0 && step.callerKey === undefined) {
    properties.fields = {
      type: "object",
      properties: Object.fromEntries(
        fields.map(({ name, values, description }) => [
          name,
          {
            type: "string",
            ...(values === undefined ? {} : { enum: values }),
            description: [
              description,
              values === undefined
                ? `At most ${TEAM_FLOW_FIELD_VALUE_MAX_CHARS} characters.`
                : undefined,
            ]
              .filter(Boolean)
              .join(" "),
          },
        ]),
      ),
      required: fields.map(({ name }) => name),
      additionalProperties: false,
      description: "A value for each field, beside `result`. The run acts on them.",
    };
    required.push("fields");
  }
  if (scope !== undefined && node !== undefined && step.callerKey === undefined) {
    if (node.kind === "router") {
      properties.route = {
        type: "string",
        enum: routeLabels(scope, node.id),
        description: "The branch the work takes next.",
      };
      required.push("route");
    }
    // With a condition the runtime sends the work back itself, so the agent is not asked.
    const returns = returnEdges(scope, node.id).filter((edge) => edge.match === undefined);
    if (returns.length > 0) {
      properties.returnTo = {
        type: "string",
        enum: returns.map((edge) => edge.to),
        description:
          "Only when the work must be redone: the earlier step that redoes it. `result` says what to fix.",
      };
    }
    const calls = callEdges(scope, node.id);
    if (calls.length > 0 && step.callsRefused !== true) {
      properties.consult = {
        type: "object",
        properties: {
          to: { type: "string", enum: calls.map((edge) => edge.to) },
          question: { type: "string" },
        },
        required: ["to", "question"],
        additionalProperties: false,
        description:
          "Only to ask another agent before you finish: its answer comes back to you in this thread.",
      };
    }
  }
  return { type: "object", properties, required, additionalProperties: false };
}

/**
 * Whether a step's turn has a choice to submit: a branch, a send-back or a call. Otherwise it is
 * asked for no output at all, and its plain reply is its result.
 */
export function teamFlowStepDecides(
  graph: TeamFlow,
  step: Pick<Step, "scope" | "nodeId" | "callerKey" | "callsRefused">,
): boolean {
  const schema = teamFlowStepOutputSchema(graph, step);
  return Object.keys(schema.properties as Record<string, unknown>).length > 1;
}

/**
 * A text-only step's reply schema in the strict form native structured output takes: every field
 * required, an optional one nullable, and no calls, which a text-only agent cannot make.
 * Undefined for a step with nothing to decide, which answers in plain text.
 */
export function teamFlowTextStepOutputSchema(
  graph: TeamFlow,
  step: Pick<Step, "scope" | "nodeId" | "callerKey" | "callsRefused">,
): Record<string, unknown> | undefined {
  if (!teamFlowStepDecides(graph, step)) return undefined;
  const schema = teamFlowStepOutputSchema(graph, step);
  const { consult: _consult, ...properties } = schema.properties as Record<
    string,
    Record<string, unknown>
  >;
  const required = schema.required as string[];
  const strict = Object.fromEntries(
    Object.entries(properties).map(([name, property]) =>
      required.includes(name)
        ? [name, property]
        : [
            name,
            {
              ...property,
              type: ["string", "null"],
              ...(Array.isArray(property.enum) ? { enum: [...property.enum, null] } : {}),
              description: `${String(property.description ?? "")} Otherwise null.`.trim(),
            },
          ],
    ),
  );
  if (Object.keys(strict).length < 2) return undefined;
  return {
    type: "object",
    properties: strict,
    required: Object.keys(strict),
    additionalProperties: false,
  };
}

/** What a finished turn submitted, read against the step's schema. A missing result is the reply. */
export function teamFlowStepOutcome(
  output: unknown,
  reply: string,
): Extract<
  Extract<OrchestrationV2TeamFlowInput, { readonly type: "finished" }>["outcome"],
  { readonly ok: true }
> {
  const value =
    typeof output === "object" && output !== null && !Array.isArray(output)
      ? (output as Record<string, unknown>)
      : {};
  const text = (field: unknown) => (typeof field === "string" ? field : undefined);
  const consult =
    typeof value.consult === "object" && value.consult !== null
      ? (value.consult as Record<string, unknown>)
      : undefined;
  const to = text(consult?.to);
  const question = text(consult?.question);
  const route = text(value.route);
  const returnTo = text(value.returnTo);
  const fields =
    typeof value.fields === "object" && value.fields !== null
      ? Object.fromEntries(
          Object.entries(value.fields).flatMap(([name, given]) =>
            typeof given === "string" || typeof given === "number" || typeof given === "boolean"
              ? [[name, String(given)]]
              : [],
          ),
        )
      : undefined;
  return {
    ok: true,
    result: text(value.result)?.trim() || reply.trim(),
    ...(route === undefined ? {} : { route }),
    ...(returnTo === undefined ? {} : { returnTo }),
    ...(fields === undefined ? {} : { fields }),
    ...(to === undefined || question === undefined ? {} : { call: { to, question } }),
  };
}

/** One earlier result a step reads. */
export interface TeamFlowStepInput {
  readonly name: string;
  readonly result: string;
  readonly fields?: Readonly<Record<string, string>>;
  /** What the run adds to the result, such as a send-back a person overrode. */
  readonly note?: string;
}

/** What the next steps read beside the result of a step whose send-back a person overrode. */
export const TEAM_FLOW_OVERRIDDEN =
  "This step asked for another round; the limit was used up and a person chose to go on.";

/** The walk behind `teamFlowStepInputs` and `teamFlowStepInputKeys`. */
function stepInputSources(
  state: OrchestrationV2TeamFlowRunState,
  step: Pick<Step, "scope" | "nodeId" | "callerKey">,
):
  | {
      readonly ok: true;
      readonly inputs: ReadonlyArray<{
        readonly input: TeamFlowStepInput;
        /** The attempt the result came from, when that alone decides what the step is given. */
        readonly key: string | undefined;
      }>;
    }
  | { readonly ok: false; readonly reason: string } {
  const graph = state.graph;
  const scope = graph === undefined ? undefined : teamFlowScope(graph, step.scope);
  const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
  if (scope === undefined || node === undefined) {
    return { ok: false, reason: `Step "${step.nodeId}" is not in the pinned graph.` };
  }
  if (step.callerKey !== undefined) return { ok: true, inputs: [] };
  const current = (nodeId: string) => currentStep(state, step.scope, nodeId);
  const nameOf = (nodeId: string) =>
    scope.nodes.find((candidate) => candidate.id === nodeId)?.name ?? nodeId;
  const read = (source: OrchestrationV2TeamFlowStep) => {
    const input: TeamFlowStepInput = {
      name: nameOf(source.nodeId),
      result: source.result ?? "",
      ...(source.fields === undefined ? {} : { fields: source.fields }),
      ...(source.returnOverridden === true ? { note: TEAM_FLOW_OVERRIDDEN } : {}),
    };
    return { input, key: source.key };
  };
  // A script reads exactly the results it names, none when it names none.
  if (node.context === "selected" || node.kind === "script") {
    const inputs: Array<ReturnType<typeof read>> = [];
    for (const input of node.inputs ?? []) {
      const source = current(input);
      if (source?.status !== "completed") {
        return {
          ok: false,
          reason: `Step "${node.name}" reads "${nameOf(input)}", which did not finish in this run${source?.status === "skipped" ? " because its branch was not taken" : ""}. Change the step's inputs or the route, then send the message again.`,
        };
      }
      inputs.push(read(source));
    }
    return { ok: true, inputs };
  }
  const inputs = scope.edges.flatMap((edge) => {
    if (edge.kind !== "next" || edge.to !== node.id) return [];
    // The handoff replaces this result. Other incoming branches still supply their own results.
    if (node.context === "compact" && edge.from === node.sourceStepId) return [];
    const source = current(edge.from);
    if (source?.status !== "completed") return [];
    const from = scope.nodes.find((candidate) => candidate.id === edge.from);
    if (from?.kind === "start") {
      // The first steps of a called subflow work on the question, not on the user's message.
      const call = teamFlowSubflowStep(state, step.scope);
      const caller = state.steps.find((other) => other.key === call?.callerKey);
      if (caller === undefined) return [];
      const asks = (graph && teamFlowNodeOf(graph, caller)?.name) ?? caller.nodeId;
      const what = call?.callKind === "delegate" ? "hands over this part of its work" : "asks this";
      return [{ input: { name: `${asks} ${what}`, result: source.result ?? "" }, key: undefined }];
    }
    if (!edgeTaken(state, scope, edge, source)) return [];
    if (from?.kind === "router" && from.agentId === undefined && !source.result) return [];
    // Such a connection can be taken or dropped without its source being redone.
    const { match } = edge;
    const elsewhere =
      match !== undefined &&
      "field" in match &&
      match.step !== undefined &&
      match.step !== edge.from;
    return [elsewhere ? { ...read(source), key: undefined } : read(source)];
  });
  return { ok: true, inputs };
}

/** The earlier results a step reads, or why it cannot run. */
export function teamFlowStepInputs(
  state: OrchestrationV2TeamFlowRunState,
  step: Pick<Step, "scope" | "nodeId" | "callerKey" | "input">,
):
  | {
      readonly ok: true;
      readonly inputs: ReadonlyArray<TeamFlowStepInput>;
    }
  | { readonly ok: false; readonly reason: string } {
  const found = stepInputSources(state, step);
  return found.ok ? { ok: true, inputs: found.inputs.map(({ input }) => input) } : found;
}

/**
 * For each of `teamFlowStepInputs`' inputs, in order, the key of the step attempt it came from.
 * Undefined when the key alone cannot tell that the input is the same as before.
 */
export function teamFlowStepInputKeys(
  state: OrchestrationV2TeamFlowRunState,
  step: Pick<Step, "scope" | "nodeId" | "callerKey" | "input">,
): ReadonlyArray<string | undefined> {
  const found = stepInputSources(state, step);
  return found.ok ? found.inputs.map(({ key }) => key) : [];
}

/**
 * The earlier step a `compact` or `from-step` step goes on from: the current, completed attempt of
 * its `sourceStepId` in the same scope, never a replaced attempt or one of another subflow run.
 * For `from-step` it is the same agent's step and has the thread to go on in. Undefined `source`
 * when the step names none.
 */
export function teamFlowSourceStep(
  state: OrchestrationV2TeamFlowRunState,
  step: Pick<Step, "scope" | "nodeId" | "callerKey">,
):
  | { readonly ok: true; readonly source: OrchestrationV2TeamFlowStep | undefined }
  | { readonly ok: false; readonly reason: string } {
  const graph = state.graph;
  const scope = graph === undefined ? undefined : teamFlowScope(graph, step.scope);
  const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
  if (graph === undefined || scope === undefined || node === undefined)
    return { ok: false, reason: `Step "${step.nodeId}" is not in the pinned graph.` };
  if (step.callerKey !== undefined || (node.context !== "compact" && node.context !== "from-step"))
    return { ok: true, source: undefined };
  const sourceId = node.sourceStepId;
  const sourceNode = scope.nodes.find((candidate) => candidate.id === sourceId);
  const source = currentStep(state, step.scope, sourceId);
  const name = sourceNode?.name ?? sourceId ?? "(none)";
  if (sourceNode === undefined || source?.status !== "completed")
    return {
      ok: false,
      reason: `Step "${node.name}" goes on from "${name}", which did not finish in this run${source?.status === "skipped" ? " because its branch was not taken" : ""}. Change the step's source or the route, then send the message again.`,
    };
  if (node.context === "from-step") {
    const execution = teamFlowStepExecution(graph, source);
    if (
      sourceNode.agentId !== node.agentId ||
      execution !== "thread" ||
      source.threadId === undefined
    )
      return {
        ok: false,
        reason: `Step "${node.name}" goes on in the session of "${name}", which has no session of the same full agent in this run.`,
      };
  }
  return { ok: true, source };
}

/**
 * The current, completed attempt of the step whose worktree this one works in, or undefined when
 * it names none or is a call.
 */
export function teamFlowWorkspaceStep(
  state: OrchestrationV2TeamFlowRunState,
  step: Pick<Step, "scope" | "nodeId" | "callerKey">,
):
  | { readonly ok: true; readonly source: OrchestrationV2TeamFlowStep | undefined }
  | { readonly ok: false; readonly reason: string } {
  const scope = state.graph === undefined ? undefined : teamFlowScope(state.graph, step.scope);
  const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
  const id = node?.workspaceFrom;
  if (node === undefined || id === undefined || step.callerKey !== undefined)
    return { ok: true, source: undefined };
  const source = currentStep(state, step.scope, id);
  if (source?.status === "completed" && source.threadId !== undefined) return { ok: true, source };
  const name = scope?.nodes.find((candidate) => candidate.id === id)?.name ?? id;
  return {
    ok: false,
    reason: `Step "${node.name}" works in the worktree of "${name}", which did not finish in this run.`,
  };
}

/** Steps whose agent turn the runtime should start now. */
export function teamFlowStepsToLaunch(
  state: OrchestrationV2TeamFlowRunState,
): ReadonlyArray<OrchestrationV2TeamFlowStep> {
  if (state.status !== "running" || state.graph === undefined) return [];
  return state.steps.filter((step) => step.current && step.status === "pending");
}

/** Running steps whose thread turns the runtime waits for. */
export function teamFlowStepsRunning(
  state: OrchestrationV2TeamFlowRunState,
): ReadonlyArray<OrchestrationV2TeamFlowStep> {
  return state.steps.filter(
    (step) =>
      step.current &&
      step.status === "running" &&
      step.turnId !== undefined &&
      step.threadId !== undefined &&
      step.waitingOn === undefined,
  );
}

/**
 * Scripts, text-only answers and handoff summaries run without a thread. Their launch id
 * tells recovery which work was interrupted.
 */
export function teamFlowStepsExecuting(
  state: OrchestrationV2TeamFlowRunState,
): ReadonlyArray<OrchestrationV2TeamFlowStep> {
  const graph = state.graph;
  if (graph === undefined) return [];
  return state.steps.filter(
    (step) =>
      step.current &&
      step.status === "running" &&
      step.turnId !== undefined &&
      step.threadId === undefined &&
      step.waitingOn === undefined,
  );
}

export function teamFlowHasWorkToRecover(state: OrchestrationV2TeamFlowRunState) {
  // A pause blocks new work but lets what runs finish, so a paused run can lose work too.
  if (
    (state.status === "running" || state.status === "paused") &&
    teamFlowStepsExecuting(state).length > 0
  )
    return true;
  return (
    state.status === "running" &&
    (teamFlowStepsToLaunch(state).length > 0 || teamFlowStepsRunning(state).length > 0)
  );
}

/** Whether an earlier attempt's approval covers this script attempt, so it asks no one. */
const approvedEarlier = (
  state: Pick<OrchestrationV2TeamFlowRunState, "steps">,
  step: Pick<Step, "scope" | "nodeId" | "attempt">,
) =>
  state.steps.some(
    (other) =>
      other.approved === true &&
      other.nodeId === step.nodeId &&
      other.attempt < step.attempt &&
      sameScope(other.scope, step.scope),
  );

/** What clients see: statuses, attempts, threads and short summaries, never prompts. */
export function teamFlowProgress(
  state: OrchestrationV2TeamFlowRunState,
  runId: string,
): TeamFlowProgress {
  const steps = state.steps.slice(-MAX_STEPS).map((step): TeamFlowStepProgress => {
    const subflowPath = subflowPathOf(step.scope);
    const summary = step.result === undefined ? undefined : clip(step.result.trim(), SUMMARY_MAX);
    return {
      key: step.key,
      nodeId: step.nodeId,
      ...(subflowPath.length === 0 ? {} : { subflowPath }),
      attempt: step.attempt,
      status: step.status,
      ...(step.waitingOn === undefined ? {} : { waitingOn: step.waitingOn }),
      ...(step.branch === undefined ? {} : { branch: step.branch }),
      ...(step.threadId === undefined ? {} : { threadId: step.threadId }),
      ...((step.kind === "approval" || step.kind === "script") && !approvedEarlier(state, step)
        ? { runtimeRequestId: teamFlowApprovalRequestId(runId, step.key) }
        : {}),
      ...(step.startedAt === undefined ? {} : { startedAt: step.startedAt }),
      ...(step.completedAt === undefined ? {} : { completedAt: step.completedAt }),
      ...(step.tokens === undefined ? {} : { tokens: step.tokens }),
      ...(step.usage === undefined ? {} : { usage: step.usage }),
      ...(summary === undefined || summary === "" ? {} : { summary }),
      ...(step.error === undefined ? {} : { error: step.error }),
    };
  });
  return {
    flowId: state.flowId,
    version: state.version,
    status:
      state.status === "running" &&
      state.steps.some((step) => step.current && step.status === "waiting-approval")
        ? "waiting-approval"
        : state.status,
    steps,
    edges: state.edges.slice(0, 128),
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
  };
}

/** A run that was accepted as a flow but has not read its pinned version yet. */
export function teamFlowAccepted(input: {
  readonly flowId: string;
  readonly version: number;
  readonly now: string;
}): OrchestrationV2TeamFlowRunState {
  return {
    flowId: input.flowId,
    version: input.version,
    status: "running",
    steps: [],
    edges: [],
    agentThreads: [],
    launches: 0,
    restarts: 0,
    startedAt: input.now,
    updatedAt: input.now,
  };
}

export const teamFlowNeedsBegin = (state: OrchestrationV2TeamFlowRunState) =>
  state.status === "running" && state.graph === undefined && state.steps.length === 0;

const copyState = (state: OrchestrationV2TeamFlowRunState): State => ({
  ...state,
  steps: state.steps.map((step) => ({ ...step, scope: [...step.scope] })),
  edges: state.edges.map((edge) => ({ ...edge })),
  agentThreads: [...state.agentThreads],
});

/** What the run's attempts used, as far as their providers said. Input includes cache reads. */
const tokensSpent = (state: Pick<OrchestrationV2TeamFlowRunState, "steps">) =>
  state.steps.reduce(
    (sum, { tokens, usage }) =>
      sum + Math.max(tokens ?? 0, (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)),
    0,
  );
const inWords = (count: number) => count.toLocaleString("en-US");

class Run {
  readonly opened: TeamFlowApprovalOpened[] = [];
  readonly closed: TeamFlowApprovalClosed[] = [];
  ended: TeamFlowEnding | undefined;
  budget: TeamFlowTransition["budget"];

  readonly state: State;
  readonly graph: TeamFlow;
  readonly now: string;

  constructor(state: State, graph: TeamFlow, now: string) {
    this.state = state;
    this.graph = graph;
    this.now = now;
  }

  current(scope: ReadonlyArray<string>, nodeId: string): Step | undefined {
    return currentStep(this.state, scope, nodeId);
  }

  step(key: string): Step | undefined {
    return this.state.steps.find((step) => step.key === key);
  }

  nextAttempt(scope: ReadonlyArray<string>, nodeId: string): number {
    let attempt = 0;
    for (const step of this.state.steps)
      if (step.nodeId === nodeId && sameScope(step.scope, scope))
        attempt = Math.max(attempt, step.attempt);
    return attempt + 1;
  }

  edgeUse(scope: ReadonlyArray<string>, edge: TeamFlowEdge) {
    const path = subflowPathOf(scope);
    let use = this.state.edges.find(
      (candidate) =>
        candidate.from === edge.from &&
        candidate.to === edge.to &&
        candidate.kind === edge.kind &&
        sameScope(candidate.subflowPath ?? [], path),
    );
    if (use === undefined) {
      use = {
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        ...(path.length === 0 ? {} : { subflowPath: path }),
        used: 0,
      };
      this.state.edges.push(use);
    }
    return use;
  }

  fail(reason: string) {
    this.ended ??= { status: "failed", reason: clip(reason, REASON_MAX) };
  }

  push(step: Step) {
    if (this.state.steps.length >= MAX_STEPS) {
      this.fail(`The run reached ${MAX_STEPS} step attempts, the most one run keeps.`);
      return false;
    }
    this.state.steps.push(step);
    return true;
  }

  /** Counts an agent turn before it starts; past the bound the run fails instead. */
  countLaunch() {
    if (this.state.launches >= TEAM_FLOW_MAX_LAUNCHES) {
      this.fail(
        `The run would start more than ${TEAM_FLOW_MAX_LAUNCHES} agent turns, the most one run may.`,
      );
      return false;
    }
    this.state.launches += 1;
    return true;
  }

  joined(
    inputs: ReadonlyArray<{ readonly name: string; readonly result: string }>,
    max: number = TEXT_MAX,
  ) {
    if (inputs.length === 1) return cut(inputs[0]!.result, max);
    return sections(
      inputs.map((input) => ({ title: input.name, text: input.result })),
      max,
    );
  }

  /** The joined results with their fields and notes, for a step that hands them on. */
  handedOn(inputs: ReadonlyArray<TeamFlowStepInput>, max: number = TEXT_MAX) {
    return this.joined(
      inputs.map(({ name, result, fields, note }) => ({
        name,
        result: [result, fields === undefined ? undefined : teamFlowFieldsText(fields), note]
          .filter((part) => part !== undefined)
          .join("\n\n"),
      })),
      max,
    );
  }

  /** Starts `node` in `scope` as a new current attempt. */
  create(
    scope: ReadonlyArray<string>,
    node: TeamFlowNode,
    fields: { readonly feedback?: string; readonly input?: string } = {},
  ): Step | undefined {
    const attempt = this.nextAttempt(scope, node.id);
    const base: Step = {
      key: teamFlowStepKey(scope, node.id, attempt),
      nodeId: node.id,
      kind: node.kind,
      scope: [...scope],
      attempt,
      status: "pending",
      current: true,
      ...(fields.feedback === undefined ? {} : { feedback: cut(fields.feedback) }),
      ...(fields.input === undefined ? {} : { input: cut(fields.input) }),
    };
    const inputs = teamFlowStepInputs(this.state, base);
    if (!inputs.ok && node.kind !== "start") {
      this.fail(inputs.reason);
      return undefined;
    }
    const joined = inputs.ok ? this.joined(inputs.inputs) : "";
    for (const source of [
      teamFlowSourceStep(this.state, base),
      teamFlowWorkspaceStep(this.state, base),
    ])
      if (!source.ok) {
        this.fail(source.reason);
        return undefined;
      }
    switch (node.kind) {
      case "start": {
        const scopeInput =
          scope.length === 0
            ? (this.state.request ?? "")
            : (teamFlowSubflowStep(this.state, scope)?.input ?? "");
        Object.assign(base, {
          status: "completed",
          result: cut(scopeInput),
          startedAt: this.now,
          completedAt: this.now,
        });
        return this.push(base) ? base : undefined;
      }
      case "router":
        if (node.agentId === undefined) {
          const branches = (teamFlowScope(this.graph, scope)?.edges ?? []).filter(
            (edge) => edge.kind === "next" && edge.from === node.id,
          );
          const taken =
            branches.find(
              (edge) => edge.match !== undefined && matchHolds(this.state, edge, base),
            ) ?? branches.find((edge) => edge.match === undefined);
          if (taken?.when === undefined) {
            this.fail(`No branch of "${node.name}" can be taken.`);
            return undefined;
          }
          Object.assign(base, {
            status: "completed",
            branch: taken.when,
            result: inputs.ok ? this.handedOn(inputs.inputs) : "",
            startedAt: this.now,
            completedAt: this.now,
          });
          return this.push(base) ? base : undefined;
        }
      // falls through
      case "agent":
        if (!this.countLaunch()) return undefined;
        return this.push(base) ? base : undefined;
      case "output":
        if (node.agentId !== undefined) {
          if (!this.countLaunch()) return undefined;
          return this.push(base) ? base : undefined;
        }
        Object.assign(base, {
          status: "completed",
          result: joined,
          startedAt: this.now,
          completedAt: this.now,
        });
        return this.push(base) ? base : undefined;
      case "approval":
        Object.assign(base, { status: "waiting-approval", startedAt: this.now });
        if (!this.push(base)) return undefined;
        this.opened.push({
          key: base.key,
          nodeName: node.name,
          question: node.task?.trim() || `Approve "${node.name}" to go on.`,
        });
        return base;
      case "script": {
        // A person approves every attempt, or the first one for all of this step in this run.
        const script = node.script;
        if (script === undefined) {
          this.fail(`Script step "${node.name}" names no file to run.`);
          return undefined;
        }
        // A run that pinned its scripts asks only about the file it pinned; a simulation pins none.
        const sha256 = teamFlowScriptDigest(this.state, script.path);
        if (this.state.scriptDigests !== undefined && sha256 === undefined) {
          this.fail(
            `Script step "${node.name}" could not verify "${script.path}" when this run began. Check that the file is readable, inside the project and at most 16 MiB, then send the message again.`,
          );
          return undefined;
        }
        if (!this.countLaunch()) return undefined;
        if (script.approval === "run" && approvedEarlier(this.state, base))
          return this.push(base) ? base : undefined;
        Object.assign(base, { status: "waiting-approval", startedAt: this.now });
        if (!this.push(base)) return undefined;
        const names = teamFlowScope(this.graph, scope)?.nodes ?? [];
        this.opened.push({
          key: base.key,
          nodeName: node.name,
          question: teamFlowScriptApprovalQuestion(
            script,
            sha256,
            node.inputs?.map((id) => names.find((other) => other.id === id)?.name ?? id),
          ),
          script: {
            path: script.path,
            ...(script.args === undefined ? {} : { args: [...script.args] }),
            ...(script.approval === undefined ? {} : { approval: script.approval }),
          },
          ...(sha256 === undefined ? {} : { sha256 }),
        });
        return base;
      }
      case "subflow": {
        Object.assign(base, {
          status: "running",
          startedAt: this.now,
          input: inputs.ok ? this.handedOn(inputs.inputs) : "",
        });
        if (!this.push(base)) return undefined;
        this.enter(base, node);
        return base;
      }
    }
  }

  /** Starts the inside of a subflow step that runs. */
  enter(step: Step, node: TeamFlowNode) {
    const inner = [...step.scope, `${step.nodeId}#${step.attempt}`];
    const scope = teamFlowScope(this.graph, inner);
    const entry = scope?.nodes.find((candidate) => candidate.id === scope.entry);
    if (entry === undefined) return this.fail(`Subflow step "${node.name}" has no start step.`);
    this.create(inner, entry);
  }

  /** Starts the side step `caller` waits for: an agent's turn, or a subflow whose steps count. */
  call(
    caller: Step,
    target: TeamFlowNode,
    asked: { readonly callKind?: Step["callKind"]; readonly input?: string | undefined },
  ) {
    const subflow = target.kind === "subflow";
    if (!subflow && !this.countLaunch()) return;
    const attempt = this.nextAttempt(caller.scope, target.id);
    const side: Step = {
      key: teamFlowStepKey(caller.scope, target.id, attempt),
      nodeId: target.id,
      kind: target.kind,
      scope: [...caller.scope],
      attempt,
      status: subflow ? "running" : "pending",
      current: true,
      callerKey: caller.key,
      ...(asked.callKind === undefined ? {} : { callKind: asked.callKind }),
      ...(asked.input === undefined ? {} : { input: asked.input }),
      ...(subflow ? { startedAt: this.now } : {}),
    };
    if (!this.push(side)) return;
    caller.waitingOn = side.key;
    if (subflow) this.enter(side, target);
  }

  /** Completes a step that only hands its result on; a call's result goes back to its caller. */
  complete(step: Step, name: string, result: string) {
    Object.assign(step, { status: "completed", result, completedAt: this.now });
    const caller = step.callerKey === undefined ? undefined : this.step(step.callerKey);
    if (caller?.current !== true || caller.waitingOn !== step.key) return;
    delete caller.waitingOn;
    caller.status = "pending";
    caller.resume = headed(`${name} answered:`, result);
  }

  /** Nodes of `scope` whose predecessors have all settled, with at least one taken edge. */
  ready(scope: ReadonlyArray<string>): Array<{ node: TeamFlowNode; skip: boolean }> {
    const graphScope = teamFlowScope(this.graph, scope);
    if (graphScope === undefined) return [];
    const ready: Array<{ node: TeamFlowNode; skip: boolean }> = [];
    for (const node of graphScope.nodes) {
      if (node.kind === "start" || this.current(scope, node.id) !== undefined) continue;
      const inbound = graphScope.edges.filter(
        (edge) => edge.kind === "next" && edge.to === node.id,
      );
      if (inbound.length === 0) continue;
      let taken = 0;
      let waiting = false;
      for (const edge of inbound) {
        const source = this.current(scope, edge.from);
        if (
          source === undefined ||
          source.returningTo !== undefined ||
          (source.status !== "completed" && source.status !== "skipped")
        ) {
          waiting = true;
          break;
        }
        if (source.status === "completed" && edgeTaken(this.state, graphScope, edge, source))
          taken += 1;
      }
      if (!waiting) ready.push({ node, skip: taken === 0 });
    }
    return ready;
  }

  scopes(): ReadonlyArray<ReadonlyArray<string>> {
    const seen = new Map<string, ReadonlyArray<string>>([["", []]]);
    for (const step of this.state.steps) {
      if (!step.current || step.kind !== "subflow" || step.status !== "running") continue;
      const inner = [...step.scope, `${step.nodeId}#${step.attempt}`];
      seen.set(scopeKey(inner), inner);
    }
    return [...seen.values()];
  }

  settled(scope: ReadonlyArray<string>) {
    const busy = this.state.steps.some(
      (step) =>
        step.current &&
        (ACTIVE.has(step.status) || HELD.has(step.status) || step.returningTo !== undefined) &&
        (sameScope(step.scope, scope) || insideScope(step.scope, scope)),
    );
    return !busy && this.ready(scope).length === 0;
  }

  outputs(scope: ReadonlyArray<string>) {
    return this.state.steps.filter(
      (step) =>
        step.current &&
        step.callerKey === undefined &&
        step.kind === "output" &&
        step.status === "completed" &&
        sameScope(step.scope, scope),
    );
  }

  /** Starts what can start, finishes subflows, and ends the run once nothing is left. */
  schedule() {
    for (let round = 0; round < MAX_STEPS && this.ended === undefined; round += 1) {
      let changed = false;
      if (this.state.status === "running") {
        for (const scope of this.scopes()) {
          for (const { node, skip } of this.ready(scope)) {
            if (this.ended !== undefined) return;
            if (skip) {
              const attempt = this.nextAttempt(scope, node.id);
              this.push({
                key: teamFlowStepKey(scope, node.id, attempt),
                nodeId: node.id,
                kind: node.kind,
                scope: [...scope],
                attempt,
                status: "skipped",
                current: true,
                completedAt: this.now,
              });
            } else {
              this.create(scope, node);
            }
            changed = true;
          }
        }
      }
      for (const step of this.state.steps) {
        if (!step.current || step.kind !== "subflow" || step.status !== "running") continue;
        const inner = [...step.scope, `${step.nodeId}#${step.attempt}`];
        if (!this.settled(inner)) continue;
        const outputs = this.outputs(inner);
        changed = true;
        if (outputs.length === 0) {
          this.hold(step, "failed", "The subflow ended without reaching an output step.");
        } else {
          this.complete(
            step,
            teamFlowNodeOf(this.graph, step)?.name ?? step.nodeId,
            this.joined(
              outputs.map((output) => ({ name: output.nodeId, result: output.result ?? "" })),
            ),
          );
        }
      }
      // Sent-back work starts over last, once the steps beside it can go no further.
      if (!changed && !this.settleReturns()) break;
    }
    if (this.ended !== undefined || !this.settled([])) return;
    const outputs = this.outputs([]);
    if (outputs.length === 0) {
      this.fail("The graph ended without reaching an output step.");
      return;
    }
    const names = new Map(this.graph.nodes.map((node) => [node.id, node.name]));
    this.ended = {
      status: "completed",
      output: this.joined(
        outputs.map((output) => ({
          name: names.get(output.nodeId) ?? output.nodeId,
          result: output.result ?? "",
        })),
        // Each is within the limit already, and the answer leaves the run's state.
        Number.POSITIVE_INFINITY,
      ),
    };
  }

  /**
   * Stops a step's attempt: its turn, script or text answer is interrupted and its request closed.
   * Work without a thread is stopped by its launch id; the runtime acknowledges it either way.
   */
  cancel(step: Step) {
    if (
      step.status === "running" &&
      step.turnId !== undefined &&
      !(this.state.pendingStops ?? []).includes(step.key)
    )
      this.state.pendingStops = [...(this.state.pendingStops ?? []), step.key];
    if (step.status === "waiting-approval")
      this.closed.push({ key: step.key, outcome: "cancelled" });
    if (ACTIVE.has(step.status))
      Object.assign(step, { status: "cancelled", completedAt: this.now });
  }

  /** Replaces a step and all its work: calls it waits for and steps inside it. */
  invalidate(step: Step) {
    step.current = false;
    this.cancel(step);
    const inner =
      step.kind === "subflow" ? [...step.scope, `${step.nodeId}#${step.attempt}`] : undefined;
    for (const other of this.state.steps) {
      if (!other.current) continue;
      if (
        other.callerKey === step.key ||
        (inner !== undefined && (sameScope(other.scope, inner) || insideScope(other.scope, inner)))
      ) {
        this.invalidate(other);
      }
    }
  }

  /** `target` and every step after it in the scope. */
  region(scope: Scope, target: string): ReadonlySet<string> {
    const after = new Set([target]);
    const queue = [target];
    while (queue.length > 0) {
      const id = queue.pop()!;
      for (const edge of scope.edges)
        if (edge.kind === "next" && edge.from === id && !after.has(edge.to)) {
          after.add(edge.to);
          queue.push(edge.to);
        }
    }
    return after;
  }

  /**
   * Starts sent-back work again where nothing after it is still under way, once for every step
   * that sent it back. Returns whether anything started.
   */
  settleReturns(): boolean {
    if (this.state.status !== "running" || this.ended !== undefined) return false;
    let settled = false;
    for (const path of this.scopes()) {
      const scope = teamFlowScope(this.graph, path);
      if (scope === undefined) continue;
      const current = scope.nodes.flatMap((node) => this.current(path, node.id) ?? []);
      const returners = current.filter((step) => step.returningTo !== undefined);
      if (returners.length === 0) continue;
      const regions = new Map(
        returners.map((step) => [step.returningTo!, this.region(scope, step.returningTo!)]),
      );
      const roots = [...regions.keys()].filter(
        (id) => ![...regions].some(([other, region]) => other !== id && region.has(id)),
      );
      const done = new Set<string>();
      for (const root of roots) {
        if (done.has(root)) continue;
        // Targets that share a returner start together: either one alone would replace its result.
        const group = new Set([root]);
        for (const id of group)
          for (const other of roots)
            if (
              returners.some(
                (step) => regions.get(id)!.has(step.nodeId) && regions.get(other)!.has(step.nodeId),
              )
            )
              group.add(other);
        for (const id of group) done.add(id);
        const region = new Set([...group].flatMap((id) => [...regions.get(id)!]));
        if (
          current.some(
            (step) => region.has(step.nodeId) && (ACTIVE.has(step.status) || HELD.has(step.status)),
          )
        )
          continue;
        this.rework(path, scope, [...group], region, returners);
        settled = true;
        if (this.ended !== undefined) return true;
      }
    }
    return settled;
  }

  /** Reruns `targets` and everything after them with what the steps that sent work back said. */
  rework(
    path: ReadonlyArray<string>,
    scope: Scope,
    targets: ReadonlyArray<string>,
    region: ReadonlySet<string>,
    returners: ReadonlyArray<Step>,
  ) {
    const starts = targets.flatMap((id) => {
      const node = scope.nodes.find((candidate) => candidate.id === id);
      if (node === undefined) return [];
      const reach = this.region(scope, id);
      const heard = returners.filter((step) => reach.has(step.nodeId));
      return [{ node, feedback: this.feedback(scope, heard) }];
    });
    for (const edge of this.innerReturns(scope, targets, returners))
      this.edgeUse(path, edge).used = 0;
    for (const id of region) {
      const step = this.current(path, id);
      if (step !== undefined) this.invalidate(step);
    }
    for (const { node, feedback } of starts) {
      if (this.ended !== undefined) return;
      this.create(path, node, { feedback });
    }
  }

  /** What the steps that sent work back said, in graph order; the order they ended in is gone. */
  feedback(scope: Scope, returners: ReadonlyArray<Step>) {
    const nameOf = (id: string) => scope.nodes.find((node) => node.id === id)?.name ?? id;
    const only = returners.length === 1 ? returners[0] : undefined;
    if (only !== undefined)
      return only.kind === "approval"
        ? `The person declined "${nameOf(only.nodeId)}"${(only.result ?? "").replace(/^Declined/, "")}`
        : headed(`${nameOf(only.nodeId)} sent the work back:`, only.result ?? "");
    const split = new Set(returners.map((step) => step.returningTo)).size > 1;
    const heading = `${returners.length} steps sent the work back:`;
    const said = sections(
      returners.map((step) => ({
        title: `${nameOf(step.nodeId)}${split ? ` (sent back to "${nameOf(step.returningTo!)}")` : ""}`,
        text: step.result ?? "",
      })),
      TEXT_MAX - heading.length - 2,
    );
    return `${heading}\n\n${said}`;
  }

  /**
   * The return connections whose whole loop lies inside one that goes round again, so each lap of
   * the outer loop gives them their full limit. Those that took part keep their count.
   */
  innerReturns(scope: Scope, targets: ReadonlyArray<string>, returners: ReadonlyArray<Step>) {
    const after = (from: string, to: string) => from !== to && this.region(scope, from).has(to);
    return scope.edges.filter(
      (edge) =>
        edge.kind === "return" &&
        !returners.some((step) => step.nodeId === edge.from && step.returningTo === edge.to) &&
        after(edge.to, edge.from) &&
        returners.some(
          (step) =>
            targets.includes(step.returningTo!) &&
            (edge.to === step.returningTo || after(step.returningTo!, edge.to)) &&
            after(edge.from, step.nodeId),
        ),
    );
  }

  hold(step: Step, status: "failed" | "exhausted", error: string) {
    Object.assign(step, { status, error: clip(error, SUMMARY_MAX), completedAt: this.now });
    if (this.state.status === "running") this.state.status = "paused";
  }

  /** A held run goes on once no current step is held any more. */
  release() {
    if (
      this.state.status === "paused" &&
      !this.state.steps.some((step) => step.current && HELD.has(step.status))
    )
      this.state.status = "running";
  }

  /** Lets the run use one more budget, when it has used up what it was allowed. */
  extendBudget() {
    const tokens = this.graph.budget?.tokens;
    const spent = tokensSpent(this.state);
    if (tokens !== undefined && spent >= (this.state.budgetCeiling ?? tokens))
      this.state.budgetCeiling = spent + tokens;
  }

  /** Pauses the run while work waits to start and its tokens are used up. */
  checkBudget() {
    const tokens = this.graph.budget?.tokens;
    if (tokens === undefined || this.ended !== undefined || this.state.status !== "running") return;
    if (!this.state.steps.some((step) => step.current && step.status === "pending")) return;
    const ceiling = this.state.budgetCeiling ?? tokens;
    const spent = tokensSpent(this.state);
    if (spent < ceiling) return;
    this.state.status = "paused";
    this.budget = {
      ceiling,
      notice: `The team used ${inWords(spent)} tokens, which reaches its budget of ${inWords(ceiling)}, so it paused before starting more work. Resume lets it use ${inWords(tokens)} more. Models whose provider reports no usage are not counted.`,
    };
  }

  rerun(step: Step) {
    const scope = teamFlowScope(this.graph, step.scope);
    const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
    if (node === undefined) return;
    this.invalidate(step);
    if (step.callerKey !== undefined) {
      const caller = this.step(step.callerKey);
      if (caller?.current === true) this.call(caller, node, step);
      return;
    }
    this.create(step.scope, node, step.feedback === undefined ? {} : { feedback: step.feedback });
  }

  finished(
    step: Step,
    outcome: Extract<OrchestrationV2TeamFlowInput, { type: "finished" }>["outcome"],
  ) {
    const scope = teamFlowScope(this.graph, step.scope);
    const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
    if (scope === undefined || node === undefined)
      return this.fail(`Step ${step.key} left the graph.`);
    // Each finished turn adds its own usage once; a new object, so earlier states keep theirs.
    // A turn that reported nothing makes every later total partial, whichever turn it was.
    if (step.usage === undefined && outcome.usage === undefined) step.usageUnknown = true;
    else
      step.usage = addTeamFlowUsage(
        step.usage ?? (step.usageUnknown === true ? { partial: true } : undefined),
        outcome.usage,
      );
    if (!outcome.ok) {
      return this.hold(
        step,
        "failed",
        outcome.stopped === true
          ? node.kind === "script" || step.threadId === undefined
            ? "The step was stopped."
            : "The step's thread was stopped."
          : outcome.error,
      );
    }
    if (outcome.tokens !== undefined)
      step.tokens = Math.min(Number.MAX_SAFE_INTEGER, (step.tokens ?? 0) + outcome.tokens);
    const result = cut(outcome.result);
    // A compact handoff runs before the receiving thread exists. Keep the summary private
    // and record its usage before a pause or restart can separate it from the agent's turn.
    if (
      node.context === "compact" &&
      step.threadId === undefined &&
      teamFlowStepExecution(this.graph, step) === "thread"
    ) {
      step.input = result;
      step.status = "pending";
      delete step.turnId;
      return;
    }
    if (node.kind === "script") {
      // A script's output is data for the next steps: it never picks a route, a call or a return.
      Object.assign(step, { status: "completed", result, completedAt: this.now });
      return;
    }
    if (step.callerKey !== undefined) {
      this.complete(step, node.name, result);
      return;
    }
    if (outcome.call !== undefined && teamFlowStepExecution(this.graph, step) !== "thread") {
      // Only a full agent's turn can wait for an answer; a call from any other is never taken.
      return this.hold(step, "failed", `"${node.name}" cannot ask another agent.`);
    }
    if (outcome.call !== undefined && step.callsRefused !== true) {
      const call = outcome.call;
      const edge = callEdges(scope, node.id).find((candidate) => candidate.to === call.to);
      const target = scope.nodes.find((candidate) => candidate.id === call.to);
      const use = edge === undefined ? undefined : this.edgeUse(step.scope, edge);
      if (
        edge === undefined ||
        target === undefined ||
        use === undefined ||
        use.used >= (edge.limit ?? 0)
      ) {
        step.callsRefused = true;
        step.status = "pending";
        step.resume =
          edge === undefined || target === undefined
            ? `You cannot ask "${clip(call.to, 40)}" in this step. Finish the step with what you have.`
            : `You cannot ask ${target.name} again in this run: it was asked ${edge.limit ?? 0} times, the limit. Finish the step with what you have.`;
        this.countLaunch();
        return;
      }
      use.used += 1;
      this.call(step, target, {
        callKind: edge.kind === "delegate" ? "delegate" : "consult",
        input: cut(call.question),
      });
      return;
    }
    if (node.fields !== undefined && node.fields.length > 0) {
      const read = readFields(node.fields, outcome.fields);
      if ("problem" in read) return this.hold(step, "failed", read.problem);
      step.fields = read.fields;
    }
    if (node.kind === "router") {
      const label = routeLabels(scope, node.id).find((candidate) =>
        sameLabel(candidate, outcome.route),
      );
      if (label === undefined) {
        return this.hold(
          step,
          "failed",
          outcome.route === undefined
            ? "The router chose no branch."
            : `The router chose "${clip(outcome.route, 40)}", which is not one of its branches.`,
        );
      }
      // Resume after an exhausted send-back follows this branch without another model turn.
      step.branch = label;
    }
    const returns = returnEdges(scope, node.id);
    const conditional = returns.filter((edge) => edge.match !== undefined);
    const { returnTo } = outcome;
    const asked = conditional.length === 0 && returnTo !== undefined;
    const edge = asked
      ? returns.find(
          (candidate) => candidate.to === returnTo || sameLabel(candidate.when, returnTo),
        )
      : conditional.find((candidate) => matchHolds(this.state, candidate, step));
    if (asked && edge === undefined) {
      return this.hold(
        step,
        "failed",
        `The step sent the work back to "${clip(returnTo, 40)}", which it has no return connection to.`,
      );
    }
    if (edge !== undefined) {
      const use = this.edgeUse(step.scope, edge);
      if (use.used >= (edge.limit ?? 0)) {
        Object.assign(step, { result });
        return this.hold(
          step,
          "exhausted",
          `The work was sent back ${use.used} times, the limit. Resume to go on with it as it is, or retry this step.`,
        );
      }
      use.used += 1;
      Object.assign(step, {
        status: "completed",
        result,
        returningTo: edge.to,
        completedAt: this.now,
      });
      return;
    }
    Object.assign(step, { status: "completed", result, completedAt: this.now });
  }

  decided(step: Step, approve: boolean, note: string | undefined) {
    const scope = teamFlowScope(this.graph, step.scope);
    const node = scope?.nodes.find((candidate) => candidate.id === step.nodeId);
    if (scope === undefined || node === undefined)
      return this.fail(`Step ${step.key} left the graph.`);
    const said = note?.trim() ? `: ${cut(note, TEXT_MAX / 2)}` : "";
    if (step.kind === "script") {
      if (approve) {
        this.closed.push({ key: step.key, outcome: "accepted" });
        step.status = "pending";
        if (node.script?.approval === "run") step.approved = true;
        return;
      }
      this.closed.push({ key: step.key, outcome: "declined" });
      Object.assign(step, { status: "cancelled", result: `Refused${said}`, completedAt: this.now });
      this.ended = {
        status: "declined",
        reason: `The person refused to run the script of "${node.name}"${said}.`,
      };
      return;
    }
    if (approve) {
      this.closed.push({ key: step.key, outcome: "accepted" });
      // The approved work goes on to the steps after the gate, with what the person added.
      const inputs = teamFlowStepInputs(this.state, step);
      const note = said === "" ? "" : `Approved${said}`;
      const work = inputs.ok ? this.handedOn(inputs.inputs, TEXT_MAX - note.length - 2) : "";
      Object.assign(step, {
        status: "completed",
        result: [work, note].filter((part) => part !== "").join("\n\n") || "Approved",
        completedAt: this.now,
      });
      return;
    }
    this.closed.push({ key: step.key, outcome: "declined" });
    const edge = returnEdges(scope, node.id)[0];
    if (edge === undefined) {
      Object.assign(step, {
        status: "cancelled",
        result: `Declined${said}`,
        completedAt: this.now,
      });
      this.ended = { status: "declined", reason: `The person declined "${node.name}"${said}.` };
      return;
    }
    const use = this.edgeUse(step.scope, edge);
    if (use.used >= (edge.limit ?? 0)) {
      Object.assign(step, { result: `Declined${said}` });
      return this.hold(
        step,
        "exhausted",
        `The work was sent back ${use.used} times, the limit. Retry to ask again, or stop the run.`,
      );
    }
    use.used += 1;
    Object.assign(step, {
      status: "completed",
      result: `Declined${said}`,
      returningTo: edge.to,
      completedAt: this.now,
    });
  }

  /** Ends the run: active work stops and private text goes. */
  end(status: "completed" | "failed" | "cancelled") {
    for (const step of this.state.steps) if (step.current) this.cancel(step);
    this.state.status = status;
    delete this.state.graph;
    delete this.state.request;
    delete this.state.scriptDigests;
    for (const step of this.state.steps) {
      delete step.input;
      delete step.feedback;
      delete step.resume;
      if (step.result !== undefined) step.result = clip(step.result, ENDED_RESULT_MAX);
    }
  }
}

const finish = (run: Run): TeamFlowApplyResult => {
  run.checkBudget();
  if (run.ended !== undefined) {
    run.end(
      run.ended.status === "completed"
        ? "completed"
        : run.ended.status === "failed"
          ? "failed"
          : "cancelled",
    );
    if (run.ended.status !== "completed") run.state.failure = clip(run.ended.reason, REASON_MAX);
  }
  run.state.updatedAt = run.now;
  return {
    ok: true,
    state: run.state,
    opened: run.opened.filter((opened) =>
      run.state.steps.some((step) => step.key === opened.key && step.status === "waiting-approval"),
    ),
    closed: run.closed,
    ended: run.ended,
    ...(run.budget === undefined ? {} : { budget: run.budget }),
  };
};

const rejected = (reason: string): TeamFlowApplyResult => ({ ok: false, reason });

/**
 * Applies one input. A stale or repeated input is refused and changes nothing, so a delivery
 * that is retried after a restart cannot count twice.
 */
export function applyTeamFlowInput(
  previous: OrchestrationV2TeamFlowRunState,
  input: OrchestrationV2TeamFlowInput,
  now: string,
): TeamFlowApplyResult {
  if (input.type === "begin") {
    if (!teamFlowNeedsBegin(previous)) return rejected("The run has already begun.");
    const issues = validateTeamFlow(input.graph);
    const state = copyState(previous);
    state.graph = input.graph;
    state.request = input.request;
    state.agentThreads = [...input.agentThreads];
    if (input.carriedThreads !== undefined) state.carriedThreads = input.carriedThreads;
    if (input.scriptDigests !== undefined) state.scriptDigests = input.scriptDigests;
    const run = new Run(state, input.graph, now);
    if (issues.length > 0) {
      run.fail(`The pinned version cannot run: ${issues.map((issue) => issue.message).join(" ")}`);
      return finish(run);
    }
    const entry = input.graph.nodes.find((node) => node.id === input.graph.entry);
    if (entry === undefined) run.fail("The graph has no start step.");
    else run.create([], entry);
    run.schedule();
    return finish(run);
  }
  if (input.type === "stopped") {
    const pending = previous.pendingStops;
    const stopped = new Set(input.keys);
    if (pending === undefined || !pending.some((key) => stopped.has(key))) {
      return rejected("These steps have already stopped.");
    }
    const { pendingStops: _, ...rest } = previous;
    const left = pending.filter((key) => !stopped.has(key));
    return {
      ok: true,
      state: left.length === 0 ? rest : { ...rest, pendingStops: left },
      opened: [],
      closed: [],
      ended: undefined,
    };
  }
  if (TERMINAL_RUN.has(previous.status)) {
    return input.type === "settle"
      ? rejected("The run has already ended.")
      : rejected("The run has ended.");
  }
  const graph = previous.graph;
  const state = copyState(previous);
  if (graph === undefined) {
    if (input.type === "fail" || input.type === "settle") {
      const run = new Run(state, NO_GRAPH, now);
      if (input.type === "fail") run.fail(input.reason);
      else run.end("cancelled");
      return finish(run);
    }
    return rejected("The run has not begun.");
  }
  const run = new Run(state, graph, now);
  switch (input.type) {
    case "launched": {
      const step = run.step(input.key);
      if (step === undefined || !step.current || step.status !== "pending")
        return rejected(`Step ${input.key} is not waiting to start.`);
      const execution = teamFlowStepExecution(graph, step);
      const node = teamFlowNodeOf(graph, step);
      switch (execution) {
        case "thread":
          if (
            input.threadId === undefined &&
            (node?.context !== "compact" ||
              step.input !== undefined ||
              step.callerKey !== undefined ||
              step.threadId !== undefined)
          )
            return rejected(`Step ${input.key} runs a full agent, which needs its thread.`);
          break;
        case "text":
        case "script":
          // Its launch id alone is recorded, before the work starts.
          if (input.threadId !== undefined)
            return rejected(`Step ${input.key} runs without a thread.`);
          break;
        case undefined:
          return rejected(`Step ${input.key} has no work to start.`);
      }
      // A pause blocks new launches. A turn already starting still owns its pending step.
      Object.assign(step, {
        status: "running",
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        turnId: input.turnId,
        startedAt: step.startedAt ?? now,
      });
      if (input.usage !== undefined) step.usage = addTeamFlowUsage(step.usage, input.usage);
      delete step.resume;
      if (input.threadId !== undefined && node?.agentId !== undefined) {
        state.agentThreads = [
          ...state.agentThreads.filter((entry) => entry.agentId !== node.agentId),
          { agentId: node.agentId, threadId: input.threadId },
        ];
      }
      return finish(run);
    }
    case "finished": {
      const step = run.step(input.key);
      if (
        step === undefined ||
        !step.current ||
        step.status !== "running" ||
        step.turnId !== input.turnId ||
        step.waitingOn !== undefined
      )
        return rejected(`Step ${input.key} is not waiting for that turn.`);
      run.finished(step, input.outcome);
      run.schedule();
      return finish(run);
    }
    case "decision": {
      const step = run.step(input.key);
      if (step === undefined || !step.current || step.status !== "waiting-approval")
        return rejected(`Step ${input.key} is not waiting for a decision.`);
      run.decided(step, input.approve, input.note);
      run.schedule();
      return finish(run);
    }
    case "control": {
      if (input.action === "pause") {
        if (state.status === "running") state.status = "paused";
        return finish(run);
      }
      if (input.action === "resume") {
        const held = state.steps.filter((step) => step.current && HELD.has(step.status));
        for (const step of held) {
          if (!step.current) continue;
          if (step.status === "failed") run.rerun(step);
          else if (step.status === "exhausted") {
            if (step.kind === "approval") run.rerun(step);
            else
              Object.assign(step, {
                status: "completed",
                returnOverridden: true,
                completedAt: now,
              });
          }
        }
        state.status = "running";
        run.extendBudget();
        run.schedule();
        return finish(run);
      }
      const step = input.key === undefined ? undefined : run.step(input.key);
      if (step === undefined || !step.current || !HELD.has(step.status))
        return rejected(`Step ${input.key ?? "(none)"} has not failed and cannot be retried.`);
      run.rerun(step);
      run.release();
      run.schedule();
      return finish(run);
    }
    case "fail":
      run.fail(input.reason);
      return finish(run);
    case "recovered": {
      if (!teamFlowHasWorkToRecover(previous)) return finish(run);
      state.restarts += 1;
      if (state.restarts > TEAM_FLOW_MAX_RESTARTS) {
        run.fail(
          `The server restarted ${state.restarts - 1} times while this team was working. Start a new run to continue.`,
        );
        return finish(run);
      }
      // A script or text answer that was under way may have had effects: never run it again
      // on its own. It waits, failed, for a person to retry it.
      const lost = new Set(teamFlowStepsExecuting(previous).map((step) => step.key));
      for (const step of state.steps)
        if (lost.has(step.key))
          run.hold(
            step,
            "failed",
            "The server restarted while this step ran, so it was not finished. It was not run again: retry it to run it.",
          );
      run.schedule();
      return finish(run);
    }
    case "settle":
      run.end("cancelled");
      return finish(run);
  }
}

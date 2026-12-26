import {
  isTextOnlyTeamFlowAgent,
  type TeamFlow,
  type TeamFlowEdge,
} from "@t3tools/contracts/teamFlow";
import {
  EMPTY_SCENARIO,
  OTHER_FIELD_VALUE,
  returningField,
  simulateTeamFlow,
  simulationChoices,
  simulationFields,
  teamFlowEdgeKey,
  type SimulationDecision,
  type SimulationEvent,
  type SimulationScenario,
} from "@t3tools/shared/teamFlowSimulation";
import * as Schema from "effect/Schema";

/** More approvals than any team reaches within its return limits; past it the walk is cut short. */
const MAX_DECISIONS = 64;
const Times = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }));
const decodeScenario = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      request: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
      branches: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      fields: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
      ),
      returns: Schema.optionalKey(Schema.Record(Schema.String, Times)),
      calls: Schema.optionalKey(Schema.Record(Schema.String, Times)),
      rejections: Schema.optionalKey(Schema.Record(Schema.String, Times)),
    }),
  ),
  { onExcessProperty: "error" },
);

/** What the editor chat's agent is told about the `scenario` of a simulation. */
export const SIMULATION_SCENARIO_FORMAT =
  '`scenario` is JSON text, every part optional: {"request": "<the message that starts the run>", "branches": {"<router step id>": "<label of the branch its agent picks>"}, "fields": {"<step id>": {"<field name>": "<value it submits>"}}, "returns": {"<connection key>": <times the step sends the work back>}, "calls": {"<connection key>": <times the step consults or delegates>}, "rejections": {"<approval or script step id>": <times the person rejects before approving>}}. A connection key is "<kind>:<from>><to>", such as "return:review>build". A step inside a subflow is "<subflow id>/<step id>". Left out: a router takes its first branch, a field its first value, nothing is sent back or asked, and the person approves.';

const sameValue = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const quoted = (values: ReadonlyArray<string>) => values.map((value) => `"${value}"`).join(", ");

interface Choices {
  readonly names: ReadonlyMap<string, string>;
  readonly routers: ReadonlyArray<{ readonly id: string; readonly labels: ReadonlyArray<string> }>;
  readonly fields: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly values: ReadonlyArray<string>;
    /** Values that send the step's own work back: set through `returns`, never here. */
    readonly sendsBack: ReadonlyArray<string>;
  }>;
  /** Connections the run itself decides, from the request or another step's field. */
  readonly decided: ReadonlyArray<string>;
  readonly returns: ReadonlyArray<TeamFlowEdge>;
  /** A return the run never takes, by its key, with the key of the one it takes instead. */
  readonly shadowed: ReadonlyMap<string, string>;
  readonly calls: ReadonlyArray<TeamFlowEdge>;
  readonly gates: ReadonlyArray<string>;
}

function choicesOf(graph: TeamFlow): Choices {
  const { nodes, edges } = simulationChoices(graph);
  // The person decides an approval's return, and a field of another step or the request decides
  // the rest with a condition: none of those has a count to set.
  const counted = edges.filter(
    (edge) =>
      edge.kind === "return" &&
      (edge.match === undefined || returningField(edge) !== undefined) &&
      !nodes.some(
        (node) => node.id === edge.from && (node.kind === "approval" || node.kind === "script"),
      ),
  );
  // Of two returns of one step with the same condition a run takes the first, whatever is asked.
  const shadowed = new Map<string, string>();
  counted.forEach((edge, index) => {
    const match = returningField(edge);
    const first = counted.slice(0, index).find((other) => {
      const earlier = returningField(other);
      return (
        match !== undefined &&
        other.from === edge.from &&
        earlier?.field === match.field &&
        sameValue(earlier.equals, match.equals)
      );
    });
    if (first !== undefined) shadowed.set(teamFlowEdgeKey(edge), teamFlowEdgeKey(first));
  });
  return {
    shadowed,
    names: new Map(nodes.map((node) => [node.id, node.name])),
    routers: nodes
      .filter((node) => node.kind === "router" && node.agentId !== undefined)
      .map((node) => ({
        id: node.id,
        labels: edges.flatMap((edge) =>
          edge.from === node.id && edge.kind === "next" && edge.when !== undefined
            ? [edge.when]
            : [],
        ),
      })),
    fields: simulationFields(nodes, edges).map(({ node, name, values }) => ({
      id: node.id,
      name,
      values,
      sendsBack: edges.flatMap((edge) => {
        const match = edge.from === node.id ? returningField(edge) : undefined;
        return match?.field === name ? [match.equals] : [];
      }),
    })),
    returns: counted.filter((edge) => !shadowed.has(teamFlowEdgeKey(edge))),
    decided: edges.flatMap((edge) => {
      const taken = shadowed.get(teamFlowEdgeKey(edge));
      if (taken !== undefined)
        return [
          `- "${teamFlowEdgeKey(edge)}" is never taken: "${taken}" has the same condition and comes first`,
        ];
      const match = edge.match;
      if (match === undefined || returningField(edge) !== undefined) return [];
      const key = teamFlowEdgeKey(edge);
      return "request" in match
        ? [
            `- "${key}" is taken when the request ${match.request === "command" ? "has the first word" : match.request === "starts-with" ? "starts with" : "contains"} "${match.text}": set \`request\``,
          ]
        : [
            `- "${key}" is taken when field "${match.field}" of step "${match.step ?? edge.from}" is "${match.equals}": set that field`,
          ];
    }),
    calls: edges.filter((edge) => edge.kind === "consult" || edge.kind === "delegate"),
    gates: nodes
      .filter((node) => node.kind === "approval" || node.kind === "script")
      .map((node) => node.id),
  };
}

function choiceLines(choices: Choices): ReadonlyArray<string> {
  const lines = [
    ...choices.routers.map((router) => `- branches.${router.id}: ${quoted(router.labels)}`),
    ...choices.fields.map(
      (field) =>
        `- fields.${field.id}.${field.name}: ${
          field.values.includes(OTHER_FIELD_VALUE)
            ? `${quoted(field.values.filter((value) => value !== OTHER_FIELD_VALUE))}${field.values.length > 1 ? ", or " : ""}any other text`
            : quoted(field.values)
        }`,
    ),
    ...choices.returns.map(
      (edge) =>
        `- returns."${teamFlowEdgeKey(edge)}": 0 to ${edge.limit ?? 0}; more uses the limit up`,
    ),
    ...choices.calls.map((edge) => `- calls."${teamFlowEdgeKey(edge)}": 0 to ${edge.limit ?? 0}`),
    ...choices.gates.map((id) => `- rejections.${id}: times the person rejects before approving`),
    ...choices.decided,
  ];
  return lines.length === 0 ? ["- none: this team has one path"] : lines;
}

/** Why a scenario names something this team does not have, so a typo is not read as a default. */
function scenarioProblem(
  scenario: SimulationScenario,
  rejections: Readonly<Record<string, number>>,
  choices: Choices,
): string | undefined {
  for (const [id, label] of Object.entries(scenario.branches)) {
    const router = choices.routers.find((candidate) => candidate.id === id);
    if (router === undefined) return `branches names "${id}", which is not a router with an agent.`;
    if (!router.labels.includes(label))
      return `Router "${id}" has no branch "${label}". It has ${quoted(router.labels)}.`;
  }
  for (const [id, values] of Object.entries(scenario.fields))
    for (const [name, value] of Object.entries(values)) {
      const field = choices.fields.find(
        (candidate) => candidate.id === id && candidate.name === name,
      );
      if (field === undefined) return `Step "${id}" has no field "${name}".`;
      if (value.trim() === "") return `Field "${name}" of step "${id}" needs a value.`;
      if (field.sendsBack.some((candidate) => sameValue(candidate, value)))
        return `"${value}" in field "${name}" sends the work of step "${id}" back. Set how often under returns instead.`;
      if (
        !field.values.includes(OTHER_FIELD_VALUE) &&
        !field.values.some((candidate) => sameValue(candidate, value))
      )
        return `Field "${name}" of step "${id}" cannot be "${value}" here. Use ${quoted(field.values)}; a value that sends the work back is set under returns.`;
    }
  for (const key of Object.keys(scenario.returns)) {
    const from = key.slice(key.indexOf(":") + 1, key.indexOf(">"));
    if (choices.gates.includes(from))
      return `"${key}" leaves an approval or script step, where the person decides: set rejections.${from} instead.`;
    const taken = choices.shadowed.get(key);
    if (taken !== undefined)
      return `"${key}" is never taken: "${taken}" has the same condition and comes first, so a run sends the work there. Set returns."${taken}", or change one of the conditions.`;
  }
  for (const [part, used, known] of [
    ["returns", scenario.returns, choices.returns],
    ["calls", scenario.calls, choices.calls],
  ] as const)
    for (const key of Object.keys(used))
      if (!known.some((edge) => teamFlowEdgeKey(edge) === key))
        return `${part} names "${key}", which is not such a connection. This team has ${known.length === 0 ? "none" : quoted(known.map(teamFlowEdgeKey))}.`;
  for (const id of Object.keys(rejections))
    if (!choices.gates.includes(id))
      return `rejections names "${id}", which is not an approval or script step.`;
  return undefined;
}

/** A step as the log names it. Two runs of one subflow differ by the subflow step they run under. */
function stepLabel(event: SimulationEvent, index: number, choices: Choices): string {
  const id = event.nodeIds[index]!;
  const path = event.paths?.[index] ?? [];
  return `${choices.names.get(id) ?? id} (${id})${path.length === 0 ? "" : ` under ${path.map((part) => choices.names.get(part) ?? part).join(" › ")}`}`;
}

function eventLine(event: SimulationEvent, graph: TeamFlow, choices: Choices): string {
  const name = (_id: string, index = 0) => stepLabel(event, index, choices);
  const steps = event.nodeIds.map((id, index) => name(id, index)).join(", ");
  const how = (id: string, index: number) => {
    const session = event.sessions?.[index];
    const where =
      session === "new"
        ? ", new session"
        : session === "earlier"
          ? ", goes on in a session used before"
          : "";
    return `${mode(id)}${where}`;
  };
  const mode = (id: string) => {
    const node = simulationChoices(graph).nodes.find((candidate) => candidate.id === id);
    if (node?.kind === "script") return "a script, which the person approves first";
    const agent = graph.agents.find((candidate) => candidate.id === node?.agentId);
    if (agent === undefined) return "no model";
    return `${agent.name}, ${isTextOnlyTeamFlowAgent(agent) ? "text only" : agent.lean === undefined ? "full" : `full, lean ${agent.lean}`}`;
  };
  const limit = event.edge?.limit === undefined ? "" : ` (${event.used} of ${event.edge.limit})`;
  switch (event.kind) {
    case "start":
      return `start at ${steps}`;
    case "ignored":
      return 'the request starts with "/", a provider command, so no team starts';
    case "invalid":
      return `the team cannot run: ${event.issue?.message ?? "it is not valid"} (${event.issue?.path ?? ""})`;
    case "run":
      return `run ${event.nodeIds.map((id, index) => `${name(id, index)} [${how(id, index)}]`).join(" and ")}${event.nodeIds.length > 1 ? ", in parallel" : ""}`;
    case "finish":
      return `finish ${steps}${event.branch === undefined ? "" : `, taking branch "${event.branch}"`}`;
    case "route":
      return `${steps} takes branch "${event.branch}" by its conditions, with no model call`;
    case "call":
      return `${name(event.nodeIds[0]!)} ${event.edge?.kind === "delegate" ? "delegates to" : "consults"} ${name(event.nodeIds[1]!, 1)}${limit}`;
    case "return":
      return `${name(event.nodeIds[0]!)} sends the work back to ${name(event.nodeIds[1]!, 1)}${limit}`;
    case "exhausted":
      return `${steps} wants to send the work back again, and its return limit is used up: the run pauses for the person`;
    case "limit":
      return `${steps} may not call ${event.edge === undefined ? "another step" : `${choices.names.get(event.edge.to) ?? event.edge.to} (${event.edge.to})`} again: that limit is used up, so it goes on without`;
    case "approval":
      return `${steps} waits for the person`;
    case "approved":
      return `the person approves ${steps}`;
    case "rejected":
      return `the person rejects ${steps}`;
    case "refused":
      return `${steps} cannot start, and a real run stops here: ${event.reason ?? ""}`;
    case "completed":
      return `the run completes at ${steps === "" ? "its output" : steps}`;
    case "stuck":
      return "the run stops with no step able to go on";
  }
}

export type TeamFlowSimulationReport =
  | { readonly ok: true; readonly report: string }
  | { readonly ok: false; readonly problem: string };

/**
 * The whole log of one walk through `graph`: the editor's own simulation, with the person's
 * decisions taken from the scenario. Nothing runs, so it shows routing, joins and limits, not
 * what an agent would answer.
 */
export function teamFlowSimulationReport(
  graph: TeamFlow,
  scenarioText: string | undefined,
  subject: string,
  now: string,
): TeamFlowSimulationReport {
  const decoded = decodeScenario(scenarioText?.trim() || "{}");
  if (decoded._tag === "Failure")
    return {
      ok: false,
      problem: `The scenario does not fit. ${SIMULATION_SCENARIO_FORMAT}`,
    };
  const { rejections = {}, ...given } = decoded.success;
  const scenario: SimulationScenario = { ...EMPTY_SCENARIO, ...given };
  const choices = choicesOf(graph);
  const problem = scenarioProblem(scenario, rejections, choices);
  if (problem !== undefined) return { ok: false, problem };

  const decisions: Record<string, SimulationDecision> = {};
  const rejected = new Map<string, number>();
  let events = simulateTeamFlow(graph, scenario, decisions, now);
  for (let asked = 0; asked < MAX_DECISIONS; asked++) {
    const last = events.at(-1);
    if (last?.kind !== "approval" || last.decisionKey === undefined) break;
    const id = last.nodeIds[0] ?? "";
    const done = rejected.get(id) ?? 0;
    const reject = done < (rejections[id] ?? 0);
    if (reject) rejected.set(id, done + 1);
    decisions[last.decisionKey] = reject ? "reject" : "approve";
    events = simulateTeamFlow(graph, scenario, decisions, now);
  }

  // A return with a count that the walk never took, because another return of the step came
  // first each time: the path asked for was not walked, so say so instead of showing another.
  for (const [key, times] of Object.entries(scenario.returns)) {
    const from = key.slice(key.indexOf(":") + 1, key.indexOf(">"));
    const sent = events.flatMap((event) =>
      event.kind === "return" && event.edge?.from === from ? [teamFlowEdgeKey(event.edge)] : [],
    );
    const other = sent.find((taken) => taken !== key);
    if (times > 0 && other !== undefined && !sent.includes(key))
      return {
        ok: false,
        problem: `"${key}" is not taken in this scenario: the condition of "${other}" holds too and it comes first, so a run sends the work there. Set returns."${other}", or change the request or fields so that its condition does not hold.`,
      };
  }

  const starts = new Map<string, number>();
  for (const event of events)
    if (event.kind === "run")
      event.nodeIds.forEach((_, index) => {
        const label = stepLabel(event, index, choices);
        starts.set(label, (starts.get(label) ?? 0) + 1);
      });
  const last = events.at(-1);
  const end =
    last?.kind === "completed"
      ? "completed"
      : last?.kind === "exhausted"
        ? "paused for the person: a return limit is used up"
        : last?.kind === "approval"
          ? `cut short after ${MAX_DECISIONS} decisions of the person`
          : last?.kind === "refused"
            ? "stopped: a step could not start"
            : last?.kind === "invalid"
              ? "did not start: the team is not valid"
              : last?.kind === "ignored"
                ? "did not start"
                : "stopped before an output";
  return {
    ok: true,
    report: [
      `Simulated ${subject}. Nothing ran: no model, script or approval was real, and no step produced a result. The log shows which steps would run, in what order, whether each opens a session or goes on in one used before, and where limits stop them. It cannot know about a session of an earlier message or a worktree that is gone when a real run reaches it.`,
      `Scenario: ${JSON.stringify({ ...given, ...(Object.keys(rejections).length === 0 ? {} : { rejections }) })}`,
      `Log:\n${events.map((event, index) => `${index + 1}. ${eventLine(event, graph, choices)}`).join("\n")}`,
      `End: ${end}.`,
      `Step starts: ${
        starts.size === 0
          ? "none"
          : [...starts].map(([label, count]) => `${label} ×${count}`).join(", ")
      }. A step that asks another agent takes one more turn per answer.`,
      `What a scenario can set in this team:\n${choiceLines(choices).join("\n")}`,
    ].join("\n\n"),
  };
}

import { isTextOnlyTeamFlowAgent, type TeamFlow, type TeamFlowEdge } from "@t3tools/contracts";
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
  }>;
  readonly returns: ReadonlyArray<TeamFlowEdge>;
  readonly calls: ReadonlyArray<TeamFlowEdge>;
  readonly gates: ReadonlyArray<string>;
}

function choicesOf(graph: TeamFlow): Choices {
  const { nodes, edges } = simulationChoices(graph);
  return {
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
    })),
    // A return that another step's field decides follows that field, so it has no count to set.
    returns: edges.filter(
      (edge) =>
        edge.kind === "return" && (edge.match === undefined || returningField(edge) !== undefined),
    ),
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
      if (
        !field.values.includes(OTHER_FIELD_VALUE) &&
        !field.values.some((candidate) => sameValue(candidate, value))
      )
        return `Field "${name}" of step "${id}" cannot be "${value}" here. Use ${quoted(field.values)}; a value that sends the work back is set under returns.`;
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

function eventLine(event: SimulationEvent, graph: TeamFlow, choices: Choices): string {
  const name = (id: string) => `${choices.names.get(id) ?? id} (${id})`;
  const steps = event.nodeIds.map(name).join(", ");
  const how = (id: string) => {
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
      return `run ${event.nodeIds.map((id) => `${name(id)} [${how(id)}]`).join(" and ")}${event.nodeIds.length > 1 ? ", in parallel" : ""}`;
    case "finish":
      return `finish ${steps}${event.branch === undefined ? "" : `, taking branch "${event.branch}"`}`;
    case "route":
      return `${steps} takes branch "${event.branch}" by its conditions, with no model call`;
    case "call":
      return `${name(event.nodeIds[0]!)} ${event.edge?.kind === "delegate" ? "delegates to" : "consults"} ${name(event.nodeIds[1]!)}${limit}`;
    case "return":
      return `${name(event.nodeIds[0]!)} sends the work back to ${name(event.nodeIds[1]!)}${limit}`;
    case "exhausted":
      return `${steps} wants to send the work back again, and its return limit is used up: the run pauses for the person`;
    case "limit":
      return `${steps} may not call ${event.edge === undefined ? "again" : name(event.edge.to)} again: that limit is used up, so it goes on without`;
    case "approval":
      return `${steps} waits for the person`;
    case "approved":
      return `the person approves ${steps}`;
    case "rejected":
      return `the person rejects ${steps}`;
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

  const starts = new Map<string, number>();
  for (const event of events)
    if (event.kind === "run")
      for (const id of event.nodeIds) starts.set(id, (starts.get(id) ?? 0) + 1);
  const last = events.at(-1);
  const end =
    last?.kind === "completed"
      ? "completed"
      : last?.kind === "exhausted"
        ? "paused for the person: a return limit is used up"
        : last?.kind === "approval"
          ? `cut short after ${MAX_DECISIONS} decisions of the person`
          : last?.kind === "invalid"
            ? "did not start: the team is not valid"
            : last?.kind === "ignored"
              ? "did not start"
              : "stopped before an output";
  return {
    ok: true,
    report: [
      `Simulated ${subject}. Nothing ran: no model, script or approval was real, and no step produced a result. The log shows which steps would run, in what order, and where limits stop them.`,
      `Scenario: ${JSON.stringify({ ...given, ...(Object.keys(rejections).length === 0 ? {} : { rejections }) })}`,
      `Log:\n${events.map((event, index) => `${index + 1}. ${eventLine(event, graph, choices)}`).join("\n")}`,
      `End: ${end}.`,
      `Step starts: ${
        starts.size === 0
          ? "none"
          : [...starts].map(([id, count]) => `${choices.names.get(id) ?? id} ×${count}`).join(", ")
      }. A step that asks another agent takes one more turn per answer.`,
      `What a scenario can set in this team:\n${choiceLines(choices).join("\n")}`,
    ].join("\n\n"),
  };
}

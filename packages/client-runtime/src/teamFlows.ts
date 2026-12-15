import {
  parseTeamFlowPick,
  teamFlowPick,
  type ModelSelection,
  type TeamFlow,
  type TeamFlowAgent,
  type TeamFlowCatalogEvent,
  type TeamFlowEdge,
  type TeamFlowNode,
  type TeamFlowSummary,
} from "@t3tools/contracts";

const newestFirst = (a: TeamFlowSummary, b: TeamFlowSummary) =>
  a.publishedAt === b.publishedAt
    ? a.id.localeCompare(b.id)
    : a.publishedAt < b.publishedAt
      ? 1
      : -1;

/** The catalog after one event of `teamFlows.subscribe`; a snapshot replaces it. */
export function applyTeamFlowCatalogEvent(
  catalog: ReadonlyArray<TeamFlowSummary> | undefined,
  event: TeamFlowCatalogEvent,
): ReadonlyArray<TeamFlowSummary> {
  if (event.type === "snapshot") return [...event.flows].sort(newestFirst);
  return [...(catalog ?? []).filter((flow) => flow.id !== event.flow.id), event.flow].sort(
    newestFirst,
  );
}

/** Teams a new thread may pick: archived ones keep their versions but take no new threads. */
export const pickableTeamFlows = (catalog: ReadonlyArray<TeamFlowSummary>) =>
  catalog.filter((flow) => flow.archivedAt === null);

export interface TeamFlowPickStatus {
  readonly id: string;
  readonly pinnedVersion: number;
  /** Undefined while the catalog does not list the team, as after a different environment. */
  readonly summary: TeamFlowSummary | undefined;
  /** A newer version exists. The pick stays on `pinnedVersion` until the person updates it. */
  readonly updateAvailable: boolean;
  readonly archived: boolean;
}

/**
 * Where a thread's pick stands against the catalog. Undefined when `agentTeamId` is not a pick
 * or a named team holds that exact id, which wins.
 */
export function teamFlowPickStatus(
  agentTeamId: string | undefined,
  catalog: ReadonlyArray<TeamFlowSummary>,
  namedTeamIds: ReadonlyArray<string> = [],
): TeamFlowPickStatus | undefined {
  if (agentTeamId === undefined || namedTeamIds.includes(agentTeamId)) return undefined;
  const pick = parseTeamFlowPick(agentTeamId);
  if (pick === undefined) return undefined;
  const summary = catalog.find((flow) => flow.id === pick.id);
  return {
    id: pick.id,
    pinnedVersion: pick.version,
    summary,
    updateAvailable: summary !== undefined && summary.version > pick.version,
    archived: summary?.archivedAt !== null && summary !== undefined,
  };
}

/** The pick for a team's latest version, for an explicit update. */
export const latestTeamFlowPick = (summary: TeamFlowSummary) =>
  teamFlowPick(summary.id, summary.version);

export interface TeamFlowStarterInput {
  readonly name: string;
  /** Chosen by the person; the starter never picks a model itself. */
  readonly models: {
    readonly lead: ModelSelection;
    readonly developer: ModelSelection;
    readonly reviewer: ModelSelection;
    /** Without one there is no test step. */
    readonly tester?: ModelSelection;
    /** Without one the developer consults nobody. */
    readonly advisor?: ModelSelection;
  };
  /** Localized names; the graph stores them as written. */
  readonly labels: {
    readonly lead: string;
    readonly developer: string;
    readonly reviewer: string;
    readonly tester: string;
    readonly advisor: string;
    readonly start: string;
    readonly route: string;
    readonly answer: string;
    readonly build: string;
    readonly consult: string;
    readonly test: string;
    readonly review: string;
    readonly approve: string;
    readonly output: string;
    readonly questionBranch: string;
    readonly taskBranch: string;
    readonly reworkBranch: string;
  };
  readonly tasks?: Partial<
    Record<
      "route" | "answer" | "build" | "consult" | "test" | "review" | "approve" | "output",
      string
    >
  >;
  /** Ask the person before the result goes out. */
  readonly approval?: boolean;
  /** How often review may send work back; 0 for never. */
  readonly reworkLimit?: number;
  readonly consultLimit?: number;
}

/**
 * The approved starter: the lead routes a question to an answer or a task to the developer, who
 * may consult an advisor; tests and review run in parallel, review may send work back, and the
 * lead reports the result.
 */
export function buildStarterTeamFlow(input: TeamFlowStarterInput): TeamFlow {
  const { models, labels } = input;
  const task = (key: keyof NonNullable<TeamFlowStarterInput["tasks"]>) => {
    const text = input.tasks?.[key]?.trim();
    return text === undefined || text.length === 0 ? {} : { task: text };
  };
  const agents: TeamFlowAgent[] = [
    { id: "lead", name: labels.lead, modelSelection: models.lead },
    { id: "developer", name: labels.developer, modelSelection: models.developer },
    { id: "reviewer", name: labels.reviewer, modelSelection: models.reviewer },
    ...(models.tester === undefined
      ? []
      : [{ id: "tester", name: labels.tester, modelSelection: models.tester }]),
    ...(models.advisor === undefined
      ? []
      : [{ id: "advisor", name: labels.advisor, modelSelection: models.advisor }]),
  ];
  const checks: TeamFlowNode[] = [
    ...(models.tester === undefined
      ? []
      : [
          {
            id: "test",
            name: labels.test,
            kind: "agent" as const,
            agentId: "tester",
            context: "fresh" as const,
            icon: "flask-conical",
            tone: "green" as const,
            ...task("test"),
          },
        ]),
    {
      id: "review",
      name: labels.review,
      kind: "agent",
      agentId: "reviewer",
      context: "fresh",
      icon: "scan-eye",
      tone: "purple",
      ...task("review"),
    },
  ];
  const last = input.approval === true ? "approve" : "output";
  const nodes: TeamFlowNode[] = [
    { id: "start", name: labels.start, kind: "start" },
    {
      id: "route",
      name: labels.route,
      kind: "router",
      agentId: "lead",
      context: "thread",
      icon: "split",
      tone: "blue",
      ...task("route"),
    },
    {
      id: "answer",
      name: labels.answer,
      kind: "output",
      agentId: "lead",
      context: "thread",
      icon: "message-square",
      tone: "muted",
      ...task("answer"),
    },
    {
      id: "build",
      name: labels.build,
      kind: "agent",
      agentId: "developer",
      context: "continue",
      icon: "code-xml",
      tone: "blue",
      ...task("build"),
    },
    ...(models.advisor === undefined
      ? []
      : [
          {
            id: "consult",
            name: labels.consult,
            kind: "agent" as const,
            agentId: "advisor",
            context: "continue" as const,
            icon: "messages-square",
            tone: "purple" as const,
            ...task("consult"),
          },
        ]),
    ...checks,
    ...(input.approval === true
      ? [
          {
            id: "approve",
            name: labels.approve,
            kind: "approval" as const,
            icon: "hand",
            tone: "amber" as const,
            ...task("approve"),
          },
        ]
      : []),
    {
      id: "output",
      name: labels.output,
      kind: "output",
      agentId: "lead",
      context: "thread",
      icon: "check-check",
      tone: "green",
      ...task("output"),
    },
  ];
  const reworkLimit = input.reworkLimit ?? 2;
  const edges: TeamFlowEdge[] = [
    { from: "start", to: "route", kind: "next" },
    { from: "route", to: "answer", kind: "next", when: labels.questionBranch },
    { from: "route", to: "build", kind: "next", when: labels.taskBranch },
    ...(models.advisor === undefined
      ? []
      : [
          {
            from: "build",
            to: "consult",
            kind: "consult" as const,
            limit: input.consultLimit ?? 2,
          },
        ]),
    ...checks.flatMap((check): TeamFlowEdge[] => [
      { from: "build", to: check.id, kind: "next" },
      { from: check.id, to: last, kind: "next" },
    ]),
    ...(input.approval === true ? [{ from: "approve", to: "output", kind: "next" as const }] : []),
    ...(reworkLimit > 0
      ? [
          {
            from: "review",
            to: "build",
            kind: "return" as const,
            when: labels.reworkBranch,
            limit: reworkLimit,
          },
        ]
      : []),
  ];
  return { name: input.name, agents, entry: "start", nodes, edges };
}

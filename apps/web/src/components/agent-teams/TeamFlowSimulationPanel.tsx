import type { TeamFlow, TeamFlowProgress } from "@t3tools/contracts/teamFlow";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FlaskConicalIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { issueStepName } from "./TeamFlowInspector";
import { edgeKey } from "./teamFlowEditor.logic";
import {
  EMPTY_SCENARIO,
  OTHER_FIELD_VALUE,
  returningField,
  simulateTeamFlow,
  simulationChoices,
  simulationFields,
  type SimulationDecision,
  type SimulationEvent,
  type SimulationScenario,
} from "@t3tools/shared/teamFlowSimulation";
import { useIssueExplanation } from "./useIssueExplanation";

const STEP_MS = 1200;

function revealMoment(button: HTMLButtonElement | null) {
  button?.scrollIntoView({ block: "nearest" });
}

/** A walk's state, kept by the studio so its canvas can draw the current moment. */
export function useTeamFlowSimulation(graph: TeamFlow | null) {
  const [scenario, setScenario] = useState<SimulationScenario>(EMPTY_SCENARIO);
  const [decisions, setDecisions] = useState<Readonly<Record<string, SimulationDecision>>>({});
  const [started, setStarted] = useState(false);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [startedAt] = useState(() => new Date().toISOString());
  const events =
    started && graph !== null ? simulateTeamFlow(graph, scenario, decisions, startedAt) : [];
  const event = events[Math.min(index, events.length - 1)];
  const lastIndex = events.length - 1;
  const atEnd = index >= lastIndex;
  const running = playing && !atEnd;
  const progress: TeamFlowProgress | null = event?.progress ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- playback advances on a timer, an external clock
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(
      () => setIndex((current) => Math.min(current + 1, lastIndex)),
      STEP_MS,
    );
    return () => window.clearInterval(timer);
  }, [running, lastIndex]);

  return {
    scenario,
    setScenario,
    setDecisions,
    started,
    setStarted,
    index,
    setIndex,
    playing: running,
    setPlaying,
    events,
    event,
    atEnd,
    progress,
    reset: () => {
      setPlaying(false);
      setDecisions({});
      setIndex(0);
      setStarted(false);
    },
  };
}

export type TeamFlowSimulation = ReturnType<typeof useTeamFlowSimulation>;

export interface TeamFlowSimulationPanelProps {
  /** The graph as it was when the simulation opened; later edits don't change it. */
  readonly graph: TeamFlow;
  readonly label: string;
  readonly simulation: TeamFlowSimulation;
  readonly onExit: () => void;
}

/** A labeled local walk through the graph: no model runs, nothing is sent. */
export function TeamFlowSimulationPanel({
  graph,
  label,
  simulation,
  onExit,
}: TeamFlowSimulationPanelProps) {
  const gt = useGT();
  const explainIssue = useIssueExplanation();
  const {
    scenario,
    setScenario,
    setDecisions,
    started,
    setStarted,
    index,
    setIndex,
    playing,
    setPlaying,
    events,
    event,
    atEnd,
  } = simulation;
  const waiting = event?.kind === "approval" && atEnd;

  const choices = simulationChoices(graph);
  const nodeName = (id: string) => choices.nodes.find((node) => node.id === id)?.name ?? id;
  const names = (ids: ReadonlyArray<string>) => ids.map(nodeName).join(", ");
  const describe = (entry: SimulationEvent) => {
    switch (entry.kind) {
      case "start":
        return gt`The message arrives.`;
      case "ignored":
        return gt`A message that starts with / is a provider command, so it doesn't start the team.`;
      case "invalid": {
        if (entry.issue === undefined) return "";
        const problem = explainIssue(entry.issue);
        const step = issueStepName(graph, entry.issue);
        return step === undefined
          ? gt`This team can't run yet. ${{ problem }}`
          : gt`This team can't run yet. ${{ step }}: ${{ problem }}`;
      }
      case "run":
        return entry.nodeIds.length > 1
          ? gt`${{ steps: names(entry.nodeIds) }} start in parallel.`
          : gt`${{ step: names(entry.nodeIds) }} starts.`;
      case "finish":
        return entry.branch === undefined
          ? gt`${{ steps: names(entry.nodeIds) }} finished.`
          : gt`${{ steps: names(entry.nodeIds) }} finished and chose ${{ branch: entry.branch }}.`;
      case "route":
        return gt`${{ step: names(entry.nodeIds) }} takes the ${{ branch: entry.branch ?? "" }} branch by its conditions.`;
      case "call":
        return entry.edge?.kind === "delegate"
          ? gt`${{ step: nodeName(entry.nodeIds[0]!) }} hands a subtask to ${{ agent: nodeName(entry.nodeIds[1]!) }} (${{ used: entry.used ?? 0 }} of ${{ limit: entry.edge.limit ?? 1 }}).`
          : gt`${{ step: nodeName(entry.nodeIds[0]!) }} consults ${{ agent: nodeName(entry.nodeIds[1]!) }} (${{ used: entry.used ?? 0 }} of ${{ limit: entry.edge?.limit ?? 1 }}).`;
      case "limit":
        return gt`${{ step: nodeName(entry.nodeIds[0]!) }} reached its limit of ${{ limit: entry.used ?? 0 }} and carries on alone.`;
      case "return":
        return gt`${{ step: nodeName(entry.nodeIds[0]!) }} sends the work back to ${{ target: nodeName(entry.nodeIds[1]!) }} (${{ used: entry.used ?? 0 }} of ${{ limit: entry.edge?.limit ?? 1 }}). The steps after it run again.`;
      case "exhausted":
        return gt`${{ step: names(entry.nodeIds) }} is out of retries, so the run stops and asks for help.`;
      case "approval": {
        const script = choices.nodes.find(
          (node) => node.id === entry.nodeIds[0] && node.kind === "script",
        )?.script;
        return script === undefined
          ? gt`${{ step: names(entry.nodeIds) }} waits for your decision.`
          : gt`${{ step: names(entry.nodeIds) }} would ask you to run ${{ file: script.path }}. The simulation runs nothing.`;
      }
      case "approved":
        return gt`You approved. The run goes on.`;
      case "rejected":
        return gt`You declined. The run stops here.`;
      case "completed":
        return gt`Done: ${{ step: names(entry.nodeIds) }} gives the result.`;
      case "refused":
        return gt`${{ step: names(entry.nodeIds) }} can't start, so the run stops. ${{ reason: entry.reason ?? "" }}`;
      case "stuck":
        return gt`No step can run next, so the run stops. Check the routes into the output.`;
    }
  };

  const readsRequest = choices.edges.some(
    (edge) => edge.match !== undefined && "request" in edge.match,
  );
  const fields = simulationFields(choices.nodes, choices.edges).filter(
    (field) => field.values.length > 1,
  );
  const routers = choices.nodes.filter(
    (node) => node.kind === "router" && node.agentId !== undefined,
  );
  const returns = choices.edges.filter(
    (edge) =>
      edge.kind === "return" &&
      (edge.match === undefined || returningField(edge) !== undefined) &&
      !choices.nodes.some((node) => node.id === edge.from && node.kind === "approval"),
  );
  const calls = choices.edges.filter((edge) => edge.kind === "consult" || edge.kind === "delegate");

  const restart = simulation.reset;
  const decide = (decision: SimulationDecision) => {
    const id = event?.decisionKey;
    if (id === undefined) return;
    setDecisions((current) => ({ ...current, [id]: decision }));
    setIndex((current) => current + 1);
    setPlaying(true);
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={gt`Local simulation`}>
      <div className="flex min-h-11 items-center gap-2 border-b px-3 py-2">
        <FlaskConicalIcon aria-hidden className="size-4 text-warning" />
        <div className="grid min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold">
            <T>Local simulation</T>
          </h3>
          <span className="truncate text-xs text-muted-foreground">{label}</span>
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Close the simulation`}
          onClick={onExit}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <p className="mx-3 mt-3 rounded-lg bg-warning/8 px-2.5 py-2 text-xs text-warning-foreground">
        <T>
          No model runs and nothing is sent. You choose what each step decides, to see which path
          the team takes.
        </T>
      </p>
      {!started ? (
        <div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-3">
          {readsRequest ? (
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>Your message</T>
              </span>
              <Input
                size="sm"
                value={scenario.request}
                autoComplete="off"
                onChange={(event) => {
                  const request = event.target.value;
                  setScenario((current) => ({ ...current, request }));
                }}
              />
              <span className="text-xs text-muted-foreground">
                <T>Some connections depend on what the message says.</T>
              </span>
            </label>
          ) : null}
          {fields.map(({ node, name, values }) => {
            const label = gt`${{ step: node.name }} submits ${{ field: name }}`;
            const items = values.map((value) => ({
              value,
              label:
                value === OTHER_FIELD_VALUE
                  ? gt({ context: "a field value no connection looks for" })`Something else`
                  : value,
            }));
            return (
              <label key={`${node.id}.${name}`} className="grid gap-1.5 text-sm">
                <span className="font-medium">{label}</span>
                <Select
                  items={items}
                  value={scenario.fields[node.id]?.[name] ?? values[0] ?? ""}
                  onValueChange={(value) =>
                    value === null
                      ? undefined
                      : setScenario((current) => ({
                          ...current,
                          fields: {
                            ...current.fields,
                            [node.id]: { ...current.fields[node.id], [name]: value },
                          },
                        }))
                  }
                >
                  <SelectTrigger size="sm" aria-label={label}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            );
          })}
          {routers.map((router) => {
            const branches = choices.edges.filter(
              (edge) => edge.kind === "next" && edge.from === router.id && edge.when !== undefined,
            );
            const items = branches.map((edge) => ({ value: edge.when!, label: edge.when! }));
            return (
              <label key={router.id} className="grid gap-1.5 text-sm">
                <span className="font-medium">{gt`${{ step: router.name }} chooses`}</span>
                <Select
                  items={items}
                  value={scenario.branches[router.id] ?? items[0]?.value ?? ""}
                  onValueChange={(value) =>
                    value === null
                      ? undefined
                      : setScenario((current) => ({
                          ...current,
                          branches: { ...current.branches, [router.id]: value },
                        }))
                  }
                >
                  <SelectTrigger size="sm" aria-label={gt`${{ step: router.name }} chooses`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            );
          })}
          {returns.map((edge) => {
            const key = edgeKey(edge);
            const limit = edge.limit ?? 1;
            const items = [
              ...Array.from({ length: limit + 1 }, (_, count) => ({
                value: String(count),
                label:
                  count === 0
                    ? gt`Passes the first time`
                    : gt`${plural({ count }, { "=1": "Sends back once", other: part`Sends back ${{ count }} times` })}`,
              })),
              { value: String(limit + 1), label: gt`Never passes` },
            ];
            return (
              <label key={key} className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  {gt`${{ from: nodeName(edge.from) }} → ${{ to: nodeName(edge.to) }}`}
                </span>
                <Select
                  items={items}
                  value={String(scenario.returns[key] ?? 0)}
                  onValueChange={(value) =>
                    value === null
                      ? undefined
                      : setScenario((current) => ({
                          ...current,
                          returns: { ...current.returns, [key]: Number(value) },
                        }))
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={gt`How often ${{ step: nodeName(edge.from) }} sends work back`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            );
          })}
          {calls.map((edge) => {
            const key = edgeKey(edge);
            const limit = edge.limit ?? 1;
            const items = Array.from({ length: limit + 2 }, (_, count) => ({
              value: String(count),
              label:
                count > limit
                  ? gt`Asks more than allowed`
                  : gt`${plural({ count }, { one: part`${{ count }} call`, other: part`${{ count }} calls` })}`,
            }));
            return (
              <label key={key} className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  {gt`${{ from: nodeName(edge.from) }} asks ${{ to: nodeName(edge.to) }}`}
                </span>
                <Select
                  items={items}
                  value={String(scenario.calls[key] ?? 0)}
                  onValueChange={(value) =>
                    value === null
                      ? undefined
                      : setScenario((current) => ({
                          ...current,
                          calls: { ...current.calls, [key]: Number(value) },
                        }))
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={gt`How often ${{ step: nodeName(edge.from) }} asks ${{ agent: nodeName(edge.to) }}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            );
          })}
          <Button
            type="button"
            onClick={() => {
              setStarted(true);
              setIndex(0);
              setPlaying(true);
            }}
          >
            <PlayIcon aria-hidden />
            <T>Start simulation</T>
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Previous moment`}
              disabled={index === 0}
              onClick={() => {
                setPlaying(false);
                setIndex((current) => Math.max(0, current - 1));
              }}
            >
              <ChevronLeftIcon aria-hidden />
            </Button>
            {waiting ? (
              <>
                <Button type="button" size="xs" onClick={() => decide("approve")}>
                  <CheckIcon aria-hidden />
                  <T context="verb, lets a team run continue">Approve</T>
                </Button>
                <Button type="button" size="xs" variant="outline" onClick={() => decide("reject")}>
                  <T context="verb, stops a team run at an approval">Decline</T>
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={atEnd}
                onClick={() => setPlaying(!playing)}
              >
                {playing ? <PauseIcon aria-hidden /> : <PlayIcon aria-hidden />}
                {playing ? <T context="verb">Pause</T> : <T context="verb">Play</T>}
              </Button>
            )}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Next moment`}
              disabled={atEnd}
              onClick={() => {
                setPlaying(false);
                setIndex((current) => Math.min(events.length - 1, current + 1));
              }}
            >
              <ChevronRightIcon aria-hidden />
            </Button>
            <span className="flex-1 text-end text-xs tabular-nums text-muted-foreground">
              {index + 1} / {events.length}
            </span>
            <Button type="button" size="xs" variant="ghost" onClick={restart}>
              <RotateCcwIcon aria-hidden />
              <T>Change choices</T>
            </Button>
          </div>
          <ol
            className="grid min-h-0 flex-1 content-start gap-1 overflow-y-auto p-3"
            aria-label={gt`Simulation journal`}
          >
            {events.slice(0, index + 1).map((entry, position) => (
              <li key={entry.seq}>
                <button
                  type="button"
                  ref={position === index ? revealMoment : undefined}
                  aria-current={position === index ? "step" : undefined}
                  className={cn(
                    "flex w-full gap-2 rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent",
                    position === index && "bg-info/8",
                    (entry.kind === "exhausted" ||
                      entry.kind === "stuck" ||
                      entry.kind === "refused" ||
                      entry.kind === "ignored" ||
                      entry.kind === "invalid" ||
                      entry.kind === "rejected") &&
                      "text-warning-foreground",
                  )}
                  onClick={() => {
                    setPlaying(false);
                    setIndex(position);
                  }}
                >
                  <span className="w-5 shrink-0 text-end text-xs tabular-nums text-muted-foreground">
                    {position + 1}
                  </span>
                  <span className="min-w-0 flex-1 wrap-anywhere">{describe(entry)}</span>
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

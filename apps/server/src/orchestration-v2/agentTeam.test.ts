import { describe, expect, it } from "@effect/vitest";
import {
  type AgentTeam,
  GuestMessageId,
  NodeId,
  type OrchestrationV2DelegatedCompletionTaskDelivery,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ScheduledTaskId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  invokedStrategy,
  keptAgentTeam,
  lastToldAgentTeam,
  missingTeamRoles,
  refuseMemberModePick,
} from "./agentTeam.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const team: AgentTeam = {
  id: "careful",
  name: "Careful",
  members: [{ role: "review", name: "Reviewer", modelSelection, required: true }],
};
const startedAt = DateTime.makeUnsafe("2026-12-12T00:00:00.000Z");
const runId = (ordinal: number) => RunId.make(`run:${ordinal}`);
const run = (ordinal: number, fields: Partial<OrchestrationV2Run> = {}) =>
  ({
    id: runId(ordinal),
    ordinal,
    status: "completed",
    startedAt,
    userMessageId: `message:${ordinal}`,
    ...fields,
  }) as OrchestrationV2Run;
const named = { agentTeamId: team.id, agentTeam: team };
const task = (
  owner: number,
  status: OrchestrationV2Subagent["status"],
  completionDelivery?: OrchestrationV2DelegatedCompletionTaskDelivery,
) => ({
  id: NodeId.make(`task:${owner}`),
  runId: runId(owner),
  origin: "app_owned" as const,
  role: "review" as const,
  agentTeamId: team.id,
  status,
  modelSelection,
  ...(completionDelivery === undefined ? {} : { completionDelivery }),
});

describe("keptAgentTeam", () => {
  const strategy = { agentTeamStrategy: "orchestration:ship" };
  const source = run(1, { ...named, ...strategy });

  it("takes the thread's choice only for a new task", () => {
    const next = run(2, { status: "starting", startedAt: null });
    const kept = (message: object, fields: Partial<OrchestrationV2Run> = {}) =>
      keptAgentTeam({
        run: { ...next, ...fields },
        runs: [source, next],
        message: { creationSource: "web", ...message },
      });
    const followed = { ...named, ...strategy, agentTeamTaskRunId: source.id };
    expect(kept({})).toBeUndefined();
    expect(kept({}, { restartContinuationOfRunId: source.id })).toEqual(followed);
    expect(kept({}, { usageLimitContinuationOfRunId: source.id })).toEqual(followed);
    expect(kept({ creationSource: "provider" })).toEqual(followed);
    expect(
      kept({ delegatedCompletion: { parentRunId: source.id, generation: 1, taskIds: [] } }),
    ).toEqual(followed);
    // A steer that restarts the running turn leaves the run's own team in place.
    expect(kept({}, { startedAt })).toEqual({});
  });
});

describe("invokedStrategy", () => {
  const strategySkill = "orchestration:ship";
  const invoked = (change: Partial<Parameters<typeof invokedStrategy>[0]>) =>
    invokedStrategy(
      { text: "$orchestration:ship Fix it.", createdBy: "user", creationSource: "web", ...change },
      { ...team, strategySkill },
    );

  it.each(["$orchestration:ship", " \n$orchestration:ship Fix it.", "€orchestration:ship Fix it."])(
    "reads the mention that opens the user's message: %j",
    (text) => expect(invoked({ text })).toBe(strategySkill),
  );

  it.each([
    "Use $orchestration:ship here.",
    "$orchestration:ship-it Fix it.",
    "$orchestration:auto-ship then $orchestration:ship",
    "$orchestration:ship.",
    "/orchestration:ship Fix it.",
  ])("leaves every other mention alone: %j", (text) => expect(invoked({ text })).toBeUndefined());

  it("ignores text the user did not send as a message of their own", () => {
    const others: ReadonlyArray<Parameters<typeof invoked>[0]> = [
      { createdBy: "agent", creationSource: "mcp" },
      { creationSource: "server" },
      { scheduledTaskId: ScheduledTaskId.make("task:nightly") },
      {
        context: {
          version: 1,
          records: [],
          guest: { guestMessageId: GuestMessageId.make("guest:1"), name: "Sam", text: "Fix it." },
        },
      },
    ];
    expect(others.map(invoked)).toEqual(others.map(() => undefined));
  });
});

describe("lastToldAgentTeam", () => {
  it("repeats the return to Auto until a turn that carried it completes", () => {
    const next = run(3, { status: "starting", startedAt: null });
    const told = (second: Partial<OrchestrationV2Run>, commands: ReadonlyArray<string> = []) =>
      lastToldAgentTeam(next, [run(1, named), run(2, second), next], new Set(commands))
        ?.agentTeamId;
    expect(told({ status: "failed" })).toBe(team.id);
    expect(told({})).toBeUndefined();
    expect(told({}, ["message:2"])).toBe(team.id);
  });
});

describe("refuseMemberModePick", () => {
  it.effect("refuses a limited member whose option no provider snapshot describes", () =>
    Effect.gen(function* () {
      const options = [{ id: "effort", value: "high" }];
      const described = [
        {
          instanceId: modelSelection.instanceId,
          models: [],
          workspaceSnapshots: [
            { optionDescriptors: [{ id: "effort", label: "Effort", type: "boolean" }] },
          ],
        },
      ] as unknown as ReadonlyArray<ServerProvider>;
      const pick = (input: {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly runtimeMode: RuntimeMode;
        readonly held?: typeof options;
      }) =>
        refuseMemberModePick({
          member: { ...team.members[0]!, modelSelection: { ...modelSelection, options } },
          runtimeMode: input.runtimeMode,
          parent: {
            runtimeMode: input.runtimeMode,
            modelSelection: { ...modelSelection, options: input.held ?? [] },
          },
          providers: input.providers,
        });
      const limited = { runtimeMode: "auto-accept-edits", providers: [] } as const;
      expect((yield* Effect.flip(pick(limited))).code).toBe("invalid_request");
      yield* pick({ ...limited, providers: described });
      yield* pick({ ...limited, held: options });
      yield* pick({ ...limited, runtimeMode: "full-access" });
    }),
  );
});

describe("missingTeamRoles", () => {
  const ending = run(1, { ...named, status: "running" });
  const missing = (
    subagents: ReadonlyArray<ReturnType<typeof task>>,
    input: Partial<Parameters<typeof missingTeamRoles>[0]> = {},
  ) =>
    missingTeamRoles({ run: ending, runs: [ending], messages: [], ...input, subagents }).map(
      (entry) => entry.taskRunId,
    );

  it("waits for work whose result has yet to reach the lead", () => {
    expect(missing([task(1, "running")])).toEqual([]);
    expect(missing([task(1, "failed", { state: "pending", observedByRunId: null })])).toEqual([]);
    expect(missing([task(1, "failed")])).toEqual([ending.id]);
    expect(missing([task(1, "completed")])).toEqual([]);
    // Another model under the role is not the member.
    expect(
      missing([{ ...task(1, "completed"), modelSelection: { ...modelSelection, model: "other" } }]),
    ).toEqual([ending.id]);
  });

  it("settles an earlier task whose result was steered into a later one", () => {
    const earlier = run(1, named);
    const later = run(2, { ...named, status: "running" });
    const failed = task(1, "failed", { state: "claimed", observedByRunId: null });
    expect(
      missing([failed, task(2, "completed")], {
        run: later,
        runs: [earlier, later],
        messages: [
          {
            runId: later.id,
            delegatedCompletion: { parentRunId: earlier.id, generation: 1, taskIds: [failed.id] },
          },
        ],
      }),
    ).toEqual([earlier.id]);
  });
});

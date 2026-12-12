import { describe, expect, it } from "@effect/vitest";
import {
  type AgentTeam,
  NodeId,
  type OrchestrationV2DelegatedCompletionTaskDelivery,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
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
  status,
  modelSelection,
  ...(completionDelivery === undefined ? {} : { completionDelivery }),
});

describe("keptAgentTeam", () => {
  const root = { lineage: { parentThreadId: null, relationshipToParent: null } } as never;
  const source = run(1, named);

  it("takes the thread's choice only for a new task", () => {
    const next = run(2, { status: "starting", startedAt: null });
    const kept = (message: object, fields: Partial<OrchestrationV2Run> = {}, thread = root) =>
      keptAgentTeam({
        thread,
        run: { ...next, ...fields },
        runs: [source, next],
        message: { creationSource: "web", ...message },
      });
    const followed = { ...named, agentTeamTaskRunId: source.id };
    expect(kept({})).toBeUndefined();
    expect(kept({}, { restartContinuationOfRunId: source.id })).toEqual(followed);
    expect(kept({}, { usageLimitContinuationOfRunId: source.id })).toEqual(followed);
    expect(kept({ creationSource: "provider" })).toEqual(followed);
    expect(
      kept({ delegatedCompletion: { parentRunId: source.id, generation: 1, taskIds: [] } }),
    ).toEqual(followed);
    // A steer that restarts the running turn leaves the run's own team in place.
    expect(kept({}, { startedAt })).toEqual({});
    expect(kept({}, {}, { lineage: { relationshipToParent: "subagent" } } as never)).toEqual({});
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

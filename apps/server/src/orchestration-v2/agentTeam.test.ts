import { assert, describe, expect, it } from "@effect/vitest";
import { type AgentTeam, ThreadAgentTeamId } from "@t3tools/contracts/agentTeam";
import {
  CommandId,
  EventId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DelegatedCompletionTaskDelivery,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  invokedStrategy,
  keptAgentTeam,
  lastToldAgentTeam,
  missingTeamRoles,
  refuseMemberModePick,
} from "./agentTeam.ts";

const codexDriver = ProviderDriverKind.make("codex");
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

  it.each([
    "$orchestration:ship",
    " \n$orchestration:ship Fix it.",
    "€orchestration:ship Fix it.",
    "$orchestration:ship.",
  ])("reads the mention that opens the user's message: %j", (text) =>
    expect(invoked({ text })).toBe(strategySkill),
  );

  it.each([
    "Use $orchestration:ship here.",
    "$orchestration:ship-it Fix it.",
    "$orchestration:auto-ship then $orchestration:ship",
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

const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "team-tokens" },
  ProviderAdapterRegistry.layerFromAdapters([
    {
      instanceId: modelSelection.instanceId,
      driver: codexDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("sessions are not used by agent team tests"),
    } as ProviderAdapter.ProviderAdapter["Service"],
  ]),
  { runEffectWorker: false, settings: { enableAgentTeams: true } },
);

it.effect("counts a team task's tokens from its own finished turns", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:team-tokens");
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:team-tokens:create"),
      threadId,
      projectId: ProjectId.make("project:team-tokens"),
      title: "Lead",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:team-tokens:send"),
      threadId,
      messageId: MessageId.make("message:team-tokens:send"),
      text: "Delegate the review.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:team-tokens:delegate"),
      parentThreadId: threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Review the diff.",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const requested = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
    const taskId = requested.id;
    const childThreadId = requested.childThreadId!;
    const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const readTask = (id: NodeId | undefined) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ subagents }) => subagents.find((task) => task.id === id)!));
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:team-tokens:member"),
          type: "subagent.updated",
          threadId,
          runId: parentRun.id,
          nodeId: taskId,
          driver: codexDriver,
          occurredAt: now,
          payload: { ...requested, agentTeamId: ThreadAgentTeamId.make("careful") },
        },
      ],
    });

    const complete = (
      inputTokens: number,
      outputTokens: number,
    ): OrchestrationV2ProviderTurn["turnTokenUsage"] => ({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens,
      cachedInputTokens: inputTokens - 1,
      outputTokens,
      reasoningTokens: 1,
    });
    /** Ends a run; each usage given is one provider turn of its attempt. */
    const finishRun = (
      run: OrchestrationV2Run,
      usages: ReadonlyArray<OrchestrationV2ProviderTurn["turnTokenUsage"]>,
      attemptOrdinal = 1,
    ) => {
      const attemptId =
        (attemptOrdinal === 1 ? run.activeAttemptId : null) ??
        RunAttemptId.make(`attempt:${run.id}:${attemptOrdinal}`);
      const nodeId = NodeId.make(`node:${run.id}`);
      const providerThreadId = ProviderThreadId.make("provider-thread:team-tokens-child");
      const scope = { threadId: childThreadId, runId: run.id, occurredAt: now };
      return eventSink
        .write({
          commandId: CommandId.make(`command:team-tokens:${run.id}:finished`),
          events: [
            {
              ...scope,
              id: EventId.make(`event:${attemptId}`),
              type: "run-attempt.updated",
              payload: {
                id: attemptId,
                runId: run.id,
                attemptOrdinal,
                rootNodeId: nodeId,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId,
                providerTurnId: null,
                reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
            ...usages.map((turnTokenUsage, index) => ({
              ...scope,
              id: EventId.make(`event:${attemptId}:turn:${index}`),
              type: "provider-turn.updated" as const,
              payload: {
                id: ProviderTurnId.make(`turn:${attemptId}:${index}`),
                providerThreadId,
                nodeId,
                runAttemptId: attemptId,
                nativeTurnRef: null,
                ordinal: run.ordinal * 10 + index,
                model: `provider-model-${index}`,
                status: "completed" as const,
                startedAt: now,
                completedAt: now,
                tokenUsage: { usedTokens: 9_999, updatedAt: DateTime.formatIso(now) },
                ...(turnTokenUsage === undefined ? {} : { turnTokenUsage }),
              },
            })),
            {
              ...scope,
              id: EventId.make(`event:team-tokens:${run.id}:finished`),
              type: "run.updated",
              payload: {
                ...run,
                activeAttemptId: attemptId,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        })
        .pipe(Effect.andThen(orchestrator.recoverDelegatedTasks));
    };
    const sendToChild = (name: string, senderThreadId?: ThreadId) =>
      Effect.gen(function* () {
        const messageId = MessageId.make(`message:team-tokens:${name}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: senderThreadId === undefined ? "user" : "agent",
          creationSource: senderThreadId === undefined ? "web" : "mcp",
          commandId: CommandId.make(`command:team-tokens:${name}`),
          threadId: childThreadId,
          ...(senderThreadId === undefined ? {} : { senderThreadId }),
          messageId,
          text: "Check the same work again.",
          attachments: [],
          dispatchMode: {
            type: senderThreadId === undefined ? "start_immediately" : "queue_after_active",
          },
        });
        return (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
      });

    yield* finishRun(childRun, [complete(1_000, 80), complete(200, 10)]);
    const original = yield* readTask(taskId);
    assert.equal(original.status, "completed");
    assert.equal(original.executedModel, "provider-model-1");
    assert.deepEqual(original.teamTokenUsage, { inputTokens: 1_200, outputTokens: 90 });

    const followupRun = yield* sendToChild("followup");
    const continuation = yield* sendToChild("continuation", childThreadId);
    const started = yield* readTask(followupRun.delegatedTaskId);
    assert.equal(started.agentTeamId, "careful");
    assert.isUndefined(started.executedModel);
    assert.isUndefined(started.teamTokenUsage, "a new task starts without the last one's count");
    yield* finishRun(followupRun, [complete(300, 20)]);
    assert.isUndefined((yield* readTask(followupRun.delegatedTaskId)).teamTokenUsage);
    yield* finishRun(continuation, [complete(40, 5)]);
    const followup = yield* readTask(followupRun.delegatedTaskId);
    assert.equal(followup.status, "completed");
    assert.deepEqual(followup.teamTokenUsage, { inputTokens: 340, outputTokens: 25 });

    const partial = {
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 7,
      outputTokens: 7,
    } as const;
    for (const [name, usages, attemptOrdinal] of [
      ["no turn", [], 1],
      ["unreported", [undefined], 1],
      ["unreported then reported", [undefined, complete(10, 1)], 1],
      ["reported then unreported", [complete(10, 1), undefined], 1],
      ["partial", [complete(10, 1), partial], 1],
      ["restarted", [complete(10, 1)], 2],
    ] as const) {
      const run = yield* sendToChild(name);
      yield* finishRun(run, usages, attemptOrdinal);
      const task = yield* readTask(run.delegatedTaskId);
      assert.equal(task.status, "completed", name);
      assert.isUndefined(task.teamTokenUsage, name);
    }
    assert.deepEqual(yield* readTask(taskId), original);
  }).pipe(Effect.provide(layerTest)),
);

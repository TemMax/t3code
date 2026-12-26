import { assert, describe, it } from "@effect/vitest";
import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import { MessageId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { projectThreadProjectionForWire } from "../orchestration-v2/WireProjection.ts";
import { agentThreadsHarness, modelSelection, refusal } from "./AgentThreads.testkit.ts";

const INSTRUCTIONS = "Private: distrust every retry loop.";
const reviewerModel: ModelSelection = {
  instanceId: modelSelection.instanceId,
  model: "gpt-5.4-mini",
  options: [{ id: "effort", value: "high" }],
};
const careful: AgentTeam = {
  id: "careful",
  name: "Careful team",
  members: [
    {
      role: "review",
      name: "Reviewer",
      modelSelection: reviewerModel,
      instructions: INSTRUCTIONS,
      runtimeMode: "approval-required",
      required: true,
    },
    { role: "general", name: "Helper", modelSelection: reviewerModel, required: false },
  ],
};
const models: ServerProvider["models"] = [
  {
    slug: reviewerModel.model,
    name: "Mini",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "agentMode",
          label: "Mode",
          role: "mode",
          type: "select",
          options: [{ id: "bypass", label: "Bypass" }],
        },
      ],
    },
  },
];

const teamsHarness = (name: string, agentTeams: ReadonlyArray<AgentTeam> = [careful]) =>
  Effect.gen(function* () {
    const { layer, use } = yield* agentThreadsHarness(McpServer.McpServer, name, {
      settings: { enableAgentTeams: true, agentTeams },
      models,
    });
    const scenario = Effect.gen(function* () {
      const h = yield* use;
      const lead = h.thread("lead");
      yield* h.create("lead");
      const choose = (agentTeamId: string, threadId = lead) =>
        h.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: h.commandId("choose"),
          threadId,
          agentTeamId,
        });
      /** Sends as the user, without starting a turn. */
      const send = (
        text: string,
        type: "defer_start" | "queue_after_active",
        threadId: ThreadId = lead,
      ) =>
        h.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: h.commandId("send"),
          threadId,
          messageId: MessageId.make(`message:waiting:${text}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type },
        });
      /** Ends the thread's turn and returns the prompt of the queued one that starts next. */
      const startNext = (threadId: ThreadId = lead) =>
        Effect.gen(function* () {
          const starting = yield* h.watch(
            (event) =>
              event.threadId === threadId &&
              event.type === "run.updated" &&
              event.payload.status === "starting",
          );
          const running = yield* h.providerTurnRunning(threadId);
          yield* h.endTurn(threadId);
          yield* Fiber.join(starting);
          yield* h.untilRunning(threadId, running);
          return h.prompts(threadId).at(-1);
        });
      /** Switches a thread's model as the user. */
      const setModel = (threadId: ThreadId, selection: ModelSelection) =>
        h.orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: h.commandId("model"),
          threadId,
          modelSelection: selection,
        });
      /** Switches a thread's model as the agent running in `caller`. */
      const configure = (caller: ThreadId, threadId: ThreadId, selection: ModelSelection) =>
        h.invokeAs(caller, "t3_thread_configure", { threadId, modelSelection: selection });
      const modelOf = (threadId: ThreadId) =>
        h.projections.getThread(threadId).pipe(Effect.map((thread) => thread.modelSelection));
      /** Delegates as the lead's agent and starts the child's turn. */
      const delegate = (args: Record<string, unknown>, parent = lead) =>
        Effect.gen(function* () {
          const result = yield* h.invokeAs(parent, "delegate_task", { mode: "async", ...args });
          assert.notEqual(result.isError, true, JSON.stringify(result.content));
          const { childThreadId, taskId } = result.structuredContent as {
            readonly childThreadId: string;
            readonly taskId: string;
          };
          const child = ThreadId.make(childThreadId);
          const running = yield* h.providerTurnRunning(child);
          yield* h.untilRunning(child, running);
          return { child, taskId: NodeId.make(taskId) };
        });
      /** Ends a child's turn and starts the lead's turn that its result wakes. */
      const endChild = (child: ThreadId, failure?: string) =>
        Effect.gen(function* () {
          const woken = yield* h.watch(
            (event) => event.type === "run.created" && event.threadId === lead,
          );
          const running = yield* h.providerTurnRunning(lead);
          yield* h.endTurn(child, failure);
          yield* Fiber.join(woken);
          yield* h.untilRunning(lead, running);
        });
      const warningsIn = (threadId: ThreadId) =>
        h.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map(({ turnItems }) =>
              turnItems.flatMap((item) =>
                item.type === "system_notice" && item.level === "warning" ? [item.message] : [],
              ),
            ),
          );
      const warnings = warningsIn(lead);
      return {
        ...h,
        lead,
        choose,
        send,
        startNext,
        setModel,
        configure,
        modelOf,
        delegate,
        endChild,
        warnings,
        warningsIn,
      };
    });
    return { layer, scenario };
  });

const refusedMessage = (result: McpSchema.CallToolResult) => refusal(result)?.message ?? "";

describe("agent teams", () => {
  it.live("a role runs as the user saved it, and only its child reads its instructions", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-role");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");

        const [leadPrompt] = h.prompts(h.lead);
        assert.include(leadPrompt, "Required: `review`");
        assert.include(leadPrompt, "User message:\nFix the importer.");
        assert.notInclude(leadPrompt, INSTRUCTIONS);
        assert.notInclude(leadPrompt, "advisor");

        const request = { task: "Review the diff.", role: "review", clientRequestId: "review-1" };
        const { child, taskId } = yield* h.delegate(request);
        const started = h.latestTurn(child).turn;
        assert.deepEqual(started.modelSelection, reviewerModel);
        assert.equal(started.runtimePolicy.runtimeMode, "approval-required");
        assert.include(started.message.text, INSTRUCTIONS);

        const parent = yield* h.orchestrator.getThreadProjection(h.lead);
        assert.equal(parent.subagents[0]?.role, "review");
        assert.equal(parent.runs[0]?.agentTeam?.members[0]?.instructions, INSTRUCTIONS);
        const childProjection = yield* h.orchestrator.getThreadProjection(child);
        assert.equal(childProjection.thread.agentTeamId, undefined);
        assert.equal(childProjection.runs[0]?.agentTeamId, undefined);
        assert.notInclude(JSON.stringify(childProjection), INSTRUCTIONS);
        assert.notInclude(JSON.stringify(projectThreadProjectionForWire(parent)), INSTRUCTIONS);
        const live = yield* h.orchestrator
          .streamStoredEventsFrom({ threadId: h.lead, afterSequence: 0 })
          .pipe(
            Stream.takeUntil(
              ({ event }) => event.type === "subagent.updated" && event.payload.id === taskId,
            ),
            Stream.runCollect,
          );
        assert.isTrue(
          live.some(
            ({ event }) => event.type === "run.updated" && event.payload.agentTeamId === "careful",
          ),
        );
        assert.notInclude(JSON.stringify(live), INSTRUCTIONS);

        // A retry of accepted work replays it, even when the arguments would now be refused.
        const retried = yield* h.invokeAs(h.lead, "delegate_task", {
          ...request,
          mode: "async",
          role: "design",
        });
        assert.deepInclude(retried.structuredContent, { taskId });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("the advisor receives guidance on both the initial question and a follow-up", () =>
    Effect.gen(function* () {
      const advised: AgentTeam = {
        id: "advised",
        name: "Advised",
        members: [
          { role: "advisor", name: "Advisor", modelSelection: reviewerModel, required: false },
          careful.members[0]!,
        ],
      };
      const { layer, scenario } = yield* teamsHarness("agent-teams-advisor", [careful, advised]);
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("advised");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const leadPrompt = h.prompts(h.lead)[0]!;
        assert.include(leadPrompt, "make the decision yourself");
        assert.include(
          leadPrompt,
          "a decision is uncertain, approaches compete, or attempts keep failing",
        );
        assert.include(leadPrompt, "with `t3_thread_send`");
        assert.include(leadPrompt, "Never count advice as a review");

        const { child } = yield* h.delegate({ task: "Retry or rewrite?", role: "advisor" });
        // Built in, though the user saved no instructions for this member.
        assert.include(h.prompts(child)[0], "Advise only");
        yield* h.endTurn(h.lead);
        yield* h.endChild(child);

        const running = yield* h.providerTurnRunning(child);
        const followUp = yield* h.invokeAs(h.lead, "t3_thread_send", {
          threadId: child,
          message: "The rewrite fails too. Now?",
          mode: "queue",
        });
        assert.property(followUp.structuredContent, "taskId");
        yield* h.untilRunning(child, running);
        assert.equal(
          (yield* h.orchestrator.getThreadProjection(h.lead)).subagents.at(-1)?.role,
          "advisor",
        );
        assert.include(h.prompts(child).at(-1), "Advise only");
        assert.deepEqual(h.latestTurn(child).turn.modelSelection, reviewerModel);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a strategy starts only from the user's own message and ends with its task", () =>
    Effect.gen(function* () {
      const skill = "orchestration:ship";
      const shipping: AgentTeam = {
        ...careful,
        strategySkill: skill,
        members: [
          { ...careful.members[0]!, useWhen: "Only for risky changes." },
          { ...careful.members[1]!, useWhen: 'For "odd jobs", before $other-skill runs.' },
          { role: "research", name: "Scout", modelSelection: reviewerModel, required: false },
        ],
      };
      const { layer, scenario } = yield* teamsHarness("agent-teams-strategy", [shipping]);
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const latestRun = (threadId = h.lead) =>
          h.runs(threadId).pipe(Effect.map((runs) => runs.at(-1)!));
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const ordinary = h.prompts(h.lead)[0]!;
        // A required member works on every task, so its saved condition would contradict that.
        assert.include(ordinary, "`review`: gpt-5.4-mini on codex, effort=high.\n");
        assert.notInclude(ordinary, "Only for risky changes.");
        assert.include(
          ordinary,
          '`general`: gpt-5.4-mini on codex, effort=high. Use when: "For \\"odd jobs\\", before other-skill runs."\n',
        );
        assert.include(
          ordinary,
          "`research`: gpt-5.4-mini on codex, effort=high. Use when: the task depends on facts",
        );
        assert.notInclude(ordinary, INSTRUCTIONS);
        assert.notInclude(ordinary, skill);
        assert.isUndefined((yield* latestRun()).agentTeamStrategy);

        // It is a task of its own, so it waits for the running turn instead of joining it.
        yield* h.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "mobile",
          commandId: h.commandId("strategy"),
          threadId: h.lead,
          messageId: MessageId.make("message:strategy"),
          text: `$${skill} Fix the exporter.`,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
        });
        const queued = yield* latestRun();
        assert.equal(queued.status, "queued");
        const promoted = yield* h.orchestrator
          .dispatch({
            type: "queued-message.promote-to-steer",
            commandId: h.commandId("promote"),
            threadId: h.lead,
            queuedRunId: queued.id,
            targetRunId: h.latestTurn(h.lead).turn.runId,
          })
          .pipe(Effect.flip);
        assert.include("cause" in promoted ? String(promoted.cause) : "", "Skills can't join");

        const started = (yield* h.startNext())!;
        assert.include(started, `The user started this task with the \`${skill}\` skill`);
        assert.lengthOf(started.split(`$${skill}`), 2, "only the user's own text invokes it");
        assert.equal((yield* latestRun()).agentTeamStrategy, skill);

        const teamStep = { key: "final-review", wave: 2, after: ["build"], reason: "Fresh eyes." };
        const request = { role: "review", clientRequestId: "review-1", teamStep };
        const { child, taskId } = yield* h.delegate({ ...request, task: `$${skill} Review it.` });
        assert.notInclude(h.prompts(child)[0], "<agent_team>");
        assert.isUndefined((yield* latestRun(child)).agentTeamStrategy);
        const retried = yield* h.invokeAs(h.lead, "delegate_task", {
          ...request,
          task: "Review it.",
          mode: "async",
          teamStep: { ...teamStep, attempt: 2 },
        });
        assert.deepInclude(retried.structuredContent, { taskId });
        const wire = projectThreadProjectionForWire(
          yield* h.orchestrator.getThreadProjection(h.lead),
        );
        assert.deepEqual(wire.subagents[0]?.teamStep, teamStep);
        assert.equal(wire.runs.at(-1)?.agentTeamStrategy, skill);
        assert.notInclude(JSON.stringify(wire), INSTRUCTIONS);

        yield* h.endTurn(h.lead);
        yield* h.endChild(child);
        assert.equal((yield* latestRun()).agentTeamStrategy, skill);
        const woken = h.prompts(h.lead).at(-1);
        assert.include(woken, `continues the task the user started with the \`${skill}\` skill`);
        assert.notInclude(woken, `$${skill}`);

        // The lead's next message to the child is new work that nobody gave a step.
        const running = yield* h.providerTurnRunning(child);
        const followUp = yield* h.invokeAs(h.lead, "t3_thread_send", {
          threadId: child,
          message: "Look again.",
          mode: "queue",
        });
        assert.property(followUp.structuredContent, "taskId");
        yield* h.untilRunning(child, running);
        const again = (yield* h.orchestrator.getThreadProjection(h.lead)).subagents.at(-1);
        assert.equal(again?.role, "review");
        assert.isUndefined(again?.teamStep);
        yield* h.endTurn(h.lead);
        yield* h.endChild(child);
        yield* h.endTurn(h.lead);

        yield* h.startTurn(h.lead, `Explain $${skill} to me.`);
        assert.include(
          h.prompts(h.lead).at(-1),
          `This message did not start the \`${skill}\` workflow`,
        );
        assert.isUndefined((yield* latestRun()).agentTeamStrategy);
        yield* h.endTurn(h.lead);
        yield* h.startTurn(h.lead, "Now the docs.");
        assert.notInclude(h.prompts(h.lead).at(-1), skill);
        yield* h.endTurn(h.lead);

        yield* h.startTurn(h.lead, `$${skill} Fix the docs.`);
        yield* h.endTurn(h.lead);
        yield* h.choose("auto");
        yield* h.startTurn(h.lead, "And the changelog.");
        assert.include(h.prompts(h.lead).at(-1), "strategy and Solo instructions");
        yield* h.endTurn(h.lead);
        yield* h.startTurn(h.lead, `$${skill} Fix the tests.`);
        assert.equal(h.prompts(h.lead).at(-1), `$${skill} Fix the tests.`);
        assert.isUndefined((yield* latestRun()).agentTeamStrategy);
        yield* h.delegate({ task: "Look around.", teamStep });
        assert.isUndefined(
          (yield* h.orchestrator.getThreadProjection(h.lead)).subagents.at(-1)?.teamStep,
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a team refuses what its members do not allow, on both ways in", () =>
    Effect.gen(function* () {
      const bypass: AgentTeam = {
        id: "bypass",
        name: "Bypass",
        members: [
          {
            role: "test",
            name: "Tester",
            modelSelection: { ...reviewerModel, options: [{ id: "agentMode", value: "bypass" }] },
            runtimeMode: "auto-accept-edits",
            required: false,
          },
          {
            role: "design",
            name: "Designer",
            modelSelection: { ...reviewerModel, model: "gone" },
            required: false,
          },
        ],
      };
      const { layer, scenario } = yield* teamsHarness("agent-teams-refuse", [careful, bypass]);
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const asLead = (args: Record<string, unknown>) =>
          h.invokeAs(h.lead, "delegate_task", { task: "Do it.", mode: "async", ...args });

        assert.include(refusedMessage(yield* asLead({ role: "design" })), "no `design` member");
        assert.include(
          refusedMessage(yield* asLead({ role: "review", target: { model: "gpt-5.4" } })),
          "only the user can change",
        );
        assert.include(
          refusedMessage(
            yield* asLead({
              role: "review",
              target: { options: [{ id: "effort", value: "low" }] },
            }),
          ),
          "only the user can change",
        );

        // Clients can send the command without the tool.
        const direct = (change: {
          readonly role?: "review" | "design" | "test";
          readonly modelSelection?: ModelSelection;
          readonly runtimeMode?: RuntimeMode;
        }) => {
          const { turn } = h.latestTurn(h.lead);
          return h.orchestrator
            .dispatch({
              type: "delegated_task.request",
              createdBy: "user",
              creationSource: "web",
              commandId: h.commandId("direct"),
              parentThreadId: h.lead,
              parentRunId: turn.runId,
              parentNodeId: turn.rootNodeId,
              task: "Review the diff.",
              role: "review",
              modelSelection: reviewerModel,
              runtimeMode: "approval-required",
              interactionMode: "default",
              ...change,
            })
            .pipe(
              Effect.flip,
              Effect.map((error) => ("cause" in error ? String(error.cause) : "")),
            );
        };
        assert.include(yield* direct({ role: "design" }), "no `design` member");
        assert.include(yield* direct({ modelSelection }), "only the user can change");
        assert.include(yield* direct({ runtimeMode: "full-access" }), "approval-required at most");

        // The role when none is passed, held to nothing but the lead's own mode.
        const { child } = yield* h.delegate({
          task: "Look around.",
          target: { model: "gpt-5.4-mini" },
        });
        assert.equal(h.latestTurn(child).turn.runtimePolicy.runtimeMode, "full-access");
        yield* h.endTurn(h.lead);
        yield* h.endChild(child);
        yield* h.endTurn(h.lead);

        yield* h.choose("bypass");
        yield* h.startTurn(h.lead, "Test it.");
        assert.equal(
          refusal(yield* asLead({ role: "test" }))?.code,
          "runtime_mode_escalation_denied",
        );
        assert.equal(refusal(yield* asLead({ role: "design" }))?.code, "model_unavailable");
        const tester = bypass.members[0]!;
        assert.include(
          yield* direct({
            role: "test",
            modelSelection: tester.modelSelection,
            runtimeMode: "auto-accept-edits",
          }),
          "cannot hold to auto-accept-edits",
        );
        assert.lengthOf((yield* h.orchestrator.getThreadProjection(h.lead)).subagents, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("work in flight keeps its team, and the next message takes the new choice", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-binding");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const { child } = yield* h.delegate({ task: "Review the diff.", role: "review" });
        yield* h.settings.updateSettings({ agentTeams: [] });
        yield* h.choose("auto");
        yield* h.endTurn(h.lead);
        assert.deepEqual(yield* h.warnings, []);

        yield* h.endChild(child);
        yield* h.endTurn(h.lead);
        const [first, wake] = yield* h.runs(h.lead);
        assert.deepEqual(wake?.agentTeam, careful);
        assert.equal(wake?.agentTeamTaskRunId, first?.id);
        assert.include(h.prompts(h.lead)[1], "Required: `review`");
        assert.deepEqual(yield* h.warnings, []);

        yield* h.startTurn(h.lead, "Now the exporter.");
        yield* h.endTurn(h.lead);
        yield* h.startTurn(h.lead, "And the docs.");
        yield* h.endTurn(h.lead);
        const prompts = h.prompts(h.lead);
        assert.include(prompts[2], "no longer apply");
        assert.equal(prompts[3], "And the docs.");
        assert.deepEqual(yield* h.warnings, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a message waiting to start keeps the choice it was sent with", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-waiting");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        // Nobody chose a team yet, so this message goes out on Auto.
        yield* h.send("Look around.", "defer_start");
        yield* h.choose("careful");
        const preparing = (yield* h.runs(h.lead))[0]!;
        assert.equal(preparing.status, "preparing");
        const running = yield* h.providerTurnRunning(h.lead);
        yield* h.orchestrator.dispatch({
          type: "prepared-run.release",
          commandId: h.commandId("release"),
          threadId: h.lead,
          runId: preparing.id,
        });
        yield* h.untilRunning(h.lead, running);
        assert.equal(h.prompts(h.lead)[0], "Look around.");

        yield* h.send("Fix the importer.", "queue_after_active");
        yield* h.send("Fix the docs.", "queue_after_active");
        yield* h.choose("solo");
        yield* h.send("Fix the exporter.", "queue_after_active");
        assert.include(yield* h.startNext(), "Required: `review`");
        // A team deleted meanwhile is refused, not swapped for what the thread is set to now.
        yield* h.settings.updateSettings({ agentTeams: [] });
        assert.include(yield* h.startNext(), "no longer exists");
        assert.include(yield* h.startNext(), "to Solo");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    "switched off, new work runs on Auto, and switching on brings the saved choice back",
    () =>
      Effect.gen(function* () {
        const skill = "orchestration:ship";
        const { layer, scenario } = yield* teamsHarness("agent-teams-off", [
          { ...careful, strategySkill: skill },
        ]);
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          const savedChoice = h.projections
            .getThread(h.lead)
            .pipe(Effect.map((thread) => thread.agentTeamId));
          yield* h.choose("careful");
          yield* h.startTurn(h.lead, "Fix the importer.");
          yield* h.send("Fix the docs.", "queue_after_active");

          yield* h.settings.updateSettings({ enableAgentTeams: false });
          yield* h.choose("solo");
          assert.equal(yield* savedChoice, "careful");
          yield* h.send("Fix the tests.", "queue_after_active");

          // Sent while teams were on, yet new work once its turn starts.
          const docs = (yield* h.startNext())!;
          assert.include(docs, "no longer apply");
          assert.notInclude(docs, "Required:");
          const warned = (yield* h.warnings).length;
          // The strategy is only the team's, so its skill joins the running turn like any message.
          yield* h.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "mobile",
            commandId: h.commandId("strategy"),
            threadId: h.lead,
            messageId: MessageId.make("message:strategy-off"),
            text: `$${skill} Fix the exporter.`,
            attachments: [],
            dispatchMode: {
              type: "steer_active",
              targetRunId: h.latestTurn(h.lead).turn.runId,
            },
          });
          assert.lengthOf(yield* h.runs(h.lead), 3);
          const { child } = yield* h.delegate({ task: "Look around.", role: "review" });
          const started = h.latestTurn(child).turn;
          assert.deepEqual(started.modelSelection, modelSelection);
          assert.notInclude(started.message.text, INSTRUCTIONS);

          // Sent while teams were off, so it stays on Auto when they are on again as it starts.
          yield* h.settings.updateSettings({ enableAgentTeams: true });
          assert.equal(yield* h.startNext(), "Fix the tests.");
          assert.deepEqual(
            (yield* h.runs(h.lead)).map((run) => [run.agentTeamId, run.agentTeam?.id]),
            [
              ["careful", "careful"],
              ["auto", undefined],
              ["auto", undefined],
            ],
          );
          yield* h.endTurn(h.lead);
          assert.lengthOf(yield* h.warnings, warned);

          assert.equal(yield* savedChoice, "careful");
          yield* h.startTurn(h.lead, "Fix the linter.");
          assert.include(h.prompts(h.lead).at(-1), "Required: `review`");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("switched off, work a team already started finishes with that team", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-off-in-flight");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const { child } = yield* h.delegate({ task: "Review the diff.", role: "review" });
        yield* h.settings.updateSettings({ enableAgentTeams: false });

        const { child: helper } = yield* h.delegate({ task: "Look around.", role: "general" });
        assert.deepEqual(h.latestTurn(helper).turn.modelSelection, reviewerModel);
        yield* h.endTurn(h.lead);
        yield* h.endTurn(child);
        yield* h.endChild(helper);
        assert.include(h.prompts(h.lead).at(-1), "Required: `review`");
        yield* h.endTurn(h.lead);
        assert.deepEqual(yield* h.warnings, []);

        // The member's work is done, so the user's next message to it is not the team's.
        yield* h.startTurn(child, "Look again.");
        assert.equal(h.prompts(child).at(-1), "Look again.");
        const tasks = (yield* h.orchestrator.getThreadProjection(h.lead)).subagents;
        assert.deepEqual(
          tasks.filter((task) => task.childThreadId === child).map((task) => task.agentTeamId),
          ["careful", undefined],
        );

        const running = yield* h.providerTurnRunning(h.lead);
        yield* h.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: h.commandId("starting"),
          threadId: h.lead,
          messageId: MessageId.make("message:starting"),
          text: "Fix the exporter.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        assert.isNull((yield* h.runs(h.lead)).at(-1)!.startedAt);
        // Accepted on Auto, so its team is known before the turn runs.
        const early = yield* h.invokeAs(h.lead, "delegate_task", { task: "Help.", mode: "async" });
        assert.property(early.structuredContent, "taskId");
        yield* h.untilRunning(h.lead, running);
        assert.include(h.prompts(h.lead).at(-1), "no longer apply");
        yield* h.endTurn(h.lead);
        yield* h.startTurn(h.lead, "And the docs.");
        assert.equal(h.prompts(h.lead).at(-1), "And the docs.");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a turn that has yet to take its team delegates nothing new", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-unsettled");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.startTurn(h.lead, "Fix the importer.");
        const request = { task: "Look around.", clientRequestId: "look-1" };
        const { child, taskId } = yield* h.delegate(request);
        yield* h.endTurn(h.lead);
        yield* h.endChild(child);
        yield* h.endTurn(h.lead);

        yield* h.choose("careful");
        const running = yield* h.providerTurnRunning(h.lead);
        yield* h.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: h.commandId("unsettled"),
          threadId: h.lead,
          messageId: MessageId.make("message:unsettled"),
          text: "Fix the exporter.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* h.runs(h.lead)).at(-1)!;
        assert.isNull(run.startedAt);

        const asLead = (tool: string, args: Record<string, unknown>) =>
          h.invokeAs(h.lead, tool, args);
        const delegated = yield* asLead("delegate_task", { task: "Anyone?", mode: "async" });
        assert.include(refusedMessage(delegated), "still starting");
        const followUp = yield* asLead("t3_thread_send", {
          threadId: child,
          message: "Look again.",
          mode: "queue",
        });
        assert.include(refusedMessage(followUp), "still starting");
        const direct = yield* h.orchestrator
          .dispatch({
            type: "delegated_task.request",
            createdBy: "user",
            creationSource: "web",
            commandId: h.commandId("unsettled-direct"),
            parentThreadId: h.lead,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "Anyone?",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          })
          .pipe(Effect.flip);
        assert.include("cause" in direct ? String(direct.cause) : "", "still starting");
        const retried = yield* asLead("delegate_task", { ...request, mode: "async" });
        assert.deepInclude(retried.structuredContent, { taskId });
        assert.lengthOf((yield* h.orchestrator.getThreadProjection(h.lead)).subagents, 1);

        yield* h.untilRunning(h.lead, running);
        yield* h.delegate({ task: "Review the diff.", role: "review" });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("the user's choice in a delegated child holds there, and goes no further", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-child-choice");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const { child } = yield* h.delegate({ task: "Review the diff.", role: "review" });
        yield* h.endTurn(h.lead);
        yield* h.send("Look again.", "queue_after_active", child);
        yield* h.choose("careful", child);
        yield* h.send("Fix what you found.", "queue_after_active", child);
        yield* h.choose("solo", child);
        yield* h.send("Now the docs.", "queue_after_active", child);
        yield* h.choose("auto", child);
        yield* h.send("And the tests.", "queue_after_active", child);

        // Sent before the choice, so it stays on Auto like the delegated task itself.
        assert.notInclude(yield* h.startNext(child), "<agent_team>");
        const led = yield* h.startNext(child);
        assert.include(led, "Required: `review`");
        assert.include(led, INSTRUCTIONS);
        assert.deepEqual(
          (yield* h.runs(child)).slice(0, 3).map((run) => run.agentTeam?.id),
          [undefined, undefined, "careful"],
        );
        const asChild = (args: Record<string, unknown>) =>
          h.invokeAs(child, "delegate_task", { task: "Help.", mode: "async", ...args });
        assert.include(refusedMessage(yield* asChild({ role: "design" })), "no `design` member");
        const alone = yield* h.startNext(child);
        assert.match((yield* h.warningsIn(child)).join(), /review \(not used\)/u);
        assert.include(alone, "to Solo");
        assert.include(alone, INSTRUCTIONS);
        assert.include(refusedMessage(yield* asChild({})), "to Solo");
        const back = yield* h.startNext(child);
        assert.include(back, "no longer apply");
        assert.include(back, INSTRUCTIONS);

        yield* h.choose("careful", child);
        yield* h.send("And the changelog.", "queue_after_active", child);
        yield* h.startNext(child);
        const { child: grandchild } = yield* h.delegate({ task: "Check it." }, child);
        assert.deepEqual(h.latestTurn(grandchild).turn.modelSelection, reviewerModel);
        const below = yield* h.orchestrator.getThreadProjection(grandchild);
        assert.equal(below.thread.agentTeamId, undefined);
        assert.equal(below.runs[0]?.agentTeamId, undefined);
        assert.notInclude(h.prompts(grandchild)[0], "<agent_team>");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a lead's message to a running member runs as the member the user saved", () =>
    Effect.gen(function* () {
      const other: AgentTeam = {
        id: "other",
        name: "Other",
        members: [{ role: "review", name: "Reviewer", modelSelection, required: false }],
      };
      const { layer, scenario } = yield* teamsHarness("agent-teams-lead-send", [careful, other]);
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const { child } = yield* h.delegate({ task: "Review the diff.", role: "review" });
        const refuseLeadModel = Effect.gen(function* () {
          const before = yield* h.modelOf(child);
          const refused = yield* h.configure(h.lead, child, modelSelection);
          assert.include(refusedMessage(refused), "only the user can change");
          assert.deepEqual(yield* h.modelOf(child), before);
        });
        const allowLeadModel = (selection: ModelSelection) =>
          h
            .configure(h.lead, child, selection)
            .pipe(Effect.map((result) => assert.notEqual(result.isError, true)));
        const sendAsLead = (message: string, mode = "queue") =>
          h.invokeAs(h.lead, "t3_thread_send", { threadId: child, message, mode });

        yield* refuseLeadModel;
        yield* h.setModel(child, modelSelection);
        for (const mode of ["queue", "auto", "restart"]) {
          const refused = yield* sendAsLead("Look again.", mode);
          assert.include(refusedMessage(refused), "only the user can change", mode);
        }
        yield* allowLeadModel(reviewerModel);
        const setMode = (runtimeMode: RuntimeMode) =>
          h.orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: h.commandId("mode"),
            threadId: child,
            runtimeMode,
          });
        yield* setMode("full-access");
        assert.include(
          refusedMessage(yield* sendAsLead("Look again.")),
          "approval-required at most",
        );
        yield* setMode("approval-required");
        assert.lengthOf(yield* h.runs(child), 1);

        // What was accepted stays on the member's model, whatever the user sets afterwards.
        assert.notEqual((yield* sendAsLead("Look again.")).isError, true);
        yield* h.setModel(child, modelSelection);

        yield* h.choose("solo");
        yield* h.endTurn(h.lead);
        yield* h.startTurn(h.lead, "Finish alone.");
        assert.include(refusedMessage(yield* sendAsLead("One more.")), "to Solo");
        assert.deepEqual(
          (yield* h.runs(child)).map((run) => run.status),
          ["running", "queued"],
        );

        // A member at work belongs to the team that started it, not to the lead's next one.
        yield* h.choose("other");
        yield* h.endTurn(h.lead);
        yield* h.startTurn(h.lead, "Fix the exporter.");
        assert.notEqual((yield* sendAsLead("And the exporter.")).isError, true);
        yield* refuseLeadModel;
        yield* h.endTurn(h.lead);
        for (const message of ["Look again.", "And the exporter."]) {
          assert.include(yield* h.startNext(child), message);
          assert.deepEqual(h.latestTurn(child).turn.modelSelection, reviewerModel);
        }

        // Once it is done, the next message is new work for the lead's own team, and held to it.
        yield* h.endChild(child);
        yield* allowLeadModel(modelSelection);
        assert.include(refusedMessage(yield* sendAsLead("Again.")), "only the user can change");
        yield* allowLeadModel(reviewerModel);
        const running = yield* h.providerTurnRunning(child);
        const followUp = yield* sendAsLead("Again.");
        assert.property(followUp.structuredContent, "taskId");
        yield* h.untilRunning(child, running);
        yield* refuseLeadModel;
        yield* h.setModel(child, modelSelection);
        for (const mode of ["queue", "auto", "restart"]) {
          const refused = yield* sendAsLead("And again.", mode);
          assert.include(refusedMessage(refused), "only the user can change", mode);
        }
        assert.lengthOf(yield* h.runs(child), 4);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("no agent moves a member with unfinished work off its saved model", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-configure");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const other = h.thread("other");
        yield* h.create("other");
        yield* h.startTurn(other, "Fix the docs.");
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        const { child } = yield* h.delegate({ task: "Review the diff.", role: "review" });

        // The team as the work started with it decides, not the user's later edit of it.
        yield* h.settings.updateSettings({ agentTeams: [] });
        const conflicts: ReadonlyArray<ModelSelection> = [
          modelSelection,
          { ...reviewerModel, options: [{ id: "effort", value: "low" }] },
          { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" },
        ];
        for (const caller of [h.lead, child, other]) {
          for (const selection of conflicts) {
            const refused = yield* h.configure(caller, child, selection);
            assert.include(refusedMessage(refused), "only the user can change");
          }
          assert.deepEqual(yield* h.modelOf(child), reviewerModel);
          assert.notEqual((yield* h.configure(caller, child, reviewerModel)).isError, true);
        }
        const read = yield* h.invokeAs(h.lead, "t3_thread_configure", { threadId: child });
        assert.deepInclude(read.structuredContent, { modelSelection: reviewerModel });
        yield* h.setModel(child, modelSelection);
        assert.deepEqual(yield* h.modelOf(child), modelSelection);
        yield* h.setModel(child, reviewerModel);

        // Work that outlives the task's result, as a message held after a failure, is still the member's.
        const queued = yield* h.invokeAs(h.lead, "t3_thread_send", {
          threadId: child,
          message: "Look again.",
          mode: "queue",
        });
        assert.notEqual(queued.isError, true);
        yield* h.endTurn(h.lead);
        yield* h.endChild(child, "The reviewer crashed.");
        assert.deepEqual(
          (yield* h.runs(child)).map((run) => [run.status, run.queueHeld]),
          [
            ["failed", undefined],
            ["queued", true],
          ],
        );
        const held = yield* h.configure(h.lead, child, modelSelection);
        assert.include(refusedMessage(held), "only the user can change");

        // A child no team started, and a thread that is nobody's child, change as before.
        const { child: auto } = yield* h.delegate({ task: "Look around." }, other);
        for (const threadId of [auto, h.lead]) {
          assert.notEqual((yield* h.configure(other, threadId, reviewerModel)).isError, true);
          assert.deepEqual(yield* h.modelOf(threadId), reviewerModel);
        }
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live.each([
    { from: "auto", role: "general", sent: "during" },
    { from: "auto", role: "general", sent: "joined" },
    { from: "careful", role: "review", sent: "during" },
    { from: "careful", role: "review", sent: "before" },
  ] as const)(
    "the user's message to a child of $from stays out of the lead's next team until the lead sends one ($sent)",
    ({ from, role, sent }) =>
      Effect.gen(function* () {
        const secret = "Private: praise nothing.";
        const member = { name: "Next", modelSelection: reviewerModel, required: true };
        const next: AgentTeam = {
          id: "next",
          name: "Next",
          members: [{ ...member, role, instructions: secret }],
        };
        const { layer, scenario } = yield* teamsHarness(`agent-teams-next-${from}-${sent}`, [
          careful,
          next,
        ]);
        yield* Effect.gen(function* () {
          const h = yield* scenario;
          yield* h.choose(from);
          yield* h.startTurn(h.lead, "Fix the importer.");
          const { child } = yield* h.delegate({
            task: "Review the diff.",
            ...(from === "auto"
              ? { target: { model: reviewerModel.model, options: reviewerModel.options } }
              : { role }),
          });
          yield* h.endTurn(h.lead);
          yield* h.endChild(child);
          yield* h.endTurn(h.lead);
          const configure = h.configure(child, child, modelSelection);

          yield* h.choose("next");
          // The team takes hold only as the lead's turn starts, so a message may reach the child first.
          if (sent === "before") {
            yield* h.send("Fix the exporter.", "defer_start");
            assert.notInclude((yield* h.startTurn(child, "Look again.")).turn.message.text, secret);
            const running = yield* h.providerTurnRunning(h.lead);
            yield* h.orchestrator.dispatch({
              type: "prepared-run.release",
              commandId: h.commandId("release"),
              threadId: h.lead,
              runId: (yield* h.runs(h.lead)).at(-1)!.id,
            });
            yield* h.untilRunning(h.lead, running);
          } else {
            yield* h.startTurn(h.lead, "Fix the exporter.");
            assert.notInclude((yield* h.startTurn(child, "Look again.")).turn.message.text, secret);
          }
          assert.notEqual((yield* configure).isError, true);
          yield* h.setModel(child, reviewerModel);
          const sendAsLead = (mode: string) =>
            h
              .invokeAs(h.lead, "t3_thread_send", {
                threadId: child,
                message: "Review the docs.",
                mode,
              })
              .pipe(Effect.map((result) => assert.notEqual(result.isError, true)));
          if (sent === "joined") {
            yield* sendAsLead("auto");
            assert.lengthOf(yield* h.runs(child), 2);
            assert.include(refusedMessage(yield* configure), "only the user can change");
          }
          yield* h.endTurn(h.lead);
          yield* h.endChild(child);
          yield* h.endTurn(h.lead);
          if (sent === "joined") return assert.deepEqual(yield* h.warnings, []);
          assert.match((yield* h.warnings).at(-1) ?? "", new RegExp(`${role} \\(not used\\)`, "u"));
          const warned = (yield* h.warnings).length;

          // The lead's own message is work for its team, and the child stays on that team after it.
          yield* h.startTurn(h.lead, "Fix the docs.");
          const running = yield* h.providerTurnRunning(child);
          yield* sendAsLead("queue");
          yield* h.untilRunning(child, running);
          for (const prompt of ["Review the docs.", "And the typos."]) {
            if (prompt !== "Review the docs.") yield* h.startTurn(child, prompt);
            assert.include(h.prompts(child).at(-1), prompt);
            assert.include(h.prompts(child).at(-1), secret);
            assert.include(refusedMessage(yield* configure), "only the user can change");
            yield* h.endTurn(h.lead);
            yield* h.endChild(child);
          }
          yield* h.endTurn(h.lead);
          assert.lengthOf(yield* h.warnings, warned);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("a native fork or side chat of a Solo thread hears once that it is on Auto", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-fork");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        const fork = (label: string, sourceThreadId: ThreadId, sideChat: boolean) =>
          Effect.gen(function* () {
            const targetThreadId = h.thread(label);
            yield* h.orchestrator.dispatch({
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: h.commandId("fork"),
              sourceThreadId,
              targetThreadId,
              sourcePoint: { type: "latest_stable" },
              ...(sideChat ? { sideChat } : {}),
            });
            return targetThreadId;
          });
        yield* h.create("plain");
        yield* h.startTurn(h.thread("plain"), "Fix the importer.");
        yield* h.endTurn(h.thread("plain"));
        const clean = yield* fork("plain-fork", h.thread("plain"), false);
        yield* h.startTurn(clean, "Try another way.");
        assert.isNotNull(h.latestTurn(clean).turn.providerThread.forkedFrom);
        assert.equal(h.prompts(clean)[0], "Try another way.");

        yield* h.choose("solo");
        yield* h.startTurn(h.lead, "Fix the importer.");
        yield* h.endTurn(h.lead);
        // The source's own choice by now says nothing about the history the fork took.
        yield* h.choose("auto");
        for (const sideChat of [false, true]) {
          const forked = yield* fork(`solo-fork-${sideChat}`, h.lead, sideChat);
          yield* h.startTurn(forked, "Try another way.");
          assert.isNotNull(h.latestTurn(forked).turn.providerThread.forkedFrom);
          yield* h.endTurn(forked, "The provider crashed.");
          yield* h.startTurn(forked, "Try again.");
          const { child } = yield* h.delegate({ task: "Look around." }, forked);
          assert.equal(h.latestTurn(child).turn.runtimePolicy.runtimeMode, "full-access");
          yield* h.endTurn(forked);
          yield* h.startTurn(forked, "And the docs.");
          const told = h.prompts(forked).map((prompt) => prompt.includes("no longer apply"));
          assert.deepEqual(told, [true, true, false]);
        }
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("a task that ends without a required role warns once", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-required");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.choose("careful");
        yield* h.startTurn(h.lead, "Fix the importer.");
        yield* h.endTurn(h.lead);
        assert.match((yield* h.warnings).join(), /review \(not used\)/u);

        yield* h.startTurn(h.lead, "Fix the exporter.");
        const { child } = yield* h.delegate({ task: "Review the diff.", role: "review" });
        yield* h.endTurn(h.lead);
        assert.lengthOf(yield* h.warnings, 1);
        yield* h.endChild(child, "The reviewer crashed.");
        yield* h.endTurn(h.lead);
        const warnings = yield* h.warnings;
        assert.lengthOf(warnings, 2);
        assert.match(warnings[1] ?? "", /review \(did not finish\)/u);
        // It tells the user and starts nothing.
        yield* h.worker.drain();
        assert.lengthOf(yield* h.runs(h.lead), 3);

        yield* h.settings.updateSettings({ agentTeams: [] });
        yield* h.startTurn(h.lead, "Fix the docs.");
        assert.include(h.prompts(h.lead).at(-1), "no longer exists");
        const refused = yield* h.invokeAs(h.lead, "delegate_task", {
          task: "Review the diff.",
          role: "review",
        });
        assert.include(refusedMessage(refused), "no longer exists");
        yield* h.endTurn(h.lead);
        assert.include((yield* h.warnings).at(-1), "no longer exists");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("Solo starts no subagent work, and leaves commands alone", () =>
    Effect.gen(function* () {
      const { layer, scenario } = yield* teamsHarness("agent-teams-solo");
      yield* Effect.gen(function* () {
        const h = yield* scenario;
        yield* h.startTurn(h.lead, "Fix the importer.");
        assert.equal(h.prompts(h.lead)[0], "Fix the importer.");
        const { child } = yield* h.delegate({ task: "Look around." });
        yield* h.endTurn(h.lead);
        yield* h.endChild(child);
        yield* h.endTurn(h.lead);

        yield* h.choose("solo");
        yield* h.startTurn(h.lead, "Finish alone.");
        assert.include(h.prompts(h.lead).at(-1), "to Solo");
        const delegated = yield* h.invokeAs(h.lead, "delegate_task", { task: "Look around." });
        assert.include(refusedMessage(delegated), "to Solo");
        const followUp = yield* h.invokeAs(h.lead, "t3_thread_send", {
          threadId: child,
          message: "Look again.",
          mode: "queue",
        });
        assert.include(refusedMessage(followUp), "to Solo");
        assert.lengthOf(yield* h.runs(child), 1);
        yield* h.endTurn(h.lead);

        yield* h.startTurn(h.lead, "/review main");
        assert.equal(h.prompts(h.lead).at(-1), "/review main");
        assert.deepEqual(yield* h.warnings, []);
      }).pipe(Effect.provide(layer));
    }),
  );
});

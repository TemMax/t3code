import {
  AGENT_TEAM_AUTO,
  AGENT_TEAM_SOLO,
  type AgentTeam,
  type AgentTeamMember,
  type OrchestratorMcpTaskRole,
} from "@t3tools/contracts/agentTeam";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import {
  providerOptionDescriptors,
  refuseAgentModePick,
  runtimeModeRank,
} from "../mcp/delegatedTaskModes.ts";

export type RunAgentTeam = Pick<
  OrchestrationV2Run,
  "agentTeamId" | "agentTeam" | "agentTeamTaskRunId" | "agentTeamStrategy"
>;

const isAuto = (run: RunAgentTeam) =>
  run.agentTeamId === undefined || run.agentTeamId === AGENT_TEAM_AUTO;

export const usesNamedTeam = (run: RunAgentTeam) =>
  !isAuto(run) && run.agentTeamId !== AGENT_TEAM_SOLO;

/** The run that took the task `run` works on. */
const teamTaskRunId = (run: OrchestrationV2Run): RunId => run.agentTeamTaskRunId ?? run.id;

type SentMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "text"
  | "context"
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
  | "notification"
>;

/** Sent by the user from a client, not by an agent, a guest, a schedule or T3 Code itself. */
const isUsersOwnMessage = (message: SentMessage) =>
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.notification === undefined &&
  message.context?.guest === undefined;

/**
 * The team's strategy skill, when the user's own message opens with it. The provider loads the
 * skill from that mention; a strategy only saved on the team starts nothing.
 */
export function invokedStrategy(
  message: SentMessage,
  team: AgentTeam | undefined,
): string | undefined {
  if (team?.strategySkill === undefined || !isUsersOwnMessage(message)) return undefined;
  const mention = message.text.trimStart().matchAll(SKILL_MENTION_PATTERN).next().value;
  return mention?.index === 0 && mention[2] === team.strategySkill ? team.strategySkill : undefined;
}

/**
 * What the message was sent with, as its turn starts: the team itself, so a later edit leaves the
 * turn alone. With agent teams off, every new turn is on Auto.
 */
export function chosenAgentTeam(
  agentTeamId: string,
  settings: Pick<ServerSettings, "enableAgentTeams" | "agentTeams">,
  message: SentMessage,
): RunAgentTeam {
  if (!settings.enableAgentTeams) return { agentTeamId: AGENT_TEAM_AUTO };
  const agentTeam = settings.agentTeams.find((team) => team.id === agentTeamId);
  return { agentTeamId, agentTeam, agentTeamStrategy: invokedStrategy(message, agentTeam) };
}

type Continuation = Pick<
  OrchestrationV2Run,
  "restartContinuationOfRunId" | "usageLimitContinuationOfRunId" | "manualContinuationOfRunId"
>;
type ContinuationMessage = Pick<
  OrchestrationV2ConversationMessage,
  "creationSource" | "delegatedCompletion" | "notification"
>;

export const followedRunId = (run: Continuation, message: ContinuationMessage) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId ??
  message.delegatedCompletion?.parentRunId;

const isWake = (message: ContinuationMessage) =>
  message.notification !== undefined || message.creationSource === "provider";

/** Whether the message goes on with earlier work, whose team its turn then keeps. */
export const continuesEarlierWork = (run: Continuation, message: ContinuationMessage) =>
  followedRunId(run, message) !== undefined || isWake(message);

/**
 * The team a starting run already has, or undefined when it takes its message's choice. A restarted
 * turn keeps its own; a wake or a continuation keeps the one of the run it follows, so a choice
 * made meanwhile waits for the next message.
 */
export function keptAgentTeam(input: {
  readonly run: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly message: ContinuationMessage;
}): RunAgentTeam | undefined {
  const { run, runs, message } = input;
  if (run.startedAt !== null) return {};
  const sourceRunId = followedRunId(run, message);
  const followed =
    sourceRunId !== undefined
      ? runs.find((source) => source.id === sourceRunId)
      : isWake(message)
        ? runs.findLast((source) => source.ordinal < run.ordinal && source.startedAt !== null)
        : undefined;
  if (followed === undefined || followed.startedAt === null) return undefined;
  return {
    agentTeamId: followed.agentTeamId,
    agentTeam: followed.agentTeam,
    agentTeamTaskRunId: usesNamedTeam(followed) ? teamTaskRunId(followed) : undefined,
    agentTeamStrategy: followed.agentTeamStrategy,
  };
}

const block = (lines: ReadonlyArray<string>) =>
  ["<agent_team>", ...lines, "</agent_team>"].join("\n");

/**
 * Text the user saved, for the lead. A provider can load a skill wherever its prompt says `$name`,
 * so saved text loses that sign: only the user's message invokes a skill.
 */
const quoted = (text: string) =>
  JSON.stringify(text.replace(/\p{Sc}(?=[a-zA-Z0-9:_-]*[a-zA-Z])/gu, ""));

const memberList = (members: ReadonlyArray<AgentTeamMember>) =>
  members.map((member) => `\`${member.role}\` (${quoted(member.name)})`).join(", ");

const DEFAULT_USE_WHEN: Readonly<Record<OrchestratorMcpTaskRole, string>> = {
  implementation: "the task needs code changes.",
  research: "the task depends on facts you need to look up.",
  review: "there is finished work or a diff to check.",
  design: "the task needs UX or visual design decisions.",
  test: "you need to run the code to verify its behavior.",
  advisor: "a decision is uncertain, approaches compete, or attempts keep failing.",
  general: "a separate part of the work fits no other member.",
};

function memberLine({ role, modelSelection, useWhen, required }: AgentTeamMember): string {
  const { instanceId, model, options = [] } = modelSelection;
  const runsOn = [`${model} on ${instanceId}`, ...options.map(({ id, value }) => `${id}=${value}`)];
  const condition = useWhen ? quoted(useWhen) : DEFAULT_USE_WHEN[role];
  return `  - \`${role}\`: ${runsOn.join(", ")}.${required ? "" : ` Use when: ${condition}`}`;
}

const ADVISOR_LEAD_LINES: ReadonlyArray<string> = [
  "- Ask `advisor` a focused question. Include the goal, options, constraints and any failed attempts. Weigh its advice and make the decision yourself.",
  "- Send related questions on this task to the same advisor thread with `t3_thread_send`. Start fresh on a new task.",
  "- For an independent review of finished work, start a separate `delegate_task` with role `review`. Never count advice as a review.",
];

/**
 * How a strategy skill runs in T3 Code. The skill owns the workflow; this only replaces the way it
 * starts agents. It names the skill without `$`, which would invoke it again.
 */
const strategyLines = (strategy: string, continued: boolean): ReadonlyArray<string> => [
  continued
    ? `- This turn continues the task the user started with the \`${strategy}\` skill. Go on from where that workflow stands, and do not start it over.`
    : `- The user started this task with the \`${strategy}\` skill. Follow it for planning, stages, verification, approvals and when to stop. T3 Code changes only how its agents run:`,
  "- Every agent it needs is one of the members above, started as a new `delegate_task`. Where it picks a model, seat, route or supervisor, use the member whose role fits, and write that member's model in any plan. Never run its wave runner, or a `claude` or `codex` command, to start agents.",
  "- Give each task a `teamStep`: `key`, `wave` and a one-line `reason`, plus `after` for the steps it builds on and `attempt` from 2 when you repeat one.",
  "- Start a step only once the results it needs are in. A running, failed or missing result is not a pass.",
  "- The last review is a new task on the final changes, so any later edit needs another one. Report only checks that ran, with what they showed.",
  "- The skill and this team approve nothing. Ask wherever the skill or your own permissions need the user's word.",
  "- If the skill's instructions did not reach you, or it needs a role, model or permission this team lacks, stop and tell the user what is missing. Do not work around it.",
];

/**
 * The team the agent last heard about before `run`. A failed or stopped Auto turn may not have
 * delivered its notice, so the search goes past it.
 */
export const lastToldAgentTeam = (
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  slashCommandMessageIds: ReadonlySet<string>,
): RunAgentTeam | undefined =>
  runs.findLast(
    (earlier) =>
      earlier.ordinal < run.ordinal &&
      earlier.startedAt !== null &&
      earlier.status !== "rolled_back" &&
      !slashCommandMessageIds.has(earlier.userMessageId) &&
      (!isAuto(earlier) || earlier.status === "completed"),
  );

/**
 * Sent ahead of the user's text on every turn of a team or Solo thread, so it survives compaction
 * and always replaces what an earlier turn said. An Auto thread gets it once, on the way back, or
 * when its native history is "inherited" from a thread that may have had a team.
 */
export function leadTeamContext(
  run: RunAgentTeam,
  previous: RunAgentTeam | "inherited" | undefined,
): string {
  if (isAuto(run)) {
    return previous === undefined || (previous !== "inherited" && isAuto(previous))
      ? ""
      : block([
          "The user set agent teams to Auto. Earlier team, strategy and Solo instructions in this thread no longer apply; use your usual delegation rules.",
        ]);
  }
  if (run.agentTeamId === AGENT_TEAM_SOLO) {
    return block([
      "The user set this thread to Solo. This replaces earlier team and strategy instructions and your usual delegation rules.",
      "Do all the work yourself: no `delegate_task`, native subagents or agent workflows. A new top-level thread the user asks for is still fine.",
    ]);
  }
  const team = run.agentTeam;
  if (team === undefined) {
    return block([
      "The agent team the user chose for this thread no longer exists. This replaces earlier team and strategy instructions.",
      "Do the work yourself without `delegate_task` or native subagents, and tell the user to pick another team.",
    ]);
  }
  const required = team.members.filter((member) => member.required);
  const optional = team.members.filter((member) => !member.required);
  const strategy = run.agentTeamStrategy;
  const earlierStrategy = previous === "inherited" ? undefined : previous?.agentTeamStrategy;
  return block([
    `The user chose the agent team ${quoted(team.name)} for this thread. You lead it. This replaces earlier team and strategy instructions and your usual delegation rules.`,
    "- Delegate only with `delegate_task`, passing the member's `role`. Omit `target` and `runtimeMode`: T3 Code sets the member's model, options and permissions. No native subagents or agent workflows, even for a member on your own provider.",
    ...(required.length === 0
      ? []
      : [
          `- Required: ${memberList(required)}. Involve each member in every task, even a simple question. Wait for each to finish its part. Results you already have for this task count.`,
        ]),
    ...(optional.length === 0
      ? []
      : [
          `- Optional: ${memberList(optional)}. Involve these members only when their conditions below apply and their help is useful. You can answer simple questions without them.`,
        ]),
    "- What each member runs on:",
    ...team.members.map(memberLine),
    ...(team.members.some((member) => member.role === "advisor") ? ADVISOR_LEAD_LINES : []),
    "- If a member is refused or fails, retry that role or tell the user. Never hand its part to another model or claim it took part.",
    ...(strategy !== undefined
      ? strategyLines(strategy, run.agentTeamTaskRunId !== undefined)
      : earlierStrategy !== undefined
        ? [
            `- This message did not start the \`${earlierStrategy}\` workflow. Go on with an earlier one only if the message answers a question or approval it asked for. Otherwise this is an ordinary task: do not run or resume that workflow.`,
          ]
        : []),
  ]);
}

/**
 * The member a task's child works as for `owner`, the run the task reports to, or undefined when
 * it is not that team's work.
 */
export const taskMember = (
  task: Pick<OrchestrationV2Subagent, "role" | "agentTeamId">,
  owner: RunAgentTeam,
): AgentTeamMember | undefined =>
  task.agentTeamId !== undefined && task.agentTeamId === owner.agentTeamId
    ? owner.agentTeam?.members.find((member) => member.role === task.role)
    : undefined;

// The role guides the model. The provider enforces the member's runtime mode.
const ADVISOR_MEMBER_LINES: ReadonlyArray<string> = [
  "You are the team's `advisor`. The lead makes the decision.",
  "- Advise only. Read code, history and docs as needed. Do not edit files, run commands with side effects, take external actions, delegate work or start new threads.",
  "- Answer the specific question. Compare options against the evidence, challenge assumptions and flag uncertainty. Build on earlier answers for follow-ups.",
  "- Recommend a path, explain what would change your mind and suggest any checks the lead should run.",
];

/** The member's own instructions, for its child alone. The lead and clients never see them. */
export function memberTeamContext(member: AgentTeamMember | undefined): string {
  if (member === undefined) return "";
  const lines = [
    ...(member.role === "advisor" ? ADVISOR_MEMBER_LINES : []),
    ...(member.instructions
      ? [
          `The user's instructions for you as ${JSON.stringify(member.name)}, the \`${member.role}\` member of an agent team:`,
          member.instructions,
        ]
      : []),
  ];
  return lines.length === 0
    ? ""
    : ["<agent_team_member>", ...lines, "</agent_team_member>"].join("\n");
}

const refused = (message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));

type TeamDelegation =
  | { readonly type: "unrestricted" }
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "member"; readonly member: AgentTeamMember };

const TEAM_UNSETTLED =
  "This thread's turn is still starting, so its agent team is not set yet and nothing was delegated. Try again, as a new request, once the turn runs.";

/**
 * A turn takes its team as it starts, so until then its run says nothing about who may work for it.
 * Only a thread that never chose a team, as a new delegated child, or a run accepted on Auto is
 * known to start on Auto.
 */
const teamUnsettled = (
  thread: Pick<OrchestrationV2AppThread, "agentTeamId">,
  run: Pick<OrchestrationV2Run, "agentTeamId" | "startedAt">,
) => run.startedAt === null && thread.agentTeamId !== undefined && run.agentTeamId === undefined;

const SOLO_DELEGATION_REFUSED =
  "The user set this thread to Solo, so it starts no subagents. Do the work yourself.";

/** Why `run` may start no subagent work at all, whoever would do it. */
export function delegationRefusal(
  thread: Pick<OrchestrationV2AppThread, "agentTeamId">,
  run: RunAgentTeam & Pick<OrchestrationV2Run, "startedAt">,
): string | undefined {
  if (teamUnsettled(thread, run)) return TEAM_UNSETTLED;
  if (run.agentTeamId === AGENT_TEAM_SOLO) return SOLO_DELEGATION_REFUSED;
  return usesNamedTeam(run) && run.agentTeam === undefined
    ? "The agent team chosen for this thread no longer exists, so nothing was delegated. Ask the user to pick another team."
    : undefined;
}

/** Who may take a task delegated from `run`. */
export function teamDelegation(
  thread: Pick<OrchestrationV2AppThread, "agentTeamId">,
  run: RunAgentTeam & Pick<OrchestrationV2Run, "startedAt">,
  requestedRole: OrchestratorMcpTaskRole | undefined,
): TeamDelegation {
  const reason = delegationRefusal(thread, run);
  if (reason !== undefined) return { type: "refused", reason };
  if (run.agentTeam === undefined) return { type: "unrestricted" };
  const role = requestedRole ?? "general";
  const member = run.agentTeam.members.find((candidate) => candidate.role === role);
  return member === undefined
    ? {
        type: "refused",
        reason: `This thread's agent team has no \`${role}\` member${requestedRole === undefined ? " (the role when none is passed)" : ""}. Its roles: ${memberList(run.agentTeam.members)}.`,
      }
    : { type: "member", member };
}

/** Why a linked environment cannot take a task from `run`: a member's model and limits live here. */
export function remoteTeamRefusal(
  thread: Pick<OrchestrationV2AppThread, "agentTeamId">,
  run: RunAgentTeam & Pick<OrchestrationV2Run, "startedAt">,
): string | undefined {
  if (teamUnsettled(thread, run)) return TEAM_UNSETTLED;
  if (run.agentTeamId === AGENT_TEAM_SOLO) return SOLO_DELEGATION_REFUSED;
  return usesNamedTeam(run)
    ? "This thread's agent team runs on this machine, so a linked environment cannot take its roles. Omit target.environmentId, or ask the user to switch the thread to Auto."
    : undefined;
}

/** A target may repeat the member's own model and options, but not change them. */
export function conflictsWithMember(
  member: AgentTeamMember,
  target: OrchestratorMcpTarget | undefined,
): boolean {
  const { instanceId, model, options } = member.modelSelection;
  return (
    (target?.providerInstanceId !== undefined && target.providerInstanceId !== instanceId) ||
    (target?.model !== undefined && target.model !== model) ||
    (target?.options ?? []).some(
      (asked) => options?.find((option) => option.id === asked.id)?.value !== asked.value,
    )
  );
}

export const memberConflictRefusal = (member: AgentTeamMember) =>
  `The \`${member.role}\` member of this thread's agent team runs ${member.modelSelection.model} on ${member.modelSelection.instanceId} with its own options, which only the user can change. Call delegate_task with this role and no target.`;

/** Why an agent may not set `modelSelection` on a thread still working as `member`. */
export function memberModelChangeRefusal(
  member: AgentTeamMember,
  modelSelection: ModelSelection,
): string | undefined {
  return modelSelectionsEqual(modelSelection, member.modelSelection)
    ? undefined
    : `This thread has unfinished work as the \`${member.role}\` member of an agent team. Until that ends it runs ${member.modelSelection.model} on ${member.modelSelection.instanceId} with its own options, which only the user can change.`;
}

export const narrowerRuntimeMode = (mode: RuntimeMode, limit: RuntimeMode | undefined) =>
  limit !== undefined && runtimeModeRank(limit) < runtimeModeRank(mode) ? limit : mode;

/**
 * A member's saved options can set an agent's own mode, which its runtime mode cannot hold. Only a
 * full-access child, or one as broad as a parent that already runs in that mode, may have it. An
 * option its provider does not describe, as before the first probe, could be that mode too.
 */
export const refuseMemberModePick = Effect.fn("orchestrationV2.refuseMemberModePick")(
  function* (input: {
    readonly member: AgentTeamMember;
    readonly runtimeMode: RuntimeMode;
    readonly parent: Pick<OrchestrationV2AppThread, "runtimeMode" | "modelSelection">;
    readonly providers: ReadonlyArray<ServerProvider>;
  }) {
    const { instanceId, options } = input.member.modelSelection;
    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    const descriptors = [
      ...providerOptionDescriptors(provider),
      ...(provider?.workspaceSnapshots ?? []).flatMap((snapshot) => [
        ...(snapshot.optionDescriptors ?? []),
        ...providerOptionDescriptors({ models: snapshot.models ?? [] }),
      ]),
    ];
    const held =
      input.runtimeMode === input.parent.runtimeMode &&
      instanceId === input.parent.modelSelection.instanceId
        ? input.parent.modelSelection.options
        : undefined;
    yield* refuseAgentModePick({
      callerRuntimeMode: input.runtimeMode,
      picked: options,
      descriptors,
      held,
    });
    if (input.runtimeMode === "full-access") return;
    const unknown = options?.find(
      (option) =>
        !descriptors.some((descriptor) => descriptor.id === option.id) &&
        !held?.some((own) => own.id === option.id && own.value === option.value),
    );
    if (unknown !== undefined) {
      return yield* refused(
        `Provider ${instanceId} does not describe option ${unknown.id} of the \`${input.member.role}\` member now, so T3 cannot hold that member to ${input.runtimeMode}. Try again once the provider is ready, or ask the user to update the team.`,
      );
    }
  },
);

/** Why work delegated from `run` may not start as given, for every path that skips the tool's checks. */
export const refuseTeamMismatch = Effect.fn("orchestrationV2.refuseTeamMismatch")(
  function* (input: {
    readonly run: RunAgentTeam & Pick<OrchestrationV2Run, "startedAt">;
    readonly parent: Pick<
      OrchestrationV2AppThread,
      "agentTeamId" | "runtimeMode" | "modelSelection"
    >;
    readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly role: OrchestratorMcpTaskRole | undefined;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
  }) {
    const delegation = teamDelegation(input.parent, input.run, input.role);
    if (delegation.type === "unrestricted") return undefined;
    if (delegation.type === "refused") return yield* refused(delegation.reason);
    const { member } = delegation;
    if (!modelSelectionsEqual(input.modelSelection, member.modelSelection)) {
      return yield* refused(memberConflictRefusal(member));
    }
    const ceiling = narrowerRuntimeMode(input.parent.runtimeMode, member.runtimeMode);
    if (runtimeModeRank(input.runtimeMode) > runtimeModeRank(ceiling)) {
      return yield* refused(
        `The \`${member.role}\` member of this thread's agent team runs as ${ceiling} at most, not ${input.runtimeMode}.`,
      );
    }
    yield* refuseMemberModePick({ ...input, member, providers: yield* input.providers });
    return member.role;
  },
);

type RoleTask = Pick<
  OrchestrationV2Subagent,
  | "id"
  | "runId"
  | "origin"
  | "role"
  | "agentTeamId"
  | "status"
  | "modelSelection"
  | "completionDelivery"
>;

/**
 * What to tell the user when a team's task ends without its required members. While one of the
 * task's subagents still runs, or its result has yet to reach the lead, a later turn settles it.
 * A result steered into another task's turn settles its own task there.
 */
export function missingTeamRoles(input: {
  readonly run: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly subagents: ReadonlyArray<RoleTask>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
  >;
}): ReadonlyArray<{ readonly taskRunId: RunId; readonly message: string }> {
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const deliveries = input.messages.flatMap((message) =>
    message.runId === input.run.id && message.delegatedCompletion !== undefined
      ? [message.delegatedCompletion]
      : [],
  );
  const deliveredTaskIds = new Set<string>(deliveries.flatMap((delivery) => delivery.taskIds));
  const taskRunIds = new Set([
    teamTaskRunId(input.run),
    ...deliveries.flatMap(({ parentRunId }) => {
      const owner = runsById.get(parentRunId);
      return owner === undefined ? [] : [teamTaskRunId(owner)];
    }),
  ]);
  return [...taskRunIds].flatMap((taskRunId) => {
    const taskRun = runsById.get(taskRunId);
    if (taskRun === undefined || !usesNamedTeam(taskRun)) return [];
    if (taskRun.agentTeam === undefined) {
      return [
        {
          taskRunId,
          message:
            "The agent team chosen for this thread no longer exists, so the work was done without it. Pick another team.",
        },
      ];
    }
    const tasks = input.subagents.filter((task) => {
      const owner = task.runId === null ? undefined : runsById.get(task.runId);
      return (
        task.origin === "app_owned" && owner !== undefined && teamTaskRunId(owner) === taskRunId
      );
    });
    const undecided = tasks.some(
      (task) =>
        (task.status !== "idle" && isOrchestrationV2WorkActive(task.status)) ||
        ((task.completionDelivery?.state === "pending" ||
          task.completionDelivery?.state === "claimed") &&
          !deliveredTaskIds.has(task.id)),
    );
    if (undecided) return [];
    const missing = taskRun.agentTeam.members.flatMap((member) => {
      if (!member.required) return [];
      const taken = tasks.filter(
        (task) =>
          taskMember(task, taskRun) === member &&
          task.modelSelection !== undefined &&
          modelSelectionsEqual(task.modelSelection, member.modelSelection),
      );
      return taken.some((task) => task.status === "completed")
        ? []
        : [`${member.role} (${taken.length === 0 ? "not used" : "did not finish"})`];
    });
    return missing.length === 0
      ? []
      : [
          {
            taskRunId,
            message: `The work ended without every required role of the agent team: ${missing.join(", ")}. Check the answer, or ask for the missing role.`,
          },
        ];
  });
}

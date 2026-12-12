import {
  AgentTeam,
  AgentTeamId,
  AgentTeamMember,
  MAX_AGENT_TEAMS,
  type ModelSelection,
  type OrchestratorMcpTaskRole,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { AGENT_TEAM_ROLES } from "../../agentTeams";
import { isTeamSkillName } from "../../agentTeamSkill";
import type { MessageResolver } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { templateModelSelection, type AgentTeamTemplate } from "./agentTeamTemplates";

export interface AgentTeamMemberDraft {
  readonly key: number;
  readonly role: OrchestratorMcpTaskRole;
  readonly name: string;
  readonly modelSelection: ModelSelection | null;
  /** The model a template asked for and this environment couldn't settle, so the user picks one. */
  readonly suggestedModel?: string;
  readonly useWhen: string;
  readonly instructions: string;
  /** Null keeps the thread's own permissions. */
  readonly runtimeMode: RuntimeMode | null;
  readonly required: boolean;
}

export interface AgentTeamDraft {
  readonly id: string;
  readonly name: string;
  /** Null keeps whatever model the thread runs on. */
  readonly lead: ModelSelection | null;
  /** The skill's name as typed. Null is Standard: the team offers none. */
  readonly strategySkill: string | null;
  readonly members: ReadonlyArray<AgentTeamMemberDraft>;
}

export type AgentTeamDraftProblem =
  | { readonly field: "name"; readonly reason: "missing" | "too-long" | "taken" }
  | { readonly field: "strategy-skill"; readonly reason: "missing" | "invalid" }
  | { readonly field: "members"; readonly reason: "missing" }
  | { readonly field: "teams"; readonly reason: "limit" }
  | {
      readonly field: "member-name";
      readonly key: number;
      readonly reason: "missing" | "too-long" | "duplicate";
    }
  | { readonly field: "member-role"; readonly key: number; readonly reason: "duplicate" }
  | { readonly field: "member-model"; readonly key: number; readonly reason: "missing" }
  | { readonly field: "member-use-when"; readonly key: number; readonly reason: "too-long" }
  | { readonly field: "member-instructions"; readonly key: number; readonly reason: "too-long" };

const isAgentTeam = Schema.is(AgentTeam);
const isTeamName = Schema.is(AgentTeam.fields.name);
const isUseWhen = Schema.is(AgentTeamMember.fields.useWhen.schema);
const isInstructions = Schema.is(AgentTeamMember.fields.instructions.schema);

let nextMemberKey = 0;

export function newMemberDraft(
  members: ReadonlyArray<AgentTeamMemberDraft>,
  modelSelection: ModelSelection | null,
  nameFor: (role: OrchestratorMcpTaskRole) => string,
): AgentTeamMemberDraft | null {
  const role = AGENT_TEAM_ROLES.find(
    (candidate) => !members.some((member) => member.role === candidate),
  );
  if (role === undefined) return null;
  return {
    key: nextMemberKey++,
    role,
    name: nameFor(role),
    modelSelection,
    useWhen: "",
    instructions: "",
    runtimeMode: null,
    required: false,
  };
}

export function newTeamDraft(member: AgentTeamMemberDraft | null): AgentTeamDraft {
  return {
    id: AgentTeamId.make(`team-${randomUUID()}`),
    name: "",
    lead: null,
    strategySkill: null,
    members: member === null ? [] : [member],
  };
}

export function draftOfTemplate(
  template: AgentTeamTemplate,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  nameFor: (role: OrchestratorMcpTaskRole) => string,
  resolve: MessageResolver,
): AgentTeamDraft {
  return {
    ...newTeamDraft(null),
    name: resolve(template.name),
    members: template.members.map((member) => {
      const modelSelection = templateModelSelection(member, entries);
      return {
        key: nextMemberKey++,
        role: member.role,
        name: nameFor(member.role),
        modelSelection,
        ...(modelSelection === null
          ? { suggestedModel: `${member.model} (${member.effort})` }
          : {}),
        useWhen: member.useWhen,
        instructions: member.instructions,
        runtimeMode: null,
        required: false,
      };
    }),
  };
}

export function draftOfTeam(team: AgentTeam): AgentTeamDraft {
  return {
    id: team.id,
    name: team.name,
    lead: team.lead ?? null,
    strategySkill: team.strategySkill ?? null,
    members: team.members.map((member) => ({
      key: nextMemberKey++,
      role: member.role,
      name: member.name,
      modelSelection: member.modelSelection,
      useWhen: member.useWhen ?? "",
      instructions: member.instructions ?? "",
      runtimeMode: member.runtimeMode ?? null,
      required: member.required,
    })),
  };
}

/** The name to save: people paste a skill with the `$` they type it with. */
export const strategySkillName = (typed: string) => typed.trim().replace(/^\$/, "");

const sameName = (left: string, right: string) =>
  left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();

function nameProblem(name: string): "missing" | "too-long" | null {
  const trimmed = name.trim();
  if (trimmed === "") return "missing";
  return isTeamName(trimmed) ? null : "too-long";
}

/** Everything that keeps the draft from being saved next to `teams`, in the order it shows. */
export function agentTeamDraftProblems(
  draft: AgentTeamDraft,
  teams: ReadonlyArray<AgentTeam>,
): ReadonlyArray<AgentTeamDraftProblem> {
  const others = teams.filter((team) => team.id !== draft.id);
  const problems: AgentTeamDraftProblem[] = [];
  if (others.length >= MAX_AGENT_TEAMS) problems.push({ field: "teams", reason: "limit" });
  const teamName =
    nameProblem(draft.name) ??
    (others.some((team) => sameName(team.name, draft.name)) ? "taken" : null);
  if (teamName !== null) problems.push({ field: "name", reason: teamName });
  if (draft.strategySkill !== null) {
    const skill = strategySkillName(draft.strategySkill);
    if (!isTeamSkillName(skill)) {
      problems.push({ field: "strategy-skill", reason: skill === "" ? "missing" : "invalid" });
    }
  }
  if (draft.members.length === 0) problems.push({ field: "members", reason: "missing" });
  draft.members.forEach((member, index) => {
    const { key } = member;
    const earlier = draft.members.slice(0, index);
    const memberName =
      nameProblem(member.name) ??
      (earlier.some((other) => sameName(other.name, member.name)) ? "duplicate" : null);
    if (memberName !== null) problems.push({ field: "member-name", key, reason: memberName });
    if (earlier.some((other) => other.role === member.role)) {
      problems.push({ field: "member-role", key, reason: "duplicate" });
    }
    if (member.modelSelection === null) {
      problems.push({ field: "member-model", key, reason: "missing" });
    }
    if (!isUseWhen(member.useWhen.trim())) {
      problems.push({ field: "member-use-when", key, reason: "too-long" });
    }
    if (!isInstructions(member.instructions.trim())) {
      problems.push({ field: "member-instructions", key, reason: "too-long" });
    }
  });
  return problems;
}

const MEMBER_DETAIL_FIELDS: ReadonlyArray<AgentTeamDraftProblem["field"]> = [
  "member-name",
  "member-use-when",
  "member-instructions",
];

/** The members whose problems sit in their details, which may be collapsed. */
export function membersWithHiddenProblems(
  problems: ReadonlyArray<AgentTeamDraftProblem>,
): ReadonlyArray<number> {
  return problems.flatMap((problem) =>
    "key" in problem && MEMBER_DETAIL_FIELDS.includes(problem.field) ? [problem.key] : [],
  );
}

/** The team a draft without problems saves as, or null while it can't be saved. */
export function teamOfDraft(draft: AgentTeamDraft): AgentTeam | null {
  const team = {
    id: draft.id,
    name: draft.name.trim(),
    ...(draft.lead === null ? {} : { lead: draft.lead }),
    ...(draft.strategySkill === null
      ? {}
      : { strategySkill: strategySkillName(draft.strategySkill) }),
    members: draft.members.map((member) => {
      const useWhen = member.useWhen.trim();
      const instructions = member.instructions.trim();
      return {
        role: member.role,
        name: member.name.trim(),
        modelSelection: member.modelSelection,
        ...(useWhen === "" ? {} : { useWhen }),
        ...(instructions === "" ? {} : { instructions }),
        ...(member.runtimeMode === null ? {} : { runtimeMode: member.runtimeMode }),
        required: member.required,
      };
    }),
  };
  return isAgentTeam(team) ? team : null;
}

/** `teams` with `team` saved in place, or added last. Saving replaces the whole list. */
export function withTeam(
  teams: ReadonlyArray<AgentTeam>,
  team: AgentTeam,
): ReadonlyArray<AgentTeam> {
  return teams.some((candidate) => candidate.id === team.id)
    ? teams.map((candidate) => (candidate.id === team.id ? team : candidate))
    : [...teams, team];
}

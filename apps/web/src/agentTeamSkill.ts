import { AgentTeamStrategySkill } from "@t3tools/contracts/agentTeam";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  teamSkillAvailabilityProblem,
  type TeamSkillAvailabilityProblem,
  isProviderSkillUserInvocable,
} from "@t3tools/client-runtime/providerSkills";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "./providerInstances";

type ProviderSkills = ServerProvider["skills"];

export const isTeamSkillName = Schema.is(AgentTeamStrategySkill);

/** The team skills of TemMax/agent-skills, listed first where a provider has them. */
const PREFERRED_TEAM_SKILLS = [
  "orchestration:multi-model",
  "orchestration:ship",
  "orchestration:auto-ship",
];

/** Where the `$skill` that opens `prompt` starts and ends, or null when something else opens it. */
function openingSkill(prompt: string, skill: string) {
  const start = prompt.length - prompt.trimStart().length;
  const end = start + 1 + skill.length;
  if (!prompt.startsWith(`$${skill}`, start)) return null;
  return end === prompt.length || /\s/.test(prompt.charAt(end)) ? { start, end } : null;
}

export function opensWithTeamSkill(prompt: string, skill: string): boolean {
  return openingSkill(prompt, skill) !== null;
}

export function withTeamSkill(prompt: string, skill: string): string {
  return opensWithTeamSkill(prompt, skill) ? prompt : `$${skill} ${prompt}`;
}

/** Takes out only the opening `$skill`; the same name later in the text is the user's own. */
export function withoutTeamSkill(prompt: string, skill: string): string {
  const opening = openingSkill(prompt, skill);
  if (opening === null) return prompt;
  const rest = prompt.slice(opening.end);
  return prompt.slice(0, opening.start) + (rest.startsWith(" ") ? rest.slice(1) : rest);
}

/** What the next message would run a skill with. */
export interface TeamSkillContext {
  /** The selected provider's skills in the thread's folder. */
  readonly skills: ProviderSkills;
  readonly disabledSkills: ReadonlyArray<string>;
  /** The folder's own skills may still arrive. */
  readonly scanning: boolean;
  readonly provider: string;
  readonly severalModels: boolean;
  /** The composer holds an answer to the agent's question, not a message. */
  readonly answeringQuestion: boolean;
}

export type TeamSkillProblem = "question" | "several-models" | TeamSkillAvailabilityProblem;

export function teamSkillProblem(
  skill: string,
  context: Omit<TeamSkillContext, "provider">,
): TeamSkillProblem | null {
  if (context.answeringQuestion) return "question";
  if (context.severalModels) return "several-models";
  return teamSkillAvailabilityProblem(skill, context);
}

export function teamSkillProblemText(
  problem: TeamSkillProblem,
  provider: string,
  resolve: MessageResolver = mSource,
): string {
  switch (problem) {
    case "question":
      return resolve(msg("Answer the agent's question first."));
    case "several-models":
      return resolve(msg("A team skill runs with one model. Pick a single model."));
    case "disabled":
      return resolve(msg("This skill is turned off."));
    case "checking":
      return resolve(msg("Checking this project's skills…"));
    case "missing":
      return resolve(msg`${{ provider }} doesn't list this skill in this project.`);
    case "agent-only":
      return resolve(msg("Only the agent can start this skill."));
    case "ambiguous":
      return resolve(msg`${{ provider }} lists more than one skill with this name.`);
  }
}

export interface TeamSkillOption {
  readonly name: string;
  /** The providers that list it, for telling them apart when a team pins none. */
  readonly providers: ReadonlyArray<string>;
}

/**
 * Skills a team could offer, from what is loaded of these providers' catalogs. Some list skills
 * only per folder, so a missing one may still exist: the composer checks it in the thread's folder.
 */
export function teamSkillOptions(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  disabledSkills: ReadonlyArray<string>,
): ReadonlyArray<TeamSkillOption> {
  const providersByName = new Map<string, Set<string>>();
  for (const { displayName, snapshot } of entries.filter(isProviderInstancePickerReady)) {
    const skills = [
      ...snapshot.skills,
      ...(snapshot.workspaceSnapshots ?? []).flatMap((workspace) => workspace.skills),
    ];
    for (const skill of skills) {
      if (!isProviderSkillUserInvocable(skill) || !isTeamSkillName(skill.name)) continue;
      if (isSkillDisabled(disabledSkills, skill.name)) continue;
      const providers = providersByName.get(skill.name) ?? new Set();
      providersByName.set(skill.name, providers.add(displayName));
    }
  }
  const rank = (name: string) => {
    const index = PREFERRED_TEAM_SKILLS.indexOf(name);
    return index === -1 ? PREFERRED_TEAM_SKILLS.length : index;
  };
  return [...providersByName]
    .map(([name, providers]) => ({ name, providers: [...providers] }))
    .toSorted(
      (left, right) => rank(left.name) - rank(right.name) || left.name.localeCompare(right.name),
    );
}

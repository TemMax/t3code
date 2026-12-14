import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { PositiveInt, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "advisor",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const MAX_AGENT_TEAMS = 20;
const AGENT_TEAM_ID_MAX_CHARS = 64;
const AGENT_TEAM_NAME_MAX_CHARS = 80;
const AGENT_TEAM_INSTRUCTIONS_MAX_CHARS = 4_000;
const AGENT_TEAM_USE_WHEN_MAX_CHARS = 500;
const AGENT_TEAM_STRATEGY_SKILL_MAX_CHARS = 128;
const TEAM_STEP_KEY_MAX_CHARS = 64;
const TEAM_STEP_REASON_MAX_CHARS = 280;
const TEAM_STEP_MAX_AFTER = 20;

/** The agent picks its helpers itself, as in a thread that names no team. */
export const AGENT_TEAM_AUTO = "auto";
/** The thread works alone. */
export const AGENT_TEAM_SOLO = "solo";

/**
 * What a thread chose: `auto`, `solo`, or a team's id. The team may since have been deleted, so
 * readers resolve it against `ServerSettings.agentTeams`.
 */
export const ThreadAgentTeamId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(AGENT_TEAM_ID_MAX_CHARS),
);

export const AgentTeamId = ThreadAgentTeamId.check(
  Schema.makeFilter((id: string) =>
    id === AGENT_TEAM_AUTO || id === AGENT_TEAM_SOLO ? `"${id}" is reserved for T3 Code.` : true,
  ),
);

const AgentTeamName = TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_TEAM_NAME_MAX_CHARS));

/**
 * A skill's exact name without the `$`. The shared composer grammar must be able to mention it, so
 * this repeats `SKILL_MENTION_PATTERN`, which contracts cannot import.
 */
export const AgentTeamStrategySkill = TrimmedNonEmptyString.check(
  Schema.isMaxLength(AGENT_TEAM_STRATEGY_SKILL_MAX_CHARS),
  Schema.makeFilter((name: string) =>
    /^(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?$)(?=[a-zA-Z0-9:_-]*[a-zA-Z])[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(
      name,
    )
      ? true
      : "Use the skill's exact name without `$`, such as `orchestration:ship`.",
  ),
);

const TeamStepKey = TrimmedNonEmptyString.check(Schema.isMaxLength(TEAM_STEP_KEY_MAX_CHARS));

/**
 * Where a delegated task stands in its lead's own plan. Only shown to people: T3 Code starts and
 * orders nothing by it.
 */
export const AgentTeamStep = Schema.Struct({
  key: TeamStepKey,
  wave: PositiveInt.annotate({ description: "1 for the first wave. Parallel steps share one." }),
  after: Schema.optional(
    Schema.Array(TeamStepKey)
      .check(Schema.isMaxLength(TEAM_STEP_MAX_AFTER))
      .annotate({ description: "Keys of the steps whose results this one builds on." }),
  ),
  reason: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(TEAM_STEP_REASON_MAX_CHARS)),
  ),
  attempt: Schema.optional(
    PositiveInt.annotate({ description: "2 or more when you repeat the step." }),
  ),
});
export type AgentTeamStep = typeof AgentTeamStep.Type;

export const AgentTeamMember = Schema.Struct({
  role: OrchestratorMcpTaskRole,
  name: AgentTeamName,
  modelSelection: ModelSelection,
  /** When to give this member work. The lead reads it, unlike `instructions`. */
  useWhen: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(AGENT_TEAM_USE_WHEN_MAX_CHARS)),
  ),
  instructions: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(AGENT_TEAM_INSTRUCTIONS_MAX_CHARS)),
  ),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  required: Schema.Boolean,
});
export type AgentTeamMember = typeof AgentTeamMember.Type;

export const AgentTeam = Schema.Struct({
  id: AgentTeamId,
  name: AgentTeamName,
  lead: Schema.optionalKey(ModelSelection),
  /** A shortcut the composer offers. It runs only when the user's message opens with its `$name`. */
  strategySkill: Schema.optionalKey(AgentTeamStrategySkill),
  // One member per role, so the number of roles also bounds the list.
  members: Schema.Array(AgentTeamMember).check(
    Schema.isMinLength(1),
    Schema.makeFilter((members: ReadonlyArray<AgentTeamMember>) =>
      new Set(members.map((member) => member.role)).size === members.length
        ? true
        : "A team can have only one member per role.",
    ),
  ),
});
export type AgentTeam = typeof AgentTeam.Type;

export const AgentTeams = Schema.Array(AgentTeam).check(
  Schema.isMaxLength(MAX_AGENT_TEAMS),
  Schema.makeFilter((teams: ReadonlyArray<AgentTeam>) =>
    new Set(teams.map((team) => team.id)).size === teams.length
      ? true
      : "Every team needs its own id.",
  ),
);
export type AgentTeams = typeof AgentTeams.Type;

const decodeAgentTeam = Schema.decodeUnknownOption(AgentTeam);
const encodeAgentTeam = Schema.encodeSync(AgentTeam);

function readableAgentTeams(stored: unknown): AgentTeams {
  const teams = new Map<string, AgentTeam>();
  for (const entry of Array.isArray(stored) ? stored : []) {
    const team = decodeAgentTeam(entry);
    if (Option.isNone(team) || teams.has(team.value.id)) continue;
    if (teams.size === MAX_AGENT_TEAMS) break;
    teams.set(team.value.id, team.value);
  }
  return [...teams.values()];
}

/**
 * `AgentTeams` as settings are read: an unreadable or repeated team drops alone, so a hand edit
 * or a newer server's team cannot reset the other settings. Writes go through `AgentTeams`.
 */
export const StoredAgentTeams = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.toType(AgentTeams),
    SchemaTransformation.transform<AgentTeams, unknown>({
      decode: readableAgentTeams,
      encode: (teams) => teams.map((team) => encodeAgentTeam(team)),
    }),
  ),
);

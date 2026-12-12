import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const MAX_AGENT_TEAMS = 20;
const AGENT_TEAM_ID_MAX_CHARS = 64;
const AGENT_TEAM_NAME_MAX_CHARS = 80;
const AGENT_TEAM_INSTRUCTIONS_MAX_CHARS = 4_000;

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

export const AgentTeamMember = Schema.Struct({
  role: OrchestratorMcpTaskRole,
  name: AgentTeamName,
  modelSelection: ModelSelection,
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

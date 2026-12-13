import { offeredTeamSkill, teamSkillAction } from "@t3tools/client-runtime/providerSkills";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ServerConfig,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { agentTeamBlockReason, offersAgentTeams } from "./agentTeams";

const SKILL = "orchestration:ship";
const skill = (patch: Partial<ServerProviderSkill> = {}): ServerProviderSkill => ({
  name: SKILL,
  path: "/skills/ship",
  enabled: true,
  ...patch,
});

const config = (
  capabilities: ServerConfig["environment"]["capabilities"],
  enableAgentTeams = true,
) =>
  ({
    environment: { capabilities },
    settings: {
      enableAgentTeams,
      agentTeams: [
        { id: "ship", name: "Ship", members: [], strategySkill: SKILL },
        { id: "plain", name: "Plain", members: [] },
      ],
    },
  }) as unknown as ServerConfig;
const supported = { repositoryIdentity: true, agentTeams: true, agentTeamStrategies: true };

it("leaves saved teams out, and lets every saved choice send, while teams are off", () => {
  const off = config(supported, false);
  expect(offersAgentTeams(config(supported))).toBe(true);
  expect(offersAgentTeams(off)).toBe(false);
  expect(agentTeamBlockReason(config(supported), "deleted")).not.toBeNull();
  for (const choice of ["ship", "solo", "deleted"]) {
    expect(agentTeamBlockReason(off, choice)).toBeNull();
    expect(offeredTeamSkill(off, choice)).toBeNull();
  }
  // A server that drops the choice still says so.
  expect(agentTeamBlockReason(config({ repositoryIdentity: true }, false), "solo")).not.toBeNull();
});

it("offers a team's skill only for that team, on servers that keep it", () => {
  const current = config(supported);

  expect(offeredTeamSkill(current, "ship")).toBe(SKILL);
  for (const choice of [undefined, "auto", "solo", "plain", "deleted"]) {
    expect(offeredTeamSkill(current, choice)).toBeNull();
  }
  expect(
    offeredTeamSkill(config({ repositoryIdentity: true, agentTeams: true }), "ship"),
  ).toBeNull();
  expect(offeredTeamSkill(null, "ship")).toBeNull();
});

it.each([
  ["the one usable skill", [skill({ enabled: false }), skill()], "use"],
  ["another plugin's skill of the same name", [skill({ name: "other:ship" })], "unavailable"],
  ["a disabled skill", [skill({ enabled: false })], "unavailable"],
  ["an agent-only skill", [skill({ userInvocable: false })], "unavailable"],
  ["one skill listed twice", [skill(), skill()], "use"],
  ["two usable skills of that name", [skill(), skill({ path: "/other/ship" })], "unavailable"],
] as const)("offers %s: %s", (_case, skills, kind) => {
  const projectId = ProjectId.make("project");
  const input = {
    config: { settings: DEFAULT_SERVER_SETTINGS } as ServerConfig,
    projectId,
    toolOverrides: undefined,
    skill: SKILL,
    inDraft: false,
    skills,
    scanning: false,
  };
  expect(teamSkillAction(input)).toMatchObject({ kind, title: "Use Ship" });
  // What is in the draft can come out even after its skill goes away.
  expect(teamSkillAction({ ...input, inDraft: true })).toMatchObject({
    kind: "remove",
    title: "Remove Ship",
  });

  const offInProject = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [projectId]: { disabledSkills: { [SKILL]: true } } },
    },
  } as unknown as ServerConfig;
  expect(teamSkillAction({ ...input, config: offInProject }).kind).toBe("unavailable");
  const toolOverrides = { skills: { [SKILL]: true } };
  expect(teamSkillAction({ ...input, config: offInProject, toolOverrides }).kind).toBe(kind);
});

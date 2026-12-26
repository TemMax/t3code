import { offeredTeamSkill, teamSkillAction } from "@t3tools/client-runtime/providerSkills";
import { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  teamFlowApprovalRequestId,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig, ServerProviderSkill } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  teamFlowPick,
  type TeamFlowProgress,
  type TeamFlowSummary,
} from "@t3tools/contracts/teamFlow";
import { expect, it } from "vite-plus/test";

import {
  agentTeamBlockReason,
  offersAgentTeams,
  offersTeamFlows,
  pickableTeamFlowChoices,
  resolveAgentTeamChoice,
} from "./agentTeams";
import {
  currentTeamFlowRun,
  teamFlowApprovalStepName,
  unmigratedAgentTeams,
} from "@t3tools/client-runtime/team-flows";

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

const summary = (id: string, version: number, archived = false): TeamFlowSummary => ({
  id,
  name: id,
  version,
  publishedAt: `2026-12-0${version}T00:00:00.000Z`,
  archivedAt: archived ? "2026-12-10T00:00:00.000Z" : null,
});
const withFlows = { ...supported, teamFlows: true };

it("offers one versioned team and keeps its skill and old thread choice after migration", () => {
  const current = config(withFlows);
  const teams = current.settings.agentTeams;
  for (const archived of [false, true]) {
    const catalog = [{ ...summary("review", 3, archived), migratedFrom: "ship" }];
    expect(unmigratedAgentTeams(teams, catalog)).toEqual(
      teams.filter((team) => team.id !== "ship"),
    );
    expect(resolveAgentTeamChoice(teams, "ship", catalog).kind).toBe("team");
    expect(offeredTeamSkill(current, teamFlowPick("review", 2), catalog)).toBe(SKILL);
  }
});

it("runs an older pinned version and leaves a named team that holds a pick's id alone", () => {
  const catalog = [summary("review", 3), summary("old", 1, true)];
  const legacy = { id: teamFlowPick("review", 1), name: "Legacy", members: [] };
  expect(resolveAgentTeamChoice([legacy], teamFlowPick("review", 1), catalog)).toEqual({
    kind: "team",
    team: legacy,
  });
  expect(resolveAgentTeamChoice([], teamFlowPick("review", 1), catalog)).toMatchObject({
    kind: "flow",
    status: { id: "review", pinnedVersion: 1, updateAvailable: true, archived: false },
  });
  expect(resolveAgentTeamChoice([], "flow:not a pick", catalog)).toEqual({ kind: "missing" });

  const current = config(withFlows);
  expect(offersTeamFlows(current)).toBe(true);
  // An older version still goes out until the person updates it; so does an archived one.
  expect(agentTeamBlockReason(current, teamFlowPick("review", 1), undefined, catalog)).toBeNull();
  expect(agentTeamBlockReason(current, teamFlowPick("old", 1), undefined, catalog)).toBeNull();
  // Until the catalog loads the server decides; once loaded, a team it lacks blocks the send.
  expect(agentTeamBlockReason(current, teamFlowPick("gone", 2))).toBeNull();
  expect(agentTeamBlockReason(current, teamFlowPick("gone", 2), undefined, catalog)).not.toBeNull();
});

it("blocks a version pick where the server would take it for a named team, but not while teams are off", () => {
  const older = config(supported);
  expect(offersTeamFlows(older)).toBe(false);
  expect(agentTeamBlockReason(older, teamFlowPick("review", 1))).not.toBeNull();
  expect(agentTeamBlockReason(config(withFlows, false), teamFlowPick("review", 1))).toBeNull();
});

it("lists each team's latest version beside named teams, without archived or shadowed ones", () => {
  const catalog = [summary("review", 3), summary("old", 1, true), summary("shadowed", 2)];
  const teams = [{ id: teamFlowPick("shadowed", 2), name: "Legacy", members: [] }];
  expect(pickableTeamFlowChoices(teams, catalog)).toEqual([
    { pick: teamFlowPick("review", 3), summary: catalog[0] },
  ]);
});

const progress = (patch: Partial<TeamFlowProgress> = {}): TeamFlowProgress => ({
  flowId: "review",
  version: 2,
  status: "running",
  steps: [],
  edges: [],
  startedAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
  ...patch,
});
const run = (
  ordinal: number,
  status: OrchestrationV2Run["status"],
  teamFlow?: TeamFlowProgress,
): Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "teamFlow"> => ({
  id: RunId.make(`run-${ordinal}`),
  ordinal,
  status,
  ...(teamFlow === undefined ? {} : { teamFlow }),
});

it("shows each step's latest attempt and only the controls the run can take", () => {
  const view = currentTeamFlowRun([
    run(
      1,
      "running",
      progress({
        steps: [
          { key: "build#1", nodeId: "build", attempt: 1, status: "completed" },
          {
            key: "review#1",
            nodeId: "review",
            attempt: 1,
            status: "failed",
            error: "Tests failed",
          },
          { key: "build#2", nodeId: "build", attempt: 2, status: "running" },
          {
            key: "audit#1/check#2",
            subflowPath: ["audit"],
            nodeId: "check",
            attempt: 2,
            status: "failed",
          },
          {
            key: "audit#2/check#1",
            subflowPath: ["audit"],
            nodeId: "check",
            attempt: 1,
            status: "running",
          },
        ],
      }),
    ),
    // A message waiting behind the run does not hide it.
    run(2, "queued"),
  ]);
  expect(view?.steps.map((step) => [step.key, step.retryable])).toEqual([
    ["build#2", false],
    ["review#1", true],
    ["audit#2/check#1", false],
  ]);
  expect(view?.actions).toEqual(["pause", "stop"]);
  expect(currentTeamFlowRun([run(1, "running", progress({ status: "paused" }))])?.actions).toEqual([
    "resume",
    "stop",
  ]);
  const ended = currentTeamFlowRun([
    run(
      1,
      "interrupted",
      progress({ steps: [{ key: "a#1", nodeId: "a", attempt: 1, status: "failed" }] }),
    ),
  ]);
  expect([ended?.ended, ended?.actions, ended?.steps[0]?.retryable]).toEqual([true, [], false]);
  // A later ordinary turn takes over the thread.
  expect(currentTeamFlowRun([run(1, "completed", progress()), run(2, "running")])).toBeNull();
});

it("names an approval's step from its request item", () => {
  const requestId = teamFlowApprovalRequestId("run-1", "approve#1");
  expect(
    teamFlowApprovalStepName(
      [
        { type: "assistant_message", title: null },
        { type: "approval_request", title: "Ship it?", requestId },
      ],
      requestId,
    ),
  ).toBe("Ship it?");
  expect(teamFlowApprovalStepName([], requestId)).toBeUndefined();
});

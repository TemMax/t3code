import { type AgentTeam, MAX_AGENT_TEAMS } from "@t3tools/contracts/agentTeam";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import { validateTeamFlow } from "@t3tools/contracts/teamFlow";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  agentTeamDraftProblems,
  blankTeamFlow,
  draftOfTeam,
  draftOfTemplate,
  membersWithHiddenProblems,
  newMemberDraft,
  newTeamDraft,
  teamFlowOfAgentTeam,
  teamOfDraft,
  withTeam,
} from "./agentTeamForm.logic";
import { AGENT_TEAM_TEMPLATES } from "./agentTeamTemplates";

const codex = ProviderInstanceId.make("codex");
const crew: AgentTeam = {
  id: "team-crew",
  name: "Feature crew",
  lead: {
    instanceId: codex,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  strategySkill: "orchestration:ship",
  members: [
    {
      role: "review",
      name: "Careful reviewer",
      modelSelection: {
        instanceId: codex,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      useWhen: "After a change is finished.",
      instructions: "Read the whole diff first.",
      runtimeMode: "approval-required",
      required: true,
    },
    {
      role: "research",
      name: "Scout",
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
      required: false,
    },
  ],
};
const other: AgentTeam = { ...crew, id: "team-other", name: "Other crew" };

const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const claude = (
  instanceId: string,
  models: ReadonlyArray<readonly [slug: string, ...efforts: ReadonlyArray<string>]>,
) =>
  decodeProvider({
    instanceId,
    driver: "claudeAgent",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    models: models.map(([slug, ...efforts]) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: efforts.map((id) => ({ id, label: id })),
          },
        ],
      },
    })),
  });
const twoAccountSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("claude-work")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
    },
  },
};
const templateDraft = (id: string, providers: ReadonlyArray<ServerProvider>) =>
  draftOfTemplate(
    AGENT_TEAM_TEMPLATES.find((template) => template.id === id)!,
    providerInstanceEntriesFor(providers, twoAccountSettings, null),
    (role) => role,
    mSource,
  );

describe("agent team form", () => {
  it("saves an edit in place without touching what was not edited", () => {
    expect(teamOfDraft(draftOfTeam(crew))).toEqual(crew);

    const renamed = teamOfDraft({ ...draftOfTeam(crew), name: "  Release crew ", lead: null })!;
    expect(renamed).toEqual({
      id: crew.id,
      name: "Release crew",
      strategySkill: crew.strategySkill,
      members: crew.members,
    });
    expect(withTeam([crew, other], renamed)).toEqual([renamed, other]);
  });

  it("names what keeps a team from being saved", () => {
    const draft = draftOfTeam(crew);
    const [first, second] = draft.members;
    expect(agentTeamDraftProblems(draft, [crew, other])).toEqual([]);
    expect(
      agentTeamDraftProblems(
        {
          ...draft,
          name: "other CREW",
          members: [first!, { ...second!, role: "review", name: "careful reviewer " }],
        },
        [crew, other],
      ),
    ).toEqual([
      { field: "name", reason: "taken" },
      { field: "member-name", key: second!.key, reason: "duplicate" },
      { field: "member-role", key: second!.key, reason: "duplicate" },
    ]);

    const blank = newTeamDraft(newMemberDraft([], null, () => " ", ["implementation"]));
    const full = Array.from({ length: MAX_AGENT_TEAMS }, (_, index) => ({
      ...crew,
      id: `team-${index}`,
      name: `Crew ${index}`,
    }));
    const blankProblems = agentTeamDraftProblems(blank, full);
    expect(blankProblems.map(({ field }) => field)).toEqual([
      "teams",
      "name",
      "member-name",
      "member-model",
    ]);
    // The name is in the member's details; a missing model shows without opening them.
    expect(membersWithHiddenProblems(blankProblems)).toEqual([blank.members[0]!.key]);
    expect(
      membersWithHiddenProblems(blankProblems.filter(({ field }) => field !== "member-name")),
    ).toEqual([]);
    expect(agentTeamDraftProblems({ ...draft, members: [] }, [crew])).toEqual([
      { field: "members", reason: "missing" },
    ]);
    const withSkill = (strategySkill: string) =>
      agentTeamDraftProblems({ ...draft, strategySkill }, [crew]);
    expect(withSkill(" ")).toEqual([{ field: "strategy-skill", reason: "missing" }]);
    expect(withSkill("../ship it")).toEqual([{ field: "strategy-skill", reason: "invalid" }]);
    expect(withSkill(" $orchestration:ship ")).toEqual([]);
    expect(teamOfDraft({ ...draft, strategySkill: " $orchestration:ship " })?.strategySkill).toBe(
      "orchestration:ship",
    );
    // A full list still takes edits to the teams in it.
    expect(agentTeamDraftProblems(draftOfTeam(full[0]!), full)).toEqual([]);
  });

  it("fills a template's models only where one Claude account offers exactly them", () => {
    const models = [
      ["claude-haiku-5-5", "medium"],
      ["claude-sonnet-5-5", "medium", "high"],
      ["claude-opus-5-5", "high"],
    ] as const;
    const ready = templateDraft("implement-spec", [claude("claudeAgent", models)]);
    expect(ready).toMatchObject({ lead: null, strategySkill: null });
    expect(teamOfDraft(ready)?.members).toMatchObject(
      [
        ["research", "claude-haiku-5-5", "medium"],
        ["implementation", "claude-sonnet-5-5", "high"],
        ["review", "claude-opus-5-5", "high"],
      ].map(([role, model, value]) => ({
        role,
        required: false,
        modelSelection: { instanceId: "claudeAgent", model, options: [{ id: "effort", value }] },
      })),
    );

    const selections = (providers: ReadonlyArray<ServerProvider>) =>
      templateDraft("complex-debugging", providers).members.map(
        (member) => member.modelSelection?.model ?? member.suggestedModel,
      );
    // Sonnet lacks the effort and Opus is only there as an older version.
    expect(
      selections([
        claude("claudeAgent", [
          ["claude-sonnet-5-5", "high"],
          ["claude-opus-4-6", "high"],
        ]),
      ]),
    ).toEqual(["claude-sonnet-5-5 (medium)", "claude-opus-5-5 (high)", "claude-opus-5-5 (high)"]);
    const twoAccounts = [claude("claudeAgent", models), claude("claude-work", models)];
    expect(selections(twoAccounts)).toEqual(selections([]));
    expect(teamOfDraft(templateDraft("complex-debugging", twoAccounts))).toBeNull();
  });

  it("copies a named team into a graph that publishes, leaving the team as it was", () => {
    const labels = { lead: "Lead", start: "Message", work: "Work", output: "Answer" };
    const before = structuredClone(crew);
    const graph = teamFlowOfAgentTeam(crew, { instanceId: codex, model: "gpt-5.5" }, labels);

    expect(validateTeamFlow(graph)).toEqual([]);
    expect(crew).toEqual(before);
    expect(graph.agents.find((agent) => agent.id === "lead")).toMatchObject({
      modelSelection: crew.lead,
      skills: ["orchestration:ship"],
    });
    expect(graph.agents.find((agent) => agent.id === "review")).toMatchObject({
      modelSelection: crew.members[0]!.modelSelection,
      instructions: "Read the whole diff first.",
      runtimeMode: "approval-required",
    });
    // The required reviewer always runs; the scout only takes what the lead hands it.
    expect(graph.edges).toContainEqual({ from: "work", to: "reviewStep", kind: "next" });
    expect(graph.edges).toContainEqual(
      expect.objectContaining({ from: "work", to: "researchStep", kind: "delegate" }),
    );
    expect(
      validateTeamFlow(blankTeamFlow("Solo", { instanceId: codex, model: "gpt-5.5" }, labels)),
    ).toEqual([]);
  });
});

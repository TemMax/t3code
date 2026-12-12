import { type AgentTeam, MAX_AGENT_TEAMS, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentTeamDraftProblems,
  draftOfTeam,
  newMemberDraft,
  newTeamDraft,
  teamOfDraft,
  withTeam,
} from "./agentTeamForm.logic";

const codex = ProviderInstanceId.make("codex");
const crew: AgentTeam = {
  id: "team-crew",
  name: "Feature crew",
  lead: {
    instanceId: codex,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  members: [
    {
      role: "review",
      name: "Careful reviewer",
      modelSelection: {
        instanceId: codex,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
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

describe("agent team form", () => {
  it("saves an edit in place without touching what was not edited", () => {
    expect(teamOfDraft(draftOfTeam(crew))).toEqual(crew);

    const renamed = teamOfDraft({ ...draftOfTeam(crew), name: "  Release crew ", lead: null })!;
    expect(renamed).toEqual({
      id: crew.id,
      name: "Release crew",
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

    const blank = newTeamDraft(newMemberDraft([], null, () => " "));
    const full = Array.from({ length: MAX_AGENT_TEAMS }, (_, index) => ({
      ...crew,
      id: `team-${index}`,
      name: `Crew ${index}`,
    }));
    expect(agentTeamDraftProblems(blank, full).map(({ field }) => field)).toEqual([
      "teams",
      "name",
      "member-name",
      "member-model",
    ]);
    expect(agentTeamDraftProblems({ ...draft, members: [] }, [crew])).toEqual([
      { field: "members", reason: "missing" },
    ]);
    // A full list still takes edits to the teams in it.
    expect(agentTeamDraftProblems(draftOfTeam(full[0]!), full)).toEqual([]);
  });
});

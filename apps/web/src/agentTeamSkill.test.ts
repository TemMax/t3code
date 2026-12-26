import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { teamSkillProblem, withoutTeamSkill, withTeamSkill } from "./agentTeamSkill";

const ship = "orchestration:ship";

describe("a team's skill in the message", () => {
  it("opens the message once and comes out without touching the rest", () => {
    const added = withTeamSkill("Fix it\n$orchestration:ship later", ship);
    expect(added).toBe("$orchestration:ship Fix it\n$orchestration:ship later");
    expect(withTeamSkill(added, ship)).toBe(added);
    const removed = withoutTeamSkill(added, ship);
    expect(removed).toBe("Fix it\n$orchestration:ship later");
    expect(withoutTeamSkill(removed, ship)).toBe(removed);
    // A longer name is another skill.
    expect(withoutTeamSkill("$orchestration:ship-it now", ship)).toBe("$orchestration:ship-it now");
  });

  it("is offered only where exactly one the user can start will run", () => {
    const skill: ServerProviderSkill = { name: ship, path: "/skills/ship", enabled: true };
    const problem = (
      skills: ReadonlyArray<ServerProviderSkill>,
      context: Partial<Parameters<typeof teamSkillProblem>[1]> = {},
    ) =>
      teamSkillProblem(ship, {
        skills,
        disabledSkills: [],
        scanning: false,
        severalModels: false,
        answeringQuestion: false,
        ...context,
      });
    expect(problem([skill])).toBeNull();
    expect(problem([skill], { scanning: true })).toBeNull();
    expect(problem([], { scanning: true })).toBe("checking");
    expect(problem([{ ...skill, name: "ship" }])).toBe("missing");
    expect(problem([{ ...skill, enabled: false }])).toBe("disabled");
    expect(problem([skill], { disabledSkills: [ship] })).toBe("disabled");
    expect(problem([{ ...skill, userInvocable: false }])).toBe("agent-only");
    expect(problem([skill, { ...skill, path: "/other/ship" }])).toBe("ambiguous");
    expect(problem([skill], { severalModels: true })).toBe("several-models");
  });
});

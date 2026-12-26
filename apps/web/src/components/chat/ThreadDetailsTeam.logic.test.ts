import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTeamActivity } from "./ThreadDetailsTeam.logic";

const run = (ordinal: number, fields: Partial<OrchestrationV2Run> = {}) =>
  ({
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status: "completed",
    startedAt: DateTime.makeUnsafe(ordinal),
    agentTeamId: "crew",
    ...fields,
  }) as OrchestrationV2Run;

/** Tasks start in the order of `at`. */
const task = (
  id: string,
  at: number,
  runOrdinal: number,
  fields: Partial<OrchestrationV2Subagent> = {},
) =>
  ({
    id: NodeId.make(id),
    runId: RunId.make(`run-${runOrdinal}`),
    origin: "app_owned",
    childThreadId: ThreadId.make(`thread-${id}`),
    agentTeamId: "crew",
    status: "completed",
    startedAt: DateTime.makeUnsafe(at),
    ...fields,
  }) as OrchestrationV2Subagent;

/** Waves as `[wave, [[task id, attempt], …] per step]`. */
const outline = (runs: OrchestrationV2Run[], subagents: OrchestrationV2Subagent[]) =>
  deriveTeamActivity({ runs, subagents }).map(({ taskRunId, waves }) => ({
    taskRunId,
    waves: waves.map(({ wave, steps }) => [
      wave,
      steps.map((step) =>
        step.iterations.map((iteration) => [iteration.task.id, iteration.attempt]),
      ),
    ]),
  }));

describe("deriveTeamActivity", () => {
  it("lists one task's work once across its automatic follow-up runs, in waves", () => {
    const review = { key: "review", wave: 2, after: ["build"] };
    expect(
      outline(
        [run(1), run(2, { agentTeamTaskRunId: RunId.make("run-1") })],
        [
          task("build", 1, 1, { teamStep: { key: "build", wave: 1 } }),
          task("docs", 2, 1),
          task("review", 3, 2, { teamStep: review }),
          task("review-again", 4, 2, { teamStep: review }),
          task("question", 5, 2, { childThreadId: ThreadId.make("thread-review") }),
          task("review-late", 6, 2, { teamStep: { key: "review", wave: 4 } }),
        ],
      ),
    ).toEqual([
      {
        taskRunId: "run-1",
        waves: [
          [1, [[["build", 1]]]],
          [
            2,
            [
              [
                ["review", 1],
                ["review-again", 2],
                ["question", null],
              ],
            ],
          ],
          [4, [[["review-late", 3]]]],
          [null, [[["docs", 1]]]],
        ],
      },
    ]);
  });

  it("drops an earlier task once a later turn replaces it, unless its agents still run", () => {
    const earlier = [task("old", 1, 1), task("other-team", 2, 1, { agentTeamId: "solo-crew" })];
    expect(outline([run(1), run(2)], earlier)).toEqual([]);
    expect(outline([run(1), run(2, { agentTeamId: "auto" })], earlier)).toEqual([]);
    expect(
      outline([run(1), run(2)], [task("old", 1, 1, { status: "running" }), task("new", 2, 2)]),
    ).toEqual([
      { taskRunId: "run-2", waves: [[null, [[["new", 1]]]]] },
      { taskRunId: "run-1", waves: [[null, [[["old", 1]]]]] },
    ]);
    // Neither a queued nor a reverted turn has replaced it.
    expect(
      outline([run(1), run(2, { startedAt: null }), run(3, { status: "rolled_back" })], earlier),
    ).toEqual([{ taskRunId: "run-1", waves: [[null, [[["old", 1]]]]] }]);
  });

  it("shows a strategy before it delegates, but not a team that has done nothing", () => {
    expect(deriveTeamActivity({ runs: [run(1)], subagents: [] })).toEqual([]);
    expect(
      deriveTeamActivity({
        runs: [run(1, { status: "running", agentTeamStrategy: "orchestration:ship" })],
        subagents: [],
      }),
    ).toMatchObject([{ strategy: "orchestration:ship", leadActive: true, steps: [] }]);
  });
});

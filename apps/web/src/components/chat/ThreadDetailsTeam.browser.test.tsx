import "~/index.css";
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ projection: null as unknown, enableAgentTeams: true }));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useServerConfigs: (() =>
    new Map([
      [
        "local",
        {
          environment: { capabilities: { agentTeams: true } },
          settings: {
            enableAgentTeams: state.enableAgentTeams,
            agentTeams: [{ id: "crew", name: "Web crew" }],
          },
        },
      ],
    ])) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => new Map(),
}));

import { render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ThreadDetailsTeam } from "./ThreadDetailsTeam";

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("thread-test");
const runId = RunId.make("run");

const task = (
  id: string,
  at: number,
  fields: Partial<OrchestrationV2Subagent>,
): OrchestrationV2Subagent => ({
  id: NodeId.make(id),
  threadId,
  runId,
  parentNodeId: NodeId.make("root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: ThreadId.make(`child-${id}`),
  nativeTaskRef: null,
  prompt: "Private brief for the subagent",
  title: null,
  model: "gpt-5.4",
  agentTeamId: "crew",
  status: "completed",
  result: null,
  startedAt: DateTime.makeUnsafe(at),
  completedAt: DateTime.makeUnsafe(at + 60_000),
  updatedAt: DateTime.makeUnsafe(at + 60_000),
  ...fields,
});

it("shows live work first, then waves with each review attempt, and opens its subagent", async () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.enableAgentTeams = true;
  const review = { key: "review", wave: 2, after: ["build"] };
  state.projection = {
    ...makeThreadProjectionFixture(),
    runs: [
      {
        id: runId,
        ordinal: 1,
        status: "running",
        startedAt: DateTime.makeUnsafe(1),
        agentTeamId: "crew",
        agentTeamStrategy: "orchestration:ship",
      } as OrchestrationV2Run,
    ],
    subagents: [
      task("build", 1_000, {
        title: "Build the form",
        role: "implementation",
        teamStep: { key: "build", wave: 1 },
        result: "Form built.",
      }),
      task("review-1", 2_000, {
        title: "Review the form",
        role: "review",
        teamStep: { ...review, reason: "A second model catches more" },
        executedModel: "gpt-5.4-mini",
        teamTokenUsage: { inputTokens: 782, outputTokens: 54 },
        result: "Two bugs found.",
      }),
      task("review-2", 3_000, {
        title: "Review the form",
        role: "review",
        teamStep: { ...review, attempt: 2 },
        status: "running",
        completedAt: null,
      }),
    ],
  };
  const panel = () => (
    <div style={{ width: 280 }}>
      <ThreadDetailsTeam environmentId={environmentId} threadId={threadId} compact={false} />
    </div>
  );
  await using screen = await render(panel());

  await expect.element(screen.getByRole("heading", { name: "Agent team: Web crew" })).toBeVisible();
  await expect.element(screen.getByText("Strategy: orchestration:ship")).toBeVisible();
  const reviewRow = screen.getByRole("button", { name: /Review the form/ });
  await expect
    .element(reviewRow)
    .toHaveTextContent("Review the formReview · GPT-5.4 · Attempt 2Running");
  expect(screen.container.textContent).not.toContain("Build the form");

  await screen.getByRole("button", { name: "Expand team tasks, 1 of 2 completed" }).click();
  await expect.element(screen.getByRole("heading", { name: "Wave 1" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Build the form/ })).toBeVisible();
  await reviewRow.click();
  await expect.element(screen.getByText("Subagent's report: Two bugs found.")).toBeVisible();
  await expect
    .element(screen.getByText("Lead's reason: A second model catches more"))
    .toBeVisible();
  await expect.element(screen.getByText("Uses results from: Build the form").first()).toBeVisible();
  await expect.element(screen.getByText(/^Model the provider reported:/)).toBeVisible();
  await expect.element(screen.getByText("Agent tokens · 782 in · 54 out")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Token count unavailable");
  expect(screen.container.textContent).not.toContain("Private brief");
  expect(screen.container.firstElementChild!.scrollWidth).toBe(280);

  await screen.getByRole("button", { name: "Open subagent" }).first().click();
  expect(
    selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      scopeThreadRef(environmentId, threadId),
    ).surfaces,
  ).toMatchObject([{ kind: "thread", threadId: "child-review-1" }]);

  state.enableAgentTeams = false;
  await screen.rerender(panel());
  expect(screen.container.textContent).toBe("");
});

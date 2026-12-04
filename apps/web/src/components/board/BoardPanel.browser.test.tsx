import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2BoardCard,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const lead = threadWithHistory("lead", 1);
const AT = "2026-11-18T10:00:00.000Z";

const card = (
  threadId: string,
  title: string,
  overrides: Partial<OrchestrationV2BoardCard>,
): OrchestrationV2BoardCard => ({
  threadId: ThreadId.make(threadId),
  title,
  brief: null,
  stage: "in_progress",
  state: "working",
  activity: null,
  pendingRequestKind: null,
  pullRequests: [],
  archived: false,
  ...overrides,
});

const topic = (id: string, authorThreadId: string, title: string, text: string) => ({
  id,
  leadThreadId: lead.id,
  title,
  text,
  authorThreadId: ThreadId.make(authorThreadId),
  lastEditorThreadId: ThreadId.make(authorThreadId),
  editCount: 0,
  orderKey: id,
  createdAt: AT,
  updatedAt: AT,
  authorInGroup: true,
});

const board = (cards: ReadonlyArray<OrchestrationV2BoardCard> | undefined, topics: unknown[]) => ({
  leadThreadId: lead.id,
  viewedAt: null,
  topics,
  ...(cards === undefined ? {} : { cards }),
});

// The board panel is reached through the app, which owns the connection its query reads.
async function boardRoute() {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, lead.id), "board");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${lead.id}`] }),
  );
  await router.load();
  return router;
}

it("draws cards under their stages and hides Done", async () => {
  using _environment = installFakeEnvironment([lead]);
  using _board = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadBoard, () =>
    Effect.succeed(
      board(
        [
          card("worker-a", "Approve the migration", {
            stage: "needs_you",
            state: "needs_input",
            pendingRequestKind: "command",
          }),
          card("worker-b", "Write the importer", { stage: "in_progress" }),
          card("worker-c", "Ship the docs", { stage: "done", state: "done" }),
        ],
        [],
      ),
    ),
  );
  const router = await boardRoute();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByRole("heading", { name: /Waiting for you/ })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: /In progress/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Approve the migration" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Write the importer" })).toBeVisible();
  await expect.element(page.getByText("waiting for approval")).toBeVisible();

  const doneHeader = page.getByRole("button", { name: /^Done/ });
  await expect.element(doneHeader).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByRole("button", { name: "Ship the docs" })).not.toBeInTheDocument();
  await userEvent.click(doneHeader);
  await expect.element(doneHeader).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByRole("button", { name: "Ship the docs" })).toBeVisible();
});

it("shows a worker's question on its card", async () => {
  using _environment = installFakeEnvironment([lead]);
  using _board = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadBoard, () =>
    Effect.succeed(
      board(
        [
          card("worker-a", "Pick the base", {
            stage: "needs_you",
            state: "needs_input",
            question: { askedOf: "user", text: "Which base branch?" },
          }),
        ],
        [],
      ),
    ),
  );
  const router = await boardRoute();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByRole("heading", { name: /Waiting for you/ })).toBeVisible();
  const workerCard = page.getByRole("listitem", { name: "Pick the base board card" });
  await expect.element(workerCard.getByText(/Which base branch\?/)).toBeVisible();
});

it("puts a worker's topic on its card and the lead's under Group notes", async () => {
  using _environment = installFakeEnvironment([lead]);
  using _board = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadBoard, () =>
    Effect.succeed(
      board(
        [card("worker-a", "Write the importer", { brief: "Import the legacy rows." })],
        [
          topic("t-worker", "worker-a", "Importer status", "Rows parse, writes pending."),
          topic("t-lead", lead.id, "Release plan", "Ship on Friday."),
        ],
      ),
    ),
  );
  const router = await boardRoute();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const workerCard = page.getByRole("listitem", { name: "Write the importer board card" });
  await expect.element(workerCard).toBeVisible();
  await expect.element(workerCard.getByText("Rows parse, writes pending.")).toBeVisible();
  await expect.element(workerCard.getByText("Ship on Friday.")).not.toBeInTheDocument();
  await expect.element(workerCard.getByText("Author left the group")).not.toBeInTheDocument();

  await expect.element(page.getByRole("heading", { name: "Group notes" })).toBeVisible();
  const note = page.getByRole("listitem", { name: "Release plan board topic" });
  await expect.element(note.getByText("Ship on Friday.")).toBeVisible();
});

it("falls back to topics without cards", async () => {
  using _environment = installFakeEnvironment([lead]);
  using _board = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadBoard, () =>
    Effect.succeed(board(undefined, [topic("t-lead", lead.id, "Release plan", "Ship on Friday.")])),
  );
  const router = await boardRoute();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const note = page.getByRole("listitem", { name: "Release plan board topic" });
  await expect.element(note.getByText("Ship on Friday.")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Group notes" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: /In progress/ })).not.toBeInTheDocument();
});

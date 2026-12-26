import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadNote } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ notesAtom: null as unknown }));

vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useQuietThreadShells: () => [
    { environmentId: "env", id: "alpha", title: "Alpha thread" },
    { environmentId: "env", id: "beta", title: "Beta thread" },
  ],
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useEnvironment: () => null,
}));
vi.mock("~/state/orchestration", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/orchestration")>();
  return {
    ...original,
    orchestrationEnvironment: {
      ...original.orchestrationEnvironment,
      threadNotes: () => state.notesAtom,
    },
  };
});

import { PendingAgentNotes } from "./PendingAgentNotes";

const environmentId = EnvironmentId.make("env");
const threadRef = { environmentId, threadId: ThreadId.make("receiver") };

function note(id: string, sender: string, text: string): OrchestrationV2ThreadNote {
  return {
    id,
    threadId: threadRef.threadId,
    senderThreadId: ThreadId.make(sender),
    text,
    createdAt: "2026-12-03T00:00:00.000Z",
    deliveredRunId: null,
    deliveredAt: null,
  };
}

function setup() {
  const notes = [
    note("1", "alpha", "First note"),
    note("2", "alpha", "Second note"),
    note("3", "beta", "Third note"),
  ];
  state.notesAtom = Atom.make(AsyncResult.success({ notes }));
  return (
    <PendingAgentNotes
      threadRef={threadRef}
      count={notes.length}
      updatedAt="2026-12-03T00:00:00.000Z"
      cwd={undefined}
      onOpenThread={() => undefined}
    />
  );
}

it("shows one collapsed row with the count", async () => {
  await using screen = await render(setup());
  await expect
    .element(screen.getByRole("button", { name: "Agents · 3 messages" }))
    .toBeInTheDocument();
  await expect.element(screen.getByText("First note")).not.toBeInTheDocument();
});

it("expands to the notes on click", async () => {
  await using screen = await render(setup());
  await screen.getByRole("button", { name: "Agents · 3 messages" }).click();
  await expect.element(screen.getByText("First note")).toBeVisible();
  await expect.element(screen.getByText("Second note")).toBeVisible();
  await expect.element(screen.getByText("Third note")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Alpha thread" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Beta thread" })).toBeVisible();
});

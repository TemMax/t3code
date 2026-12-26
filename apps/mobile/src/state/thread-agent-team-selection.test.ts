import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { teamFlowPick } from "@t3tools/contracts/teamFlow";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

type Reply = AsyncResult.Success<{ readonly sequence: number }> | AsyncResult.Failure<never, Error>;

const state = vi.hoisted(() => ({
  update: vi.fn<(input: unknown) => Promise<unknown>>(),
  alert: vi.fn(),
  connected: true,
  queued: false,
  snapshot: null as unknown as Atom.Writable<{ readonly snapshotSequence: number } | null>,
}));

vi.mock("../components/ui/Dialog", () => ({ alert: state.alert }));
vi.mock("./session", () => ({ readEnvironmentScope: () => state.connected }));
vi.mock("./use-thread-outbox", () => ({ threadHasQueuedMessages: () => state.queued }));
vi.mock("./server", () => {
  const config = Atom.make({
    environment: { capabilities: { agentTeams: true } },
    settings: { enableAgentTeams: true },
  });
  return { serverEnvironment: { configValueAtom: () => config } };
});
vi.mock("./threads", async () => {
  const Effect = await import("effect/Effect");
  state.snapshot = Atom.make<{ readonly snapshotSequence: number } | null>(null).pipe(
    Atom.keepAlive,
  );
  return {
    threadEnvironment: {
      snapshotAtom: () => state.snapshot,
      updateMetadata: {
        label: "command",
        run: (_registry: unknown, input: unknown) =>
          Effect.promise(() => state.update(input) as Promise<Reply>).pipe(
            Effect.flatMap((reply) =>
              reply._tag === "Failure"
                ? Effect.failCause(reply.cause)
                : Effect.succeed(reply.value),
            ),
          ),
      },
    },
  };
});

import { appAtomRegistry } from "./atom-registry";
import { selectThreadAgentTeam } from "./thread-agent-team-selection";
import { composerDraftsAtom, getComposerDraftSnapshot } from "./use-composer-drafts";

const environmentId = EnvironmentId.make("environment");
const first = { environmentId, threadId: ThreadId.make("first") };
const second = { environmentId, threadId: ThreadId.make("second") };
const pickOf = (ref: typeof first) =>
  getComposerDraftSnapshot(`${ref.environmentId}:${ref.threadId}`).agentTeamId;
const saved = (sequence: number) => AsyncResult.success({ sequence });
const showUpTo = (snapshotSequence: number) =>
  appAtomRegistry.set(state.snapshot, { snapshotSequence });

/** Holds each update's reply until the test sends it. */
function holdReplies() {
  const replies: Array<(reply: Reply) => void> = [];
  state.update.mockImplementation(
    () => new Promise((resolve) => replies.push(resolve as (reply: Reply) => void)),
  );
  return replies;
}

beforeEach(() => {
  state.connected = true;
  state.queued = false;
  state.update.mockReset().mockResolvedValue(saved(1));
  state.alert.mockReset();
  appAtomRegistry.set(composerDraftsAtom, {});
  showUpTo(0);
});

it("switches one thread's team and leaves another thread's pick and messages alone", async () => {
  state.connected = false;
  selectThreadAgentTeam(second, "solo");
  state.connected = true;

  selectThreadAgentTeam(first, "team-web");

  expect(state.update.mock.calls).toEqual([
    [{ environmentId, input: { threadId: first.threadId, agentTeamId: "team-web" } }],
  ]);
  showUpTo(1);
  await vi.waitFor(() => expect(pickOf(first)).toBeUndefined());
  expect(pickOf(second)).toBe("solo");
});

it("keeps a newer pick of the same team when an older pick's reply arrives", async () => {
  const replies = holdReplies();
  selectThreadAgentTeam(first, "team-web");
  selectThreadAgentTeam(first, "auto");
  selectThreadAgentTeam(first, "team-web");
  showUpTo(2);

  replies[0]!(saved(1));
  replies[1]!(saved(2));
  // A third, refused reply settles after both; only it belongs to the pick on screen.
  replies[2]!(AsyncResult.failure(Cause.fail(new Error("Server refused"))));

  await vi.waitFor(() => expect(state.alert).toHaveBeenCalledOnce());
  expect(pickOf(first)).toBe("team-web");
});

it("shows a saved pick until the thread list includes it, unless a newer one replaced it", async () => {
  const replies = holdReplies();
  selectThreadAgentTeam(first, "team-web");
  selectThreadAgentTeam(second, "team-web");
  replies[0]!(saved(5));
  // Already listed, so this reply, which follows the first one, releases its pick at once.
  replies[1]!(saved(0));
  await vi.waitFor(() => expect(pickOf(second)).toBeUndefined());
  expect(pickOf(first)).toBe("team-web");

  // The same team again, picked after a queued message that sets another one.
  state.queued = true;
  selectThreadAgentTeam(first, "team-web");
  showUpTo(5);
  expect(pickOf(first)).toBe("team-web");

  state.queued = false;
  selectThreadAgentTeam(first, "solo");
  replies[2]!(saved(7));
  selectThreadAgentTeam(second, "solo");
  replies[3]!(saved(0));
  await vi.waitFor(() => expect(pickOf(second)).toBeUndefined());
  showUpTo(6);
  expect(pickOf(first)).toBe("solo");
  showUpTo(7);
  expect(pickOf(first)).toBeUndefined();
});

it("moves a thread to a newer version only when picked, and not past messages still queued", async () => {
  const pinned = teamFlowPick("review", 1);
  const latest = teamFlowPick("review", 2);
  selectThreadAgentTeam(first, pinned);
  showUpTo(1);
  await vi.waitFor(() => expect(pickOf(first)).toBeUndefined());

  // The queued messages keep the version the thread holds; the next one carries the update.
  state.queued = true;
  selectThreadAgentTeam(first, latest);
  expect(state.update).toHaveBeenCalledOnce();
  expect(pickOf(first)).toBe(latest);

  state.queued = false;
  selectThreadAgentTeam(first, latest);
  expect(state.update.mock.calls.map(([input]) => input)).toEqual([
    { environmentId, input: { threadId: first.threadId, agentTeamId: pinned } },
    { environmentId, input: { threadId: first.threadId, agentTeamId: latest } },
  ]);
});

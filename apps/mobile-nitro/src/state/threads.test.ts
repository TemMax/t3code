import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { teamFlowPick } from "@t3tools/contracts/teamFlow";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

type Shell = { readonly id: string; readonly source: { readonly agentTeamId?: string } };
type Command = {
  readonly threadId: string;
  readonly agentTeamId?: string;
  readonly message?: { readonly text: string };
  readonly bootstrap?: { readonly agentTeamId?: string };
};

const state = vi.hoisted(() => ({
  sent: [] as Array<{ readonly kind: string; readonly input: Command }>,
  answer: vi.fn<(kind: string) => Promise<unknown>>(),
  alert: vi.fn<(title: string, message: string) => Promise<number>>(),
  teams: [] as ReadonlyArray<{ readonly id: string }>,
  granted: true,
  teamFlows: true,
  enabled: null as unknown as Atom.Writable<boolean>,
  connected: null as unknown as Atom.Writable<boolean>,
  snapshot: null as unknown as Atom.Writable<{ readonly snapshotSequence: number } | null>,
  shellAtom: null as unknown as (ref: { readonly threadId: string }) => Atom.Writable<Shell | null>,
}));

vi.mock("@t3tools/client-runtime/state/projects", () => ({
  createEnvironmentProjectAtoms: () => ({
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  }),
  isScratchProject: () => true,
}));
vi.mock("@t3tools/client-runtime/state/shell", () => ({
  createSteadyShellAtoms: () => ({}),
}));
vi.mock("@t3tools/client-runtime/state/thread-requests", () => ({
  createChildThreadApprovalsAtom: () => () => null,
  createChildThreadCardsAtom: () => () => null,
  createChildThreadQuestionsAtom: () => () => null,
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (_registry: unknown, kind: string, { input }: { readonly input: Command }) => {
    state.sent.push({ kind, input });
    return state.answer(kind);
  },
}));
vi.mock("@t3tools/client-runtime/state/threads", () => {
  const shells = Atom.family((id: string) =>
    Atom.make<Shell | null>({ id, source: {} }).pipe(Atom.keepAlive),
  );
  state.shellAtom = (ref) => shells(ref.threadId);
  state.snapshot = Atom.make<{ readonly snapshotSequence: number } | null>(null).pipe(
    Atom.keepAlive,
  );
  const details = Atom.family((_id: string) =>
    Atom.make({
      projection: {
        thread: {
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        runs: [],
      },
    }),
  );
  return {
    createEnvironmentThreadStateAtoms: () => ({}),
    createOlderSettledThreadAtoms: () => ({}),
    createEnvironmentThreadDetailAtoms: () => ({
      threadAtom: (ref: { readonly threadId: string }) => details(ref.threadId),
    }),
    createThreadFamilyAtoms: () => ({}),
    createThreadEnvironmentAtoms: () => ({
      updateMetadata: "team",
      startTurn: "turn",
      snapshotAtom: () => state.snapshot,
    }),
    createEnvironmentThreadShellAtoms: () => ({
      threadShellAtom: state.shellAtom,
      threadShellsAtom: Atom.make([]),
    }),
  };
});
vi.mock("../connection/appStateWakeups.ts", () => ({}));
vi.mock("../connection/runtime.ts", async () => {
  const { OutboxPairings } = await import("../connection/storage.ts");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(
        OutboxPairings,
        Effect.succeed(new Map([[EnvironmentId.make("environment"), null]])),
      ),
    ),
  };
});
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../platform/deviceSignals.ts", () => ({}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "uuid",
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    writeCacheFile: async () => {},
  }),
}));
vi.mock("../ui/uikit.ts", () => ({ alert: state.alert, showAlert: state.alert }));
vi.mock("./composerAttachments.ts", () => ({
  discardAttachmentFiles: () => {},
  unsentAttachmentsAtom: Atom.make<ReadonlyArray<unknown>>([]),
  uploadAttachmentsForSend: async () => ({ _tag: "Uploaded", references: [] }),
}));
vi.mock("./environments.ts", () => {
  const live = Atom.make("live");
  return {
    environmentCatalog: {},
    environmentPresentations: {},
    environmentShell: { statusAtom: () => live },
  };
});
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ followUpBehavior: "queue", useLastProjectForNewThreads: false }),
  savePreferences: async () => {},
}));
vi.mock("./reviewComments.ts", () => ({
  takeReviewComments: (_key: unknown, text: string) => ({
    text,
    restore: () => {},
    commit: () => {},
  }),
  waitForReviewCommentsLoaded: async () => {},
}));
vi.mock("./server.ts", () => {
  state.enabled = Atom.make(true).pipe(Atom.keepAlive);
  const configAtom = Atom.make((get) => ({
    environment: {
      capabilities: {
        agentTeams: true,
        get teamFlows() {
          return state.teamFlows;
        },
      },
    },
    settings: {
      enableAgentTeams: get(state.enabled),
      get agentTeams() {
        return state.teams;
      },
    },
  }));
  const session = Atom.make(null);
  return {
    serverEnvironment: { configValueAtom: () => configAtom },
    environmentSession: { sessionStateAtom: () => session },
    sessionHasScope: () => true,
    readEnvironmentScope: () => state.granted,
  };
});
vi.mock("./threadList.ts", () => {
  state.connected = Atom.make(false).pipe(Atom.keepAlive);
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make((get) =>
        get(state.connected)
          ? [{ environmentId: "environment", connectionState: "connected" }]
          : [],
      ),
    },
  };
});
vi.mock("./vcs.ts", () => ({ gitEnvironment: {} }));

import { startNewChat } from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { pendingTasksAtom, retryQueuedChat, threadOutboxAtom } from "./threadOutbox.ts";
import {
  composerSettingsAtom,
  selectThreadAgentTeam,
  selectThreadModel,
  sendMessage,
  setComposerRuntimeMode,
} from "./threads.ts";

const environmentId = EnvironmentId.make("environment");
const refs = (test: string) => ({
  first: { environmentId, threadId: ThreadId.make(`${test}-first`) },
  second: { environmentId, threadId: ThreadId.make(`${test}-second`) },
});
const pickOf = (ref: ReturnType<typeof refs>["first"]) =>
  appAtomRegistry.get(composerSettingsAtom(ref)).agentTeam?.id;
const accepted = (sequence = 0) => AsyncResult.success({ sequence });
const refused = () => AsyncResult.failure(Cause.fail(new Error("Server refused")));
const showUpTo = (snapshotSequence: number) =>
  appAtomRegistry.set(state.snapshot, { snapshotSequence });
const steps = () =>
  state.sent.map(({ kind, input }) => [
    kind,
    input.threadId,
    input.agentTeamId ?? input.message?.text,
  ]);

/** Holds every command; each `next()` waits for one to be sent and returns how to answer it. */
function holdCommands() {
  const held: Array<(result: unknown) => void> = [];
  let arrived = Promise.withResolvers<void>();
  state.answer.mockImplementation(
    () =>
      new Promise((resolve) => {
        held.push(resolve);
        arrived.resolve();
      }),
  );
  return async () => {
    if (held.length === 0) await arrived.promise;
    arrived = Promise.withResolvers<void>();
    return held.shift()!;
  };
}

beforeEach(() => {
  state.sent = [];
  state.teams = [{ id: "team-web" }];
  state.granted = true;
  state.teamFlows = true;
  appAtomRegistry.set(state.enabled, true);
  appAtomRegistry.set(state.connected, false);
  appAtomRegistry.set(threadOutboxAtom, []);
  state.answer.mockReset().mockResolvedValue(accepted());
  state.alert.mockReset().mockResolvedValue(0);
  showUpTo(0);
});

it("saves one thread's team before its turn and leaves another thread alone", async () => {
  const { first, second } = refs("saved");
  const alerted = new Promise<string>((resolve) =>
    state.alert.mockImplementation(async (_title, message) => {
      resolve(message);
      return 0;
    }),
  );
  state.answer.mockResolvedValueOnce(refused());
  selectThreadAgentTeam(first, "team-web");
  expect(await alerted).toContain("Server refused");
  state.answer.mockResolvedValue(accepted(5));
  await sendMessage({ ...second, text: "other" });
  await sendMessage({ ...first, text: "mine" });

  expect(steps()).toEqual([
    ["team", first.threadId, "team-web"],
    ["turn", second.threadId, "other"],
    ["team", first.threadId, "team-web"],
    ["turn", first.threadId, "mine"],
  ]);
  expect(pickOf(second)).toBeUndefined();
  // The reply came before the thread list's update.
  showUpTo(4);
  expect(pickOf(first)).toBe("team-web");
  showUpTo(5);
  expect(pickOf(first)).toBeUndefined();
});

it("starts no turn when the team cannot be saved or was deleted", async () => {
  const { first } = refs("refused");
  state.answer.mockImplementation(async (kind) => (kind === "team" ? refused() : accepted()));
  selectThreadAgentTeam(first, "team-web");
  expect((await sendMessage({ ...first, text: "hello" }))?._tag).toBe("Failure");

  state.teams = [];
  expect((await sendMessage({ ...first, text: "hello" }))?._tag).toBe("Failure");
  expect(state.sent.filter(({ kind }) => kind === "turn")).toEqual([]);
  expect(pickOf(first)).toBe("team-web");
});

it("keeps a team picked during a send off that message's turn", async () => {
  const { first } = refs("switched");
  const next = holdCommands();
  selectThreadAgentTeam(first, "team-web");
  const saved = await next();
  const sending = sendMessage({ ...first, text: "hello", compactFirst: true });
  selectThreadAgentTeam(first, "solo");
  saved(accepted());
  (await next())(accepted());
  const compacted = await next();
  // Replaces the pick still waiting for the send, which then never reaches the server.
  selectThreadAgentTeam(first, "auto");
  compacted(accepted());
  const sent = await next();
  expect(steps().at(-1)).toEqual(["turn", first.threadId, "hello"]);
  sent(accepted());
  expect((await sending)?._tag).toBe("Success");
  (await next())(refused());

  expect(steps().map(([, , what]) => what)).toEqual([
    "team-web",
    "team-web",
    "/compact",
    "hello",
    "auto",
  ]);
  expect(pickOf(first)).toBe("auto");
});

it("keeps a team picked offline for the next message", async () => {
  const { first } = refs("offline");
  state.granted = false;
  selectThreadAgentTeam(first, "solo");
  expect(state.sent).toEqual([]);
  expect(pickOf(first)).toBe("solo");
});

it("sends without the saved pick while teams are off and takes it up again after", async () => {
  const { first } = refs("off");
  state.granted = false;
  selectThreadAgentTeam(first, "team-gone");
  state.granted = true;
  appAtomRegistry.set(state.enabled, false);
  expect((await sendMessage({ ...first, text: "plain" }))?._tag).toBe("Success");
  expect(steps()).toEqual([["turn", first.threadId, "plain"]]);
  expect(pickOf(first)).toBe("team-gone");

  state.teams = [{ id: "team-gone" }];
  appAtomRegistry.set(state.enabled, true);
  await sendMessage({ ...first, text: "led" });
  expect(steps().slice(1)).toEqual([
    ["team", first.threadId, "team-gone"],
    ["turn", first.threadId, "led"],
  ]);
});

it("saves no team once teams are turned off behind an earlier send", async () => {
  const { first } = refs("off-waiting");
  const next = holdCommands();
  const earlier = sendMessage({ ...first, text: "one" });
  const sent = await next();
  selectThreadAgentTeam(first, "team-web");
  const later = sendMessage({ ...first, text: "two" });
  appAtomRegistry.set(state.enabled, false);
  sent(accepted());
  (await next())(accepted());
  await Promise.all([earlier, later]);
  expect(steps().map(([kind]) => kind)).toEqual(["turn", "turn"]);
  expect(pickOf(first)).toBe("team-web");
});

async function queueTeamChat(ref: ReturnType<typeof refs>["first"]) {
  appAtomRegistry.set(state.shellAtom(ref), null);
  selectThreadModel(ref, { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" });
  setComposerRuntimeMode(ref, "full-access");
  selectThreadAgentTeam(ref, "team-web");
  const started = await startNewChat({
    draft: {
      ...ref,
      projectId: ProjectId.make("project"),
      workspaceMode: "local",
      baseBranch: null,
      startFromOrigin: false,
      repositories: null,
    },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: true,
    tracksGitRepositories: false,
  });
  expect(started).toEqual({ failure: null, queued: true });
}

it("keeps a failed chat unsent until Retry, which sends without the deleted team when teams are off", async () => {
  const { first: ref } = refs("released");
  await queueTeamChat(ref);
  state.teams = [];
  appAtomRegistry.set(state.connected, true);
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(pendingTasksAtom)).toMatchObject([{ failure: expect.any(String) }]),
  );
  appAtomRegistry.set(state.connected, false);
  appAtomRegistry.set(state.enabled, false);
  appAtomRegistry.set(state.connected, true);
  const [failed] = appAtomRegistry.get(pendingTasksAtom);
  expect(failed?.failure).toEqual(expect.any(String));
  expect(state.sent).toEqual([]);
  await retryQueuedChat(failed!.messageId);
  await vi.waitFor(() => expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([]));
  expect(steps()).toEqual([["turn", ref.threadId, "hello"]]);
  expect(state.sent[0]?.input.bootstrap).not.toHaveProperty("agentTeamId");
});

it("frees a queued chat's thread from its deleted team once the chat goes with Auto", async () => {
  const { first: ref } = refs("queued");
  await queueTeamChat(ref);

  state.teams = [];
  appAtomRegistry.set(state.connected, true);
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(threadOutboxAtom)).toMatchObject([
      { agentTeamId: "team-web", failure: expect.any(String) },
    ]),
  );
  const [chat] = appAtomRegistry.get(threadOutboxAtom);
  expect(state.sent).toEqual([]);

  const next = holdCommands();
  await retryQueuedChat(chat!.messageId, "auto");
  const launched = await next();
  expect(state.sent[0]?.input.bootstrap?.agentTeamId).toBe("auto");
  appAtomRegistry.set(state.shellAtom(ref), { id: ref.threadId, source: { agentTeamId: "auto" } });
  launched(accepted());

  const sending = sendMessage({ ...ref, text: "again" });
  (await next())(accepted());
  expect((await sending)?._tag).toBe("Success");
  expect(steps()).toEqual([
    ["turn", ref.threadId, "hello"],
    ["turn", ref.threadId, "again"],
  ]);
});

it("sends a message on its pinned version and moves to a newer one only for later messages", async () => {
  const { first } = refs("version");
  const pinned = teamFlowPick("review", 1);
  const latest = teamFlowPick("review", 2);
  const next = holdCommands();
  selectThreadAgentTeam(first, pinned);
  const saved = await next();
  const sending = sendMessage({ ...first, text: "on v1" });
  // Picked while that message is on its way: it reaches only the messages after it.
  selectThreadAgentTeam(first, latest);
  saved(accepted());
  (await next())(accepted());
  (await next())(accepted());
  expect((await sending)?._tag).toBe("Success");
  (await next())(accepted());

  expect(steps()).toEqual([
    ["team", first.threadId, pinned],
    ["team", first.threadId, pinned],
    ["turn", first.threadId, "on v1"],
    ["team", first.threadId, latest],
  ]);
});

it("sends no version pick to a server that would take it for a named team", async () => {
  const { first } = refs("older-server");
  state.teamFlows = false;
  state.granted = false;
  selectThreadAgentTeam(first, teamFlowPick("review", 1));
  state.granted = true;
  expect((await sendMessage({ ...first, text: "hello" }))?._tag).toBe("Failure");
  expect(state.sent).toEqual([]);
});

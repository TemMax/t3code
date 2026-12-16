import { EnvironmentId, ProjectId, teamFlowPick, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat } = vi.hoisted(() => ({
  enqueueNewChat: vi.fn(
    async (_chat: { readonly pullRequestReference?: string; readonly agentTeamId?: string }) => ({
      queued: true,
    }),
  ),
}));

vi.mock("../platform/native.ts", () => ({ randomUUID: () => "thread" }));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ useLastProjectForNewThreads: false, lastThreadProject: null }),
  savePreferences: async () => {},
}));
vi.mock("./server.ts", () => ({ serverEnvironment: { configValueAtom: () => Atom.make(null) } }));
vi.mock("./reviewComments.ts", () => ({
  takeReviewComments: (_key: unknown, text: string) => ({ text, restore: () => {} }),
}));
vi.mock("./threadOutbox.ts", () => ({ enqueueNewChat }));
vi.mock("./threads.ts", () => ({
  composerSettingsAtom: ({ threadId }: { readonly threadId: string }) =>
    Atom.make({
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      ...(threadId === "team-thread"
        ? { agentTeam: { id: "team-web" } }
        : threadId === "flow-thread"
          ? { agentTeam: { id: "flow:review@1" } }
          : {}),
    }),
  clearAgentTeamPick: () => {},
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import {
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";

const pullRequestReference = "https://github.com/acme/repo/pull/123";

const beginDraft = () =>
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });

beforeEach(() => {
  enqueueNewChat.mockClear();
  beginDraft();
});

const send = (overrides: { readonly isGitRepo?: boolean; readonly threadId?: string } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make(overrides.threadId ?? "thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request when the draft switches back to a new worktree", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("sends each draft's own agent team with its thread", async () => {
  await send({ threadId: "team-thread" });
  beginDraft();
  await send();
  // A version pick goes out as picked, whatever version is latest by then.
  beginDraft();
  await send({ threadId: "flow-thread" });
  expect(enqueueNewChat.mock.calls.map(([chat]) => chat.agentTeamId)).toEqual([
    "team-web",
    undefined,
    teamFlowPick("review", 1),
  ]);
});

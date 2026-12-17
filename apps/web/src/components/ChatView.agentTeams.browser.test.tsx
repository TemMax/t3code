import { createMemoryHistory } from "@tanstack/react-router";
import { useRightPanelStore } from "~/rightPanelStore";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AgentTeam,
  exportTeamFlowFile,
  type TeamFlow,
  type TeamFlowProposal,
  TeamFlowProposalError,
  type TeamFlowProposalInput,
  type TeamFlowProgress,
  type TeamFlowStepProgress,
  type TeamFlowVersion,
  teamFlowScriptApprovalQuestion,
  teamFlowPick,
  validateTeamFlow,
  MAX_AGENT_TEAMS,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ServerSettingsError,
  type ServerSettingsPatch,
  ThreadId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../index.css";

import { AppRoot } from "~/AppRoot";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { TeamFlowStudio } from "./agent-teams/TeamFlowStudio";
import type { TeamFlowProposeReply, TeamFlowProposeRequest } from "./agent-teams/TeamFlowChat";
import {
  createUnpublishedDraft,
  discardTeamFlowDraft,
  editTeamFlowDraft,
  ensurePublishedDraft,
  getTeamFlowDraft,
  isTeamFlowDraftDirty,
  namedTeamDraftKey,
  openTeamFlowStudio,
  teamFlowDraftKey,
} from "./agent-teams/teamFlowDrafts";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import "~/components/chat/ComposerAgentTeamDialog";
import "~/components/settings/AgentTeamsSettingsPanel";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { readAttachmentUpload } from "~/lib/attachmentUploadQueue";
import { getRouter } from "~/router";
import {
  answerRpc,
  CODEX_PROVIDER,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  publishServerSettings,
  setTeamFlows,
  threadWithHistory,
  updateFakeThread,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const codex = ProviderInstanceId.make("codex");
const lead = {
  instanceId: codex,
  model: "gpt-5.5",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const crew: AgentTeam = {
  id: "team-crew",
  name: "Feature crew",
  lead,
  members: [
    {
      role: "review",
      name: "Careful reviewer",
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
      required: true,
    },
  ],
};
// A lead's saved effort is sent only to a model that offers it.
const codexWithEffort = {
  ...CODEX_PROVIDER,
  skills: [
    { name: "orchestration:ship", path: "/skills/ship/SKILL.md", enabled: true },
    { name: "orchestration:auto-ship", path: "/skills/auto-ship/SKILL.md", enabled: false },
  ],
  models: CODEX_PROVIDER.models.map((model) => ({
    ...model,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
  })),
};
/** The one Claude account a template can settle its models on. */
const claudeForTemplates = {
  ...CODEX_PROVIDER,
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: "claudeAgent",
  models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
  })),
};
const first = threadWithHistory("thread-team-first", 1);
const second = threadWithHistory("thread-team-second", 1);
const third = threadWithHistory("thread-team-third", 1);
const fourth = threadWithHistory("thread-team-fourth", 1);
const fifth = threadWithHistory("thread-team-fifth", 1);
const approvalHistory = threadWithHistory("thread-team-approval", 1);
const approval: FakeThread = {
  ...approvalHistory,
  items: [
    ...approvalHistory.items,
    {
      ...approvalHistory.items[0]!,
      id: TurnItemId.make("team-approval-item"),
      ordinal: 2,
      type: "approval_request",
      requestId: RuntimeRequestId.make("team-approval"),
      requestKind: "command",
      prompt: "Run the release script?",
    } as FakeThread["items"][number],
  ],
  runtimeRequests: [
    {
      id: RuntimeRequestId.make("team-approval"),
      nodeId: NodeId.make("team-approval-node"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("team-approval-session"),
      },
      createdAt: approvalHistory.runs[0]!.requestedAt,
      resolvedAt: null,
    },
  ],
};

// A thread running v1 of the team graph "flow-1"; tests push its later states.
const flowHistory = threadWithHistory("thread-team-flow", 1);
const flowRunId = flowHistory.runs[0]!.id;
const flowStep = (
  nodeId: string,
  attempt: number,
  status: TeamFlowStepProgress["status"],
  fields: Partial<TeamFlowStepProgress> = {},
): TeamFlowStepProgress => ({
  key: `${nodeId}#${attempt}`,
  nodeId,
  attempt,
  status,
  startedAt: "2026-12-15T10:00:00.000Z",
  ...(status === "running" || status === "pending"
    ? {}
    : { completedAt: "2026-12-15T10:00:42.000Z" }),
  ...fields,
});
const flowThreadAt = (
  status: TeamFlowProgress["status"],
  steps: ReadonlyArray<TeamFlowStepProgress>,
  version = 1,
): FakeThread => ({
  ...flowHistory,
  runs: [
    {
      ...flowHistory.runs[0]!,
      agentTeamId: teamFlowPick("flow-1", 1),
      ...(status === "completed" ? {} : { status: "running" as const, completedAt: null }),
      teamFlow: {
        flowId: "flow-1",
        version,
        status,
        steps: [...steps],
        edges: [],
        startedAt: "2026-12-15T10:00:00.000Z",
        updatedAt: "2026-12-15T10:01:00.000Z",
      },
    },
  ],
});
const flowRunning = flowThreadAt("running", [
  flowStep("start", 1, "completed"),
  flowStep("build", 1, "running", { threadId: ThreadId.make("thread-team-flow-build") }),
]);
const flowApprovalHistory = threadWithHistory("thread-team-flow-approval", 1);
const flowApprovalId = RuntimeRequestId.make(
  `team-flow-approval:${flowApprovalHistory.runs[0]!.id}:approve#1`,
);
const flowApproval: FakeThread = {
  ...flowApprovalHistory,
  items: [
    ...flowApprovalHistory.items,
    {
      ...flowApprovalHistory.items[0]!,
      id: TurnItemId.make("team-flow-approval-item"),
      ordinal: 2,
      type: "approval_request",
      status: "waiting",
      title: "Your approval",
      requestId: flowApprovalId,
      requestKind: "permission",
      prompt: "Ship the release to everyone?",
    } as FakeThread["items"][number],
  ],
  runtimeRequests: [
    {
      id: flowApprovalId,
      nodeId: NodeId.make("team-flow-approval-node"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "permission",
      status: "pending",
      responseCapability: { type: "not_resumable", reason: "Only a person decides." },
      createdAt: flowApprovalHistory.runs[0]!.requestedAt,
      resolvedAt: null,
    },
  ],
};

type TeamFlowLibrary = NonNullable<Parameters<typeof installFakeEnvironment>[1]>["teamFlows"];

async function install(
  teams: ReadonlyArray<AgentTeam>,
  enableAgentTeams = true,
  teamFlows?: TeamFlowLibrary,
  size = { width: 1280, height: 900 },
  teamFlowExecution = false,
) {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  // Wide enough for the chip next to the model and the settings sidebar beside its page.
  await page.viewport(size.width, size.height);
  localStorage.clear();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  // One set of threads for the file: the app's shell subscription outlives a test.
  const environment = installFakeEnvironment(
    [first, second, third, fourth, fifth, approval, flowRunning, flowApproval],
    {
      acceptCommands: true,
      agentTeams: true,
      ...(teamFlows === undefined ? {} : { teamFlows }),
      teamFlowExecution,
      providers: [codexWithEffort, claudeForTemplates],
      settings: { enableAgentTeams, agentTeams: teams },
    },
  );
  return {
    [Symbol.asyncDispose]: async () => {
      environment[Symbol.dispose]();
      await page.viewport(viewport.width, viewport.height);
    },
  };
}

async function openApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  return { router, app: await render(<AppRoot router={router} />, { router: false }) };
}

const teamChip = (name: string) =>
  page.getByRole("button", { name: `Agent team: ${name}`, exact: true });

async function send(text: string) {
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard(text);
  await userEvent.keyboard("{Enter}");
}

// Visits are sent on navigation and say nothing about a message.
const commandsFor = (threadId: string) =>
  dispatchedCommands().filter(
    (command) =>
      command.type !== "thread.visit" &&
      "threadId" in command &&
      (command.threadId as string) === threadId,
  );

/** Accepts uploads without sending bytes, and holds the send's check that they still exist. */
function holdUploadCheck() {
  let finish = () => {};
  const held = new Promise<void>((resolve) => (finish = resolve));
  const checks = vi.fn();
  const stack = new DisposableStack();
  stack.use(
    answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
      Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.assetsCreateUrl, () => {
      checks();
      return Effect.promise(() => held).pipe(Effect.as({ relativeUrl: "/upload-1", expiresAt: 0 }));
    }),
  );
  stack.use(vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200));
  stack.use(
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
      queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
    }),
  );
  return { checks, finish, [Symbol.dispose]: () => stack.dispose() };
}

it("a team picked while a sent message checks its upload stops that message and stays picked", async () => {
  await using _environment = await install([crew]);
  using uploads = holdUploadCheck();
  const { app } = await openApp(`/${ENVIRONMENT_ID}/${approval.id}`);
  await using _app = app;
  await expect.element(page.getByText("Run the release script?").first()).toBeVisible();

  const target = scopeThreadRef(ENVIRONMENT_ID, approval.id);
  const file = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });
  useComposerDraftStore.getState().addImage(target, {
    type: "image",
    id: "team-shot",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: URL.createObjectURL(file),
    file,
  });
  await vi.waitFor(() => expect(readAttachmentUpload("team-shot")?.status).toBe("ready"));
  await send("Do this instead");
  await vi.waitFor(() => expect(uploads.checks).toHaveBeenCalled());
  await teamChip("Auto").click();
  await page.getByRole("menuitemradio", { name: /Feature crew/ }).click();
  await expect.element(teamChip("Feature crew")).toBeVisible();
  uploads.finish();

  await expect
    .element(
      page.getByText("Draft changed while preparing this message. Review it and send again."),
    )
    .toBeVisible();
  // Only the lead's model went out: the approval, the thread's team and the message are untouched.
  expect(commandsFor(approval.id).map((command) => command.type)).toEqual([
    "thread.model-selection.set",
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.agentTeamId).toBe(crew.id);

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(commandsFor(approval.id).at(-1)).toMatchObject({
      type: "message.dispatch",
      modelSelection: lead,
    }),
  );
  expect(commandsFor(approval.id)).toContainEqual(
    expect.objectContaining({ type: "thread.metadata.update", agentTeamId: crew.id }),
  );
});

it("a new thread starts with the team and lead picked in its draft", async () => {
  await using _environment = await install([crew]);
  const launches: Array<unknown> = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
    launches.push(input);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-team");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-team-draft"),
    });
  const { app } = await openApp(`/draft/${draftId}`);
  await using _app = app;
  await teamChip("Auto").click();
  await page.getByRole("menuitemradio", { name: /Feature crew/ }).click();
  await expect.element(teamChip("Feature crew")).toBeVisible();
  await send("Build it");
  await vi.waitFor(() =>
    expect(launches).toEqual([
      expect.objectContaining({
        threadId: "thread-team-draft",
        agentTeamId: crew.id,
        modelSelection: lead,
      }),
    ]),
  );
});

it("a team picked in one thread stays there and reaches the server before its next message", async () => {
  await using _environment = await install([crew]);
  const { router, app } = await openApp(`/${ENVIRONMENT_ID}/${first.id}`);
  await using _app = app;
  await expect.element(page.getByText("Answer 0 for thread-team-first.")).toBeVisible();

  await teamChip("Auto").click();
  await page.getByRole("menuitemradio", { name: /Feature crew/ }).click();
  await expect.element(teamChip("Feature crew")).toBeVisible();
  // The pinned lead is an ordinary, visible model change. The team itself waits for a message.
  await vi.waitFor(() =>
    expect(commandsFor(first.id)).toContainEqual(
      expect.objectContaining({ type: "thread.model-selection.set", modelSelection: lead }),
    ),
  );
  expect(commandsFor(first.id).some((command) => command.type === "thread.metadata.update")).toBe(
    false,
  );

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${second.id}` });
  await expect.element(page.getByText("Answer 0 for thread-team-second.")).toBeVisible();
  await expect.element(teamChip("Auto")).toBeVisible();
  await send("Without a team");
  await vi.waitFor(() =>
    expect(commandsFor(second.id).map((command) => command.type)).toContain("message.dispatch"),
  );
  expect(commandsFor(second.id).some((command) => "agentTeamId" in command)).toBe(false);

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${first.id}` });
  await expect.element(teamChip("Feature crew")).toBeVisible();
  await send("With the team");
  await vi.waitFor(() =>
    expect(
      commandsFor(first.id)
        .filter(
          (command) =>
            command.type === "thread.metadata.update" || command.type === "message.dispatch",
        )
        .map((command) => [command.type, "agentTeamId" in command && command.agentTeamId]),
    ).toEqual([
      ["thread.metadata.update", crew.id],
      ["message.dispatch", false],
    ]),
  );
});

/** Answers a team save once `finish` is called. The settings that list the team are pushed apart. */
function holdTeamSaves() {
  const saves: Array<ReadonlyArray<AgentTeam>> = [];
  let finish = () => {};
  const held = new Promise<void>((resolve) => (finish = resolve));
  const rpc = answerRpc(WS_METHODS.serverUpdateSettings, ((input: {
    readonly patch: ServerSettingsPatch;
  }) => {
    const agentTeams = input.patch.agentTeams ?? [];
    saves.push(agentTeams);
    return Effect.promise(() => held).pipe(Effect.as({ ...DEFAULT_SERVER_SETTINGS, agentTeams }));
  }) as never);
  return { saves, finish, [Symbol.dispose]: () => rpc[Symbol.dispose]() };
}

it("a team made from a template in the chat is picked for that draft and sends nothing", async () => {
  await using _environment = await install([]);
  using team = holdTeamSaves();
  const { app } = await openApp(`/${ENVIRONMENT_ID}/${fourth.id}`);
  await using _app = app;
  await expect.element(page.getByText("Answer 0 for thread-team-fourth.")).toBeVisible();
  const target = scopeThreadRef(ENVIRONMENT_ID, fourth.id);
  const draft = () => useComposerDraftStore.getState().getComposerDraft(target);
  const openTemplate = async () => {
    await teamChip("Auto").click();
    await page.getByRole("menuitem", { name: /Implement a spec/ }).click();
  };
  const dialog = page.getByRole("dialog", { name: "New agent team" });

  // A skill the user typed is theirs, whatever team comes next.
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("$orchestration:ship Build it");
  await openTemplate();
  await expect.element(dialog.getByLabelText("Team name")).toHaveValue("Implement a spec");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(teamChip("Auto")).toBeVisible();
  expect(team.saves).toEqual([]);

  await openTemplate();
  await dialog.getByLabelText("Team name").fill("Spec crew");
  expect(draft()?.agentTeamId).toBeUndefined();
  await dialog.getByRole("button", { name: "Create and use" }).click();
  await vi.waitFor(() => expect(team.saves).toHaveLength(1));
  team.finish();
  // Picked before the environment's settings list it.
  await expect.element(teamChip("Spec crew")).toBeVisible();
  expect(draft()?.prompt).toBe("$orchestration:ship Build it");
  expect(commandsFor(fourth.id)).toEqual([]);

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(commandsFor(fourth.id).map((command) => command.type)).toEqual([
      "thread.metadata.update",
      "message.dispatch",
    ]),
  );
  const saved = team.saves[0]![0]!;
  expect(commandsFor(fourth.id)).toMatchObject([
    { agentTeamId: saved.id },
    { text: "$orchestration:ship Build it" },
  ]);

  // Once listed, only the settings say whether it exists, and how many more fit.
  publishServerSettings({
    agentTeams: [
      saved,
      ...Array.from({ length: MAX_AGENT_TEAMS - 1 }, (_, index) => ({
        ...crew,
        id: `team-${index}`,
        name: `Crew ${index}`,
      })),
    ],
  });
  await teamChip("Spec crew").click();
  await expect.element(page.getByRole("menuitemradio", { name: /Crew 0/ })).toBeInTheDocument();
  await expect.element(page.getByRole("menuitem", { name: "Manage teams…" })).toBeInTheDocument();
  expect(page.getByRole("menuitem", { name: "New team" }).elements()).toEqual([]);
  await userEvent.keyboard("{Escape}");
  publishServerSettings({ agentTeams: [] });
  await expect.element(teamChip("Team unavailable")).toBeVisible();
});

it("a saved team that can't be picked for its chat changes no model and no other chat", async () => {
  await using _environment = await install([crew]);
  const { router, app } = await openApp(`/${ENVIRONMENT_ID}/${second.id}`);
  await using _app = app;
  await expect.element(page.getByText("Answer 0 for thread-team-second.")).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "New agent team" });
  const createTeam = async (name: string, lead: "specific" | "current") => {
    await teamChip("Auto").click();
    await page.getByRole("menuitem", { name: "New team" }).click();
    await page.getByRole("menuitem", { name: "Start from scratch…" }).click();
    await dialog.getByLabelText("Team name").fill(name);
    if (lead === "specific") await dialog.getByRole("button", { name: "Specific model" }).click();
    await dialog.getByRole("button", { name: "Create and use" }).click();
  };
  const expectNothingPicked = () => {
    expect([...commandsFor(second.id), ...commandsFor(third.id)]).toEqual([]);
    const { getComposerDraft } = useComposerDraftStore.getState();
    for (const { id } of [second, third]) {
      expect(getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, id))?.agentTeamId).toBeUndefined();
    }
  };

  {
    using team = holdTeamSaves();
    await createTeam("Blocked crew", "specific");
    await vi.waitFor(() => expect(team.saves).toHaveLength(1));
    // The lead's model goes away while the team is being saved.
    const { instanceId, model } = team.saves[0]![1]!.lead!;
    publishServerSettings({
      providerModelPreferences: { [instanceId]: { hiddenModels: [model], modelOrder: [] } },
    });
    await expect
      .element(dialog.getByText("This environment doesn't offer this model now."))
      .toBeVisible();
    team.finish();
    await expect.element(page.getByText("Blocked crew is saved, but not selected")).toBeVisible();
    await expect.element(page.getByText("The lead's model isn't available.")).toBeVisible();
    await expect.element(teamChip("Auto")).toBeVisible();
    expectNothingPicked();
  }

  // This team must be selectable. A blocked lead would mask a late pick in either chat.
  publishServerSettings({ providerModelPreferences: {} });
  using team = holdTeamSaves();
  await createTeam("Late crew", "current");
  await vi.waitFor(() => expect(team.saves).toHaveLength(1));
  expect(team.saves[0]?.find((entry) => entry.name === "Late crew")).not.toHaveProperty("lead");
  await router.navigate({ href: `/${ENVIRONMENT_ID}/${third.id}` });
  await expect.element(page.getByText("Answer 0 for thread-team-third.")).toBeVisible();
  await expect.element(dialog).not.toBeInTheDocument();
  team.finish();
  await expect.element(page.getByText("Created Late crew")).toBeVisible();
  expectNothingPicked();
  await expect.element(teamChip("Auto")).toBeVisible();
});

it("a team's skill runs only in the message it was added to", async () => {
  const { lead: _lead, ...plainCrew } = crew;
  await using _environment = await install([
    { ...plainCrew, strategySkill: "orchestration:ship" },
    {
      ...plainCrew,
      id: "team-auto-ship",
      name: "Auto crew",
      strategySkill: "orchestration:auto-ship",
    },
  ]);
  const { app } = await openApp(`/${ENVIRONMENT_ID}/${third.id}`);
  await using _app = app;
  const target = scopeThreadRef(ENVIRONMENT_ID, third.id);
  const prompt = () => useComposerDraftStore.getState().getComposerDraft(target)?.prompt;
  const pick = async (from: string, to: RegExp) => {
    await teamChip(from).click();
    await page.getByRole("menuitemradio", { name: to }).click();
  };
  const toggleSkill = async (name: RegExp) => {
    await teamChip("Feature crew").click();
    await page.getByRole("menuitem", { name }).click();
  };
  const sentTexts = () =>
    commandsFor(third.id).flatMap((command) =>
      command.type === "message.dispatch" ? [command.text] : [],
    );

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Build it");
  await pick("Auto", /Feature crew/);
  await expect.element(teamChip("Feature crew")).toBeVisible();
  expect(prompt()).toBe("Build it");

  await toggleSkill(/^Use Ship/);
  await vi.waitFor(() => expect(prompt()).toBe("$orchestration:ship Build it"));
  await toggleSkill(/^Remove Ship/);
  await vi.waitFor(() => expect(prompt()).toBe("Build it"));

  // Another choice starts without the skill of the last one, and can't add one that is off.
  await toggleSkill(/^Use Ship/);
  await pick("Feature crew", /Auto crew/);
  await vi.waitFor(() => expect(prompt()).toBe("Build it"));
  await teamChip("Auto crew").click();
  const unavailable = page.getByRole("menuitem", { name: /^Use Auto-ship/ });
  await expect.element(unavailable).toHaveAttribute("aria-disabled", "true");
  await expect.element(unavailable).toMatchTextContent("This skill is turned off.");
  await page.getByRole("menuitemradio", { name: /Feature crew/ }).click();

  await toggleSkill(/^Use Ship/);
  expect(sentTexts()).toEqual([]);
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sentTexts()).toEqual(["$orchestration:ship Build it"]));
  await send("And the docs");
  await vi.waitFor(() =>
    expect(sentTexts()).toEqual(["$orchestration:ship Build it", "And the docs"]),
  );

  // One the user typed is theirs to remove.
  await userEvent.keyboard("$orchestration:ship again");
  await pick("Feature crew", /^Solo/);
  await expect.element(teamChip("Solo")).toBeVisible();
  expect(prompt()).toBe("$orchestration:ship again");
});

it("teams stay out of the chat until turned on, and turning them off keeps what was saved", async () => {
  const { lead: _lead, ...plainCrew } = crew;
  await using _environment = await install([plainCrew], false);
  const target = scopeThreadRef(ENVIRONMENT_ID, fifth.id);
  // Left from when teams were on. This skill is off, so with teams on it would block the message.
  const store = useComposerDraftStore.getState();
  store.setPrompt(target, "$orchestration:auto-ship Build it");
  store.setAgentTeamSkill(target, "orchestration:auto-ship");
  store.setAgentTeam(target, crew.id);
  const anyTeamChip = page.getByRole("button", { name: /^Agent team: / });
  const sent = () =>
    commandsFor(fifth.id).map((command) =>
      command.type === "message.dispatch"
        ? command.text
        : command.type === "thread.metadata.update"
          ? command.agentTeamId
          : command.type,
    );

  const { router, app } = await openApp(`/${ENVIRONMENT_ID}/${fifth.id}`);
  await using _app = app;
  await expect.element(page.getByText("Answer 0 for thread-team-fifth.")).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sent()).toEqual(["$orchestration:auto-ship Build it"]));
  expect(anyTeamChip.elements()).toEqual([]);

  const patches: Array<ServerSettingsPatch> = [];
  let refuse = true;
  using _save = answerRpc(WS_METHODS.serverUpdateSettings, ((input: {
    readonly patch: ServerSettingsPatch;
  }) =>
    Effect.suspend(() => {
      patches.push(input.patch);
      if (refuse) {
        return Effect.fail(
          new ServerSettingsError({ settingsPath: "settings.json", operation: "write-file" }),
        );
      }
      const { enableAgentTeams = false } = input.patch;
      publishServerSettings({ enableAgentTeams });
      return Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        enableAgentTeams,
        agentTeams: [plainCrew],
      });
    })) as never);
  await router.navigate({ href: `/settings/agent-teams?machine=${ENVIRONMENT_ID}` });
  const toggle = page.getByRole("switch", { name: "Enable agent teams" });
  const savedTeams = page.getByRole("heading", { name: "Saved teams" });
  await expect.element(toggle).not.toBeChecked();
  expect(savedTeams.elements()).toEqual([]);

  await toggle.click();
  await expect.element(page.getByText("Setting not saved")).toBeVisible();
  await expect.element(toggle).not.toBeChecked();
  expect(savedTeams.elements()).toEqual([]);

  refuse = false;
  await toggle.click();
  await expect.element(page.getByRole("button", { name: "Edit Feature crew" })).toBeVisible();
  await expect.element(toggle).toBeChecked();

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${fifth.id}` });
  await expect.element(teamChip("Feature crew")).toBeVisible();
  publishServerSettings({ agentTeams: [] });
  await expect.element(teamChip("Team unavailable")).toBeVisible();

  await router.navigate({ href: `/settings/agent-teams?machine=${ENVIRONMENT_ID}` });
  await toggle.click();
  await expect.element(savedTeams).not.toBeInTheDocument();
  // The switch is saved alone, so it can't drop a team.
  expect(patches).toEqual([true, true, false].map((enableAgentTeams) => ({ enableAgentTeams })));

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${fifth.id}` });
  await expect.element(page.getByText("Answer 0 for thread-team-fifth.")).toBeVisible();
  expect(anyTeamChip.elements()).toEqual([]);
  await send("On my own");
  await vi.waitFor(() => expect(sent().slice(1)).toEqual(["On my own"]));

  publishServerSettings({ enableAgentTeams: true, agentTeams: [plainCrew] });
  await expect.element(teamChip("Feature crew")).toBeVisible();
  await send("With the team");
  await vi.waitFor(() => expect(sent().slice(2)).toEqual([crew.id, "With the team"]));

  // Even an explicit Auto stays in the draft while teams are off.
  await teamChip("Feature crew").click();
  await page.getByRole("menuitemradio", { name: /^Auto/ }).click();
  await expect.element(teamChip("Auto")).toBeVisible();
  publishServerSettings({ enableAgentTeams: false });
  await expect.element(anyTeamChip).not.toBeInTheDocument();
  await send("Off again");
  await vi.waitFor(() => expect(sent().slice(4)).toEqual(["Off again"]));
});

it("a deleted team blocks the message until another choice is made", async () => {
  const { lead: _lead, ...plainCrew } = crew;
  await using _environment = await install([plainCrew]);
  const { app } = await openApp(`/${ENVIRONMENT_ID}/${second.id}`);
  await using _app = app;
  await teamChip("Auto").click();
  await page.getByRole("menuitemradio", { name: /Feature crew/ }).click();
  await expect.element(teamChip("Feature crew")).toBeVisible();

  publishServerSettings({ agentTeams: [] });
  await expect.element(teamChip("Team unavailable")).toBeVisible();
  await send("Who does this?");
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  expect(commandsFor(second.id)).toEqual([]);

  await teamChip("Team unavailable").click();
  await page.getByRole("menuitemradio", { name: /^Auto/ }).click();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(commandsFor(second.id).map((command) => command.type)).toContain("message.dispatch"),
  );
  expect(commandsFor(second.id)[0]).toMatchObject({
    type: "thread.metadata.update",
    agentTeamId: "auto",
  });
});

it("creates, edits and deletes teams without dropping one saved elsewhere", async () => {
  await using _environment = await install([]);
  const saves: Array<ReadonlyArray<AgentTeam> | undefined> = [];
  using _save = answerRpc(WS_METHODS.serverUpdateSettings, ((input: {
    readonly patch: ServerSettingsPatch;
  }) =>
    Effect.sync(() => {
      const { agentTeams } = input.patch;
      saves.push(agentTeams);
      if (agentTeams) publishServerSettings({ agentTeams });
      return { ...DEFAULT_SERVER_SETTINGS, agentTeams: agentTeams ?? [] };
    })) as never);
  const { app } = await openApp(`/settings/agent-teams?machine=${ENVIRONMENT_ID}`);
  await using _app = app;

  await page.getByRole("button", { name: "New team" }).click();
  const dialog = page.getByRole("dialog", { name: "New agent team" });
  await dialog.getByRole("button", { name: "Create team" }).click();
  await expect.element(dialog.getByText("Name the team.")).toBeVisible();
  expect(saves).toEqual([]);

  await dialog.getByLabelText("Team name").fill("Feature crew");
  await dialog.getByRole("button", { name: "Add member" }).click();
  // Nobody is involved by default, and the choice waits in the member's details.
  expect(dialog.getByRole("switch").elements()).toEqual([]);
  expect(dialog.getByText("Every task").elements()).toEqual([]);
  await dialog.getByRole("button", { name: "Details for Researcher" }).click();
  const involve = dialog.getByRole("switch", { name: "Always involve Researcher" });
  await expect.element(involve).not.toBeChecked();
  const useWhen = dialog.getByLabelText("When to use");
  await useWhen.fill("x".repeat(501));
  await involve.click();
  await expect.element(involve).toBeChecked();
  // A note that blocks saving stays to be fixed, and doesn't go away while it is.
  await expect.element(dialog.getByText("Shorten this to 500 characters.")).toBeVisible();
  await dialog.getByRole("button", { name: "Create team" }).click();
  await expect.element(useWhen).toHaveFocus();
  await useWhen.fill("For questions about the code.");
  await expect.element(dialog.getByText("Shorten this to 500 characters.")).not.toBeInTheDocument();
  await expect.element(useWhen).toHaveFocus();
  expect(saves).toEqual([]);
  await dialog.getByRole("button", { name: "Details for Researcher" }).click();
  await expect.element(dialog.getByText("Every task", { exact: true })).toBeVisible();
  // Another client saves its own team while this form is open.
  const elsewhere: AgentTeam = { ...crew, id: "team-elsewhere", name: "Elsewhere" };
  publishServerSettings({ agentTeams: [elsewhere] });
  await dialog.getByRole("button", { name: "Create team" }).click();
  await vi.waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]?.map((team) => team.name)).toEqual(["Elsewhere", "Feature crew"]);
  expect(saves[0]?.[1]?.members).toMatchObject([
    { role: "implementation", name: "Implementer", required: false },
    {
      role: "research",
      name: "Researcher",
      useWhen: "For questions about the code.",
      required: true,
    },
  ]);
  const everyTaskBadge = page.getByText(/^Researcher · [^·]+ · Every task$/);
  await expect.element(everyTaskBadge).toBeVisible();
  expect(page.getByText(/^Implementer · [^·]+ · Every task$/).elements()).toEqual([]);

  await page.getByRole("button", { name: "Edit Feature crew" }).click();
  const editor = page.getByRole("dialog", { name: "Edit Feature crew" });
  await expect.element(editor.getByText("Every task", { exact: true })).toBeVisible();
  await editor.getByRole("button", { name: "Details for Researcher" }).click();
  const involved = editor.getByRole("switch", { name: "Always involve Researcher" });
  await expect.element(involved).toBeChecked();
  expect(editor.getByLabelText("When to use").elements()).toEqual([]);
  await involved.click();
  await expect
    .element(editor.getByLabelText("When to use"))
    .toHaveValue("For questions about the code.");
  await editor.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]?.[1]?.members[1]).toEqual({
    ...saves[0]?.[1]?.members[1],
    required: false,
  });
  await expect.element(everyTaskBadge).not.toBeInTheDocument();
  await expect.element(editor).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Edit Feature crew" }).click();
  await editor.getByLabelText("Team name").fill("Elsewhere");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect.element(editor.getByText("Another team already has this name.")).toBeVisible();
  await editor.getByLabelText("Team name").fill("Release crew");
  await editor.getByRole("button", { name: "Skill", exact: true }).click();
  await editor.getByRole("combobox", { name: "Strategy skill" }).click();
  await page.getByRole("option", { name: /orchestration:ship/ }).click();
  await editor.getByRole("button", { name: "Remove Researcher" }).click();
  await editor.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() => expect(saves).toHaveLength(3));
  expect(saves[2]?.[0]).toEqual(elsewhere);
  expect(saves[2]?.[1]).toMatchObject({
    id: saves[0]?.[1]?.id,
    name: "Release crew",
    strategySkill: "orchestration:ship",
  });
  expect(saves[2]?.[1]?.members).toHaveLength(1);

  await page.getByRole("button", { name: "Delete Release crew" }).click();
  expect(saves).toHaveLength(3);
  await page.getByRole("button", { name: "Delete team" }).click();
  await vi.waitFor(() => expect(saves[3]).toEqual([elsewhere]));
});

describe("Team studio", () => {
  const studioTeam: TeamFlow = {
    name: "Review crew",
    agents: [
      { id: "dev", name: "Developer", modelSelection: { instanceId: codex, model: "gpt-5.5" } },
      { id: "reviewer", name: "Reviewer", modelSelection: { instanceId: codex, model: "gpt-5.5" } },
    ],
    entry: "start",
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      { id: "build", name: "Build", kind: "agent", agentId: "dev", context: "thread" },
      { id: "review", name: "Review", kind: "agent", agentId: "reviewer", context: "fresh" },
      { id: "fix", name: "Fix", kind: "agent", agentId: "dev", context: "continue" },
      { id: "output", name: "Answer", kind: "output", agentId: "dev", context: "thread" },
    ],
    edges: [
      { from: "start", to: "build", kind: "next" },
      { from: "build", to: "review", kind: "next" },
      { from: "review", to: "fix", kind: "next" },
      { from: "fix", to: "output", kind: "next" },
    ],
  };
  const published: TeamFlowVersion = {
    id: "flow-1",
    version: 1,
    publishedAt: "2026-12-01T10:00:00.000Z",
    graph: studioTeam,
  };

  async function installStudio(
    teamFlows?: TeamFlowLibrary,
    size?: { width: number; height: number },
    teamFlowExecution = false,
  ) {
    const environment = await install([], true, teamFlows, size, teamFlowExecution);
    const { router, app } = await openApp(`/settings/agent-teams?machine=${ENVIRONMENT_ID}`);
    return {
      router,
      [Symbol.asyncDispose]: async () => {
        openTeamFlowStudio(null);
        discardTeamFlowDraft(teamFlowDraftKey(ENVIRONMENT_ID, published.id));
        await app[Symbol.asyncDispose]();
        await environment[Symbol.asyncDispose]();
      },
    };
  }
  const studio = () => page.getByRole("region", { name: /^Team editor: / });
  const step = (name: string) => studio().getByRole("button", { name: new RegExp(`^${name},`) });

  async function openCrew() {
    await page.getByRole("button", { name: "Open Review crew" }).click();
    await expect.element(studio()).toBeVisible();
  }

  async function pickModel(currentLabel: string, model: string) {
    await studio().getByRole("button", { name: currentLabel }).click();
    await page.getByRole("option", { name: model, exact: false }).click();
  }

  it("hides team graphs from a server that doesn't keep them", async () => {
    await using _app = await installStudio();
    await expect.element(page.getByRole("heading", { name: "Saved teams" })).toBeVisible();
    expect(page.getByRole("button", { name: "Import", exact: true }).elements()).toEqual([]);
  });

  it("edits a named team directly as one graph, keeps its draft and publishes once", async () => {
    const source = { ...crew, strategySkill: "orchestration:ship" };
    await using _environment = await install([source], true, { versions: [published] });
    const { app, router } = await openApp(`/settings/agent-teams?machine=${ENVIRONMENT_ID}`);
    await using _app = app;
    const key = namedTeamDraftKey(ENVIRONMENT_ID, crew.id);
    const overlay = Object.getOwnPropertyDescriptor(navigator, "windowControlsOverlay");
    Object.defineProperty(navigator, "windowControlsOverlay", {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        visible: true,
        getTitlebarAreaRect: () => new DOMRect(0, 0, window.innerWidth, 52),
      }),
    });
    try {
      const edit = page.getByRole("button", { name: "Edit Feature crew" });
      await edit.click();
      await expect.element(step("Careful reviewer")).toBeVisible();
      const initial = getTeamFlowDraft(key)!;
      expect(initial.draft.agents[0]?.modelSelection).toEqual(lead);
      expect(initial.draft.agents[0]?.skills).toBeUndefined();
      expect(isTeamFlowDraftDirty(initial)).toBe(false);
      const region = studio().element().getBoundingClientRect();
      expect(region.top).toBeGreaterThanOrEqual(52 + 12);
      expect(region.left).toBeGreaterThanOrEqual(32);
      await studio().getByLabelText("Add an agent from another team").click();
      await expect.element(page.getByRole("option", { name: /Review crew/ })).toBeVisible();
      await expect
        .element(page.getByRole("option", { name: "Feature crew" }))
        .not.toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      await expect
        .element(studio().getByRole("button", { name: "Publish", exact: true }))
        .toBeEnabled();
      await studio().getByLabelText("Team name").fill("Updated crew");
      await userEvent.keyboard("{Tab}");
      await studio().getByRole("button", { name: "Close the editor" }).click();
      await edit.click();
      await expect.element(studio().getByLabelText("Team name")).toHaveValue("Updated crew");
      await studio().getByRole("button", { name: "Publish", exact: true }).click();
      await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeDisabled();
      await studio().getByRole("button", { name: "Close the editor" }).click();
      await expect.element(page.getByRole("button", { name: "Open Updated crew" })).toBeVisible();
      expect(edit.elements()).toEqual([]);
      expect(getTeamFlowDraft(key)).toBeUndefined();
      await router.navigate({ href: `/${ENVIRONMENT_ID}/${fourth.id}` });
      await teamChip("Auto").click();
      expect(page.getByRole("menuitemradio", { name: /Feature crew/ }).elements()).toEqual([]);
      await expect.element(page.getByRole("menuitemradio", { name: /Updated crew/ })).toBeVisible();
      await page.getByRole("menuitemradio", { name: /Updated crew/ }).click();
      await teamChip("Updated crew v1").click();
      await page.getByRole("menuitem", { name: "Edit graph" }).click();
      await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeDisabled();
    } finally {
      if (overlay) Object.defineProperty(navigator, "windowControlsOverlay", overlay);
      else Reflect.deleteProperty(navigator, "windowControlsOverlay");
      useComposerDraftStore
        .getState()
        .releaseAgentTeam(scopeThreadRef(ENVIRONMENT_ID, fourth.id), teamFlowPick("flow-2", 1));
      openTeamFlowStudio(null);
      discardTeamFlowDraft(key);
      discardTeamFlowDraft(teamFlowDraftKey(ENVIRONMENT_ID, "flow-2"));
    }
  });

  it("opens a new graph in one click from settings and from the chat menu", async () => {
    await using _environment = await install([], true, { versions: [] });
    const { app, router } = await openApp(`/settings/agent-teams?machine=${ENVIRONMENT_ID}`);
    await using _app = app;
    for (const entry of ["settings", "chat"]) {
      if (entry === "chat") {
        await router.navigate({ href: `/${ENVIRONMENT_ID}/${fourth.id}` });
        await teamChip("Auto").click();
        await page.getByRole("menuitem", { name: "New team", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "New team", exact: true }).click();
      }
      await expect.element(step("Work on it")).toBeVisible();
      await expect.element(studio().getByLabelText("Team name")).toBeVisible();
      if (entry === "settings") {
        await studio().getByRole("button", { name: "Close the editor" }).click();
        await expect.element(studio()).not.toBeInTheDocument();
        expect(page.getByRole("button", { name: "Open New team" }).elements()).toEqual([]);
        continue;
      }
      await studio().getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Discard this draft" }).click();
      await page.getByRole("button", { name: "Discard", exact: true }).click();
      await expect.element(studio()).not.toBeInTheDocument();
    }
  });

  it("opens the current link from Message and only asks for a destination when adding another", async () => {
    await using _app = await installStudio({ versions: [published] });
    await openCrew();
    await studio().getByRole("button", { name: "Settings", exact: true }).click();
    await step("Message").click();
    const links = studio().getByRole("region", { name: "Connections from Message" });
    const destination = studio().getByRole("combobox", { name: "Connect to" });
    const linksFromMessage = () =>
      getTeamFlowDraft(teamFlowDraftKey(ENVIRONMENT_ID, published.id))!
        .draft.edges.filter((edge) => edge.from === "start")
        .map((edge) => edge.to);
    await expect.element(links.getByRole("button", { name: "Next → Build" })).toBeVisible();
    await expect.element(destination).not.toBeInTheDocument();
    await links.getByRole("button", { name: "Next → Build" }).click();
    await expect.element(destination).toHaveTextContent("Build");
    await destination.click();
    await page.getByRole("option", { name: "Review", exact: true }).click();
    expect(linksFromMessage()).toEqual(["review"]);
    await studio().getByRole("button", { name: "Back", exact: true }).click();
    await links.getByRole("button", { name: "Add a connection" }).click();
    await destination.click();
    await expect
      .element(page.getByRole("option", { name: "Review", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("option", { name: "Build", exact: true }).click();
    await links.getByRole("button", { name: "Connect", exact: true }).click();
    expect(linksFromMessage()).toEqual(["review", "build"]);
    await expect.element(destination).not.toBeInTheDocument();
    await links.getByRole("button", { name: "Add a connection" }).click();
    await step("Review").click();
    await expect.element(destination).not.toBeInTheDocument();
    await studio().getByRole("button", { name: "Undo", exact: true }).click();
    await studio().getByRole("button", { name: "Undo", exact: true }).click();
    expect(linksFromMessage()).toEqual(["build"]);
  });

  it("changes a model for one step or for every step of its agent, then publishes a version", async () => {
    expect(validateTeamFlow(studioTeam)).toEqual([]);
    await using _app = await installStudio({ versions: [published] });
    await expect.element(page.getByRole("button", { name: "Import", exact: true })).toBeVisible();
    await expect.element(page.getByText("v1 · published", { exact: false })).toBeVisible();
    await openCrew();
    await pickModel("Editor model: gpt-5.4", "GPT-5.5");
    const editorModel = studio().getByRole("button", { name: "Editor model: gpt-5.5" });
    await expect.element(editorModel).toBeVisible();
    // The environment answers for the assistant; this one has no model for it, and says so.
    await studio().getByLabelText("Request for the team editor").fill("Add a test step");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(studio().getByText("The editor couldn't answer: No assistant in this test."))
      .toBeVisible();

    await step("Build").click();
    await studio().getByRole("button", { name: "Settings", exact: true }).click();
    await expect.element(studio().getByText("Shared by Build, Fix, Answer.")).toBeVisible();
    await studio().getByRole("button", { name: "Own copy for this step" }).click();
    await pickModel("Model of Developer for Build: gpt-5.5", "GPT-5.4");
    await expect.element(step("Build")).toHaveAccessibleName(/GPT-5\.4/);
    await expect.element(step("Fix")).toHaveAccessibleName(/GPT-5\.5/);

    await step("Fix").click();
    await studio().getByRole("button", { name: "Edit agent for all its steps" }).click();
    await pickModel("Model of Developer: gpt-5.5", "GPT-5.4");
    await expect.element(step("Fix")).toHaveAccessibleName(/GPT-5\.4/);
    await expect.element(step("Answer")).toHaveAccessibleName(/GPT-5\.4/);
    await expect.element(step("Review")).toHaveAccessibleName(/GPT-5\.5/);

    // Revert asks first, and Undo brings the edits back.
    await studio().getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Revert to v1" }).click();
    await page.getByRole("button", { name: "Revert the draft" }).click();
    await expect.element(step("Fix")).toHaveAccessibleName(/GPT-5\.5/);
    await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeDisabled();
    await studio().getByRole("button", { name: "Undo", exact: true }).click();
    await expect.element(step("Fix")).toHaveAccessibleName(/GPT-5\.4/);

    await studio().getByRole("button", { name: "Publish v2" }).click();
    await expect.element(page.getByText("Published Review crew v2")).toBeVisible();
    await expect.element(studio().getByRole("button", { name: "Publish v3" })).toBeDisabled();
    await studio().getByRole("button", { name: "Close the editor" }).click();
    await expect.element(page.getByText("v2 · published", { exact: false })).toBeVisible();

    await openCrew();
    await expect.element(step("Fix")).toHaveAccessibleName(/GPT-5\.4/);
    await expect.element(editorModel).toBeVisible();
    await studio().getByRole("button", { name: "Versions", exact: true }).click();
    await expect
      .element(studio().getByRole("region", { name: "Versions" }).getByText("Latest"))
      .toBeVisible();
  });

  it("asks the environment's assistant from Settings, refines, rejects, applies and undoes", async () => {
    const inputs: TeamFlowProposalInput[] = [];
    let hold: Promise<void> | null = null;
    using _assistant = answerRpc(WS_METHODS.teamFlowsPropose, ((input: TeamFlowProposalInput) => {
      inputs.push(input);
      const base = input.proposal ?? input.graph!;
      if (input.request === "Explain that step")
        return Effect.succeed({ explanation: "It checks **permissions**." });
      if (input.request === "Repeat that")
        return Effect.succeed({
          explanation: "Added it again.",
          graph: { ...base, nodes: [...base.nodes].reverse() },
        });
      const reply: TeamFlowProposal = input.request.startsWith("Call it")
        ? {
            explanation: "Renamed it.",
            graph: {
              ...base,
              nodes: base.nodes.map((node) =>
                node.id === "security" ? { ...node, name: "Security review" } : node,
              ),
            },
          }
        : {
            explanation: "Added a security review after the review.",
            graph: {
              ...base,
              nodes: [
                ...base.nodes,
                {
                  id: "security",
                  name: "Security",
                  kind: "agent",
                  agentId: "reviewer",
                  context: "fresh",
                },
              ],
              edges: [
                ...base.edges.filter((edge) => edge.from !== "review"),
                { from: "review", to: "security", kind: "next" },
                { from: "security", to: "fix", kind: "next" },
              ],
            },
          };
      return hold === null
        ? Effect.succeed(reply)
        : Effect.promise(() => hold!).pipe(Effect.as(reply));
    }) as never);
    await using _app = await installStudio({ versions: [published] });
    await openCrew();
    const ask = async (text: string) => {
      await studio().getByLabelText("Request for the team editor").fill(text);
      await userEvent.keyboard("{Enter}");
    };

    const editor = studio().getByLabelText("Request for the team editor");
    const screenshot = new File(
      [
        Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          ),
          (char) => char.charCodeAt(0),
        ),
      ],
      "design.png",
      { type: "image/png" },
    );
    const transfer = new DataTransfer();
    transfer.items.add(screenshot);
    await expect.element(studio().getByRole("button", { name: "Attach images" })).toBeVisible();
    const pasteImage = () =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
        );
    pasteImage();
    await expect.element(studio().getByRole("img", { name: "design.png" })).toBeVisible();
    await studio().getByRole("button", { name: "Remove design.png" }).click();
    await expect.element(studio().getByRole("img", { name: "design.png" })).not.toBeInTheDocument();
    editor
      .element()
      .dispatchEvent(
        new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
      );
    await expect.element(studio().getByRole("button", { name: "Remove design.png" })).toBeVisible();
    await ask("Add a security review");
    await expect
      .element(studio().getByText("Added a security review after the review."))
      .toBeVisible();
    await expect.element(step("Security")).toBeVisible();
    await studio().getByRole("button", { name: "Before", exact: true }).click();
    await expect.element(step("Security")).not.toBeInTheDocument();
    await studio().getByRole("button", { name: "After", exact: true }).click();
    // The assistant gets the draft, the models it may give an agent, and the model the person
    // picked; nothing about a run, since none is being reviewed.
    expect(inputs[0]).toMatchObject({ request: "Add a security review", graph: studioTeam });
    expect(inputs[0]?.images).toMatchObject([
      {
        name: "design.png",
        mimeType: "image/png",
        dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
      },
    ]);
    await expect
      .element(studio().getByRole("button", { name: "Remove design.png" }))
      .not.toBeInTheDocument();
    expect(inputs[0]).not.toHaveProperty("proposal");
    expect(inputs[0]).not.toHaveProperty("evidence");
    expect(inputs[0]?.models).toContainEqual(
      expect.objectContaining({ modelSelection: { instanceId: codex, model: "gpt-5.5" } }),
    );

    // A refinement sends the proposal on screen beside the unchanged draft, with the chat so far.
    await ask("Call it Security review");
    await expect.element(step("Security review")).toBeVisible();
    expect(inputs[1]?.images).toBeUndefined();
    expect(inputs[1]?.graph).toEqual(studioTeam);
    expect(inputs[1]?.proposal?.nodes.some((node) => node.id === "security")).toBe(true);
    expect(inputs[1]?.history).toEqual([
      { role: "user", text: "Add a security review" },
      { role: "assistant", text: "Added a security review after the review." },
    ]);
    expect(inputs.map((input) => input.modelSelection.instanceId)).toEqual([codex, codex]);

    await ask("Explain that step");
    const explanation = studio().getByText("permissions", { exact: true });
    await expect.element(explanation).toBeVisible();
    expect(inputs.at(-1)?.compareSide).toBe("after");
    expect(explanation.element().tagName).toBe("STRONG");
    const original = studio().getByRole("region", { name: "Proposal" });
    expect(
      original.element().compareDocumentPosition(explanation.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await studio().getByRole("button", { name: "Before", exact: true }).click();
    await ask("Repeat that");
    await expect
      .element(studio().getByText("The assistant returned the same graph.", { exact: false }))
      .toBeVisible();
    await expect.element(studio().getByText("Added it again.")).not.toBeInTheDocument();
    expect(inputs.at(-1)?.compareSide).toBe("before");
    await expect.element(original).toBeVisible();

    await studio().getByRole("button", { name: "Reject", exact: true }).click();
    await expect
      .element(studio().getByText("Proposal rejected. The draft is unchanged."))
      .toBeVisible();
    await expect.element(step("Security review")).not.toBeInTheDocument();
    await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeDisabled();

    await ask("Add a security review");
    await expect.element(step("Security")).toBeVisible();
    expect(inputs.at(-1)?.history).toContainEqual({
      role: "assistant",
      text: "Renamed it.",
      decision: "rejected",
    });
    expect(inputs.at(-1)?.proposal).toBeUndefined();
    await studio().getByRole("button", { name: "Apply to draft" }).click();
    await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeEnabled();
    await expect.element(step("Security")).toBeVisible();

    await studio().getByRole("button", { name: "Undo", exact: true }).click();
    await expect.element(step("Security")).not.toBeInTheDocument();
    await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeDisabled();
    await studio().getByRole("button", { name: "Redo", exact: true }).click();
    await expect.element(step("Security")).toBeVisible();

    // A reply that lands after the draft changed is dropped, not shown against the new draft.
    let release = () => {};
    hold = new Promise<void>((resolve) => (release = resolve));
    await ask("Call it Security review");
    await expect.element(studio().getByText("The editor is working on it…")).toBeVisible();
    await studio().getByRole("button", { name: "Undo", exact: true }).click();
    release();
    await expect
      .element(
        studio().getByText(
          "The draft changed while the editor worked, so its proposal was dropped. Ask again.",
        ),
      )
      .toBeVisible();
    await expect
      .element(studio().getByRole("region", { name: "Proposal" }))
      .not.toBeInTheDocument();
    await expect.element(step("Security")).not.toBeInTheDocument();

    hold = new Promise<void>((resolve) => (release = resolve));
    try {
      pasteImage();
      await expect
        .element(studio().getByRole("button", { name: "Remove design.png" }))
        .toBeVisible();
      await ask("Stop this request");
      expect(inputs.at(-1)?.history?.at(-1)).toMatchObject({
        role: "assistant",
        decision: "applied",
      });
      await studio().getByRole("button", { name: "Stop generation" }).click();
      await expect.element(studio().getByText("Stopped. Nothing changed.")).toBeVisible();
      await expect.element(editor).toHaveValue("Stop this request");
      await expect
        .element(studio().getByRole("button", { name: "Remove design.png" }))
        .toBeVisible();
      // Restoring an image shrinks the log. The person must still see why the request ended.
      await expect.element(studio().getByText("Stopped. Nothing changed.")).toBeInViewport();
    } finally {
      release();
    }
    hold = null;
    await ask("Add the review after all");
    await expect.element(step("Security")).toBeVisible();
    expect(inputs.at(-1)?.history?.some((turn) => turn.text === "Stop this request")).toBe(false);
  });

  it("tracks the selected agent and the same connection across a change of kind and order", async () => {
    const inputs: TeamFlowProposalInput[] = [];
    using _assistant = answerRpc(WS_METHODS.teamFlowsPropose, ((input: TeamFlowProposalInput) => {
      inputs.push(input);
      if (input.proposal) return Effect.succeed({ explanation: `Read ${inputs.length}.` });
      const graph: TeamFlow = {
        ...studioTeam,
        agents: studioTeam.agents.map((agent) =>
          agent.id === "reviewer" ? { ...agent, instructions: "Review only on request." } : agent,
        ),
        edges: [
          { from: "start", to: "build", kind: "next" },
          { from: "build", to: "fix", kind: "next" },
          { from: "fix", to: "output", kind: "next" },
          { from: "build", to: "review", kind: "delegate", limit: 2 },
        ],
      };
      return Effect.succeed({ explanation: "Made the review optional.", graph });
    }) as never);
    await using _app = await installStudio({ versions: [published] });
    await openCrew();
    const ask = async (text: string) => {
      await studio().getByLabelText("Request for the team editor").fill(text);
      await userEvent.keyboard("{Enter}");
    };
    await ask("Make the review optional");
    const card = studio().getByRole("region", { name: "Proposal" });
    const compare = studio().getByRole("region", { name: "Compare" });
    await card.getByText("Reviewer", { exact: true }).click();
    await ask("Who is selected?");
    await expect.element(studio().getByText("Read 2.")).toBeVisible();
    expect(inputs.at(-1)).toMatchObject({ selectedAgentId: "reviewer", compareSide: "after" });
    await card.getByText("Next → Delegate ×2").click();
    expect(compare.element().textContent).toContain("Delegate · Build → Review · ×2");
    await ask("Which connection?");
    await expect.element(studio().getByText("Read 3.")).toBeVisible();
    expect(inputs.at(-1)).toMatchObject({ selectedEdgeIndex: 3, compareSide: "after" });
    await compare.getByRole("button", { name: "Before" }).click();
    expect(compare.element().textContent).toContain("Next · Build → Review");
    await ask("Which connection?");
    await expect.element(studio().getByText("Read 4.")).toBeVisible();
    expect(inputs.at(-1)).toMatchObject({ selectedEdgeIndex: 1, compareSide: "before" });
    expect(inputs.at(-1)?.history?.at(-2)).toMatchObject({ role: "user", compareSide: "after" });
    await card.getByRole("button", { name: "Reject" }).click();
    await expect
      .element(studio().getByLabelText("Request for the team editor"))
      .toHaveAttribute("placeholder", "What should change in this connection?");
  });

  it("retries a timeout without replaying it and shows the actual edit on an unchanged layout", async () => {
    const inputs: TeamFlowProposalInput[] = [];
    using _assistant = answerRpc(WS_METHODS.teamFlowsPropose, ((input: TeamFlowProposalInput) => {
      inputs.push(input);
      if (inputs.length === 1)
        return Effect.fail(new TeamFlowProposalError({ reason: "failed", detail: "Timed out." }));
      const graph = input.graph!;
      return Effect.succeed({
        explanation: "Changed the review.",
        graph: {
          ...graph,
          nodes: graph.nodes.map((node) =>
            node.id === "review"
              ? { ...node, name: "Test review", task: "Check test coverage." }
              : node,
          ),
        },
      });
    }) as never);
    await using _app = await installStudio({ versions: [published] });
    await openCrew();
    const editor = studio().getByLabelText("Request for the team editor");
    const request = "Rename Review and have it check test coverage";
    await editor.fill(request);
    await userEvent.keyboard("{Enter}");
    await expect
      .element(studio().getByText("The editor couldn't answer: Timed out."))
      .toBeVisible();
    await expect.element(editor).toHaveValue(request);
    await editor.click();
    await userEvent.keyboard("{Enter}");
    const card = studio().getByRole("region", { name: "Proposal" });
    await expect.element(card.getByText("Review → Test review")).toBeVisible();
    await expect.element(card.getByText("Check test coverage.")).toBeVisible();
    const compare = studio().getByRole("region", { name: "Compare" });
    await expect.element(compare).toBeVisible();
    expect(compare.element().textContent).toContain("Test review · Check test coverage.");
    await compare.getByRole("button", { name: "Before" }).click();
    expect(compare.element().textContent).toContain("Review · Not set");
    expect(compare.element().textContent).not.toMatch(/Test review|Check test coverage/);
    await compare.getByRole("button", { name: "After" }).click();
    expect(compare.element().textContent).toContain("Test review · Check test coverage.");
    expect(inputs.map((input) => input.request)).toEqual([request, request]);
    expect(inputs[1]?.history).toBeUndefined();
  });

  it("keeps the assistant's request and typed text across tabs and a hidden panel, and aborts it on close", async () => {
    const signals: AbortSignal[] = [];
    let answer = (_reply: TeamFlowProposeReply) => {};
    const propose = (request: TeamFlowProposeRequest) => {
      signals.push(request.signal);
      return new Promise<TeamFlowProposeReply>((resolve) => (answer = resolve));
    };
    await using app = await installStudio({ versions: [published] });
    await expect.element(page.getByRole("button", { name: "Open Review crew" })).toBeVisible();
    await app.router.navigate({ to: "/" });
    await expect
      .element(page.getByRole("heading", { name: "Saved teams" }))
      .not.toBeInTheDocument();
    const mounted = await render(
      <AppAtomRegistryProvider>
        <TeamFlowStudio
          environmentId={ENVIRONMENT_ID}
          draftKey={ensurePublishedDraft(ENVIRONMENT_ID, published)}
          onClose={() => {}}
          onPropose={propose}
        />
      </AppAtomRegistryProvider>,
    );
    const composer = studio().getByLabelText("Request for the team editor");
    await composer.fill("Recolor the review");
    await userEvent.keyboard("{Enter}");
    await expect.element(studio().getByText("The editor is working on it…")).toBeVisible();

    await studio().getByRole("button", { name: "Settings", exact: true }).click();
    await studio().getByRole("button", { name: "Hide the side panel" }).click();
    await studio().getByRole("button", { name: "Show the side panel" }).click();
    await studio().getByRole("button", { name: "Chat", exact: true }).click();
    expect(signals[0]?.aborted).toBe(false);
    await expect.element(studio().getByRole("button", { name: "Stop generation" })).toBeVisible();
    await expect.element(studio().getByText("The editor is working on it…")).toBeVisible();

    // Only the look changes, which the diff doesn't count, so there is nothing to apply.
    answer({
      explanation: "Made the review purple.",
      graph: {
        ...studioTeam,
        nodes: studioTeam.nodes.map((node) =>
          node.id === "review" ? { ...node, tone: "purple" } : node,
        ),
      },
    });
    await expect
      .element(studio().getByText("The assistant returned the same graph.", { exact: false }))
      .toBeVisible();
    await expect.element(studio().getByText("Made the review purple.")).not.toBeInTheDocument();
    await expect
      .element(studio().getByRole("region", { name: "Proposal" }))
      .not.toBeInTheDocument();
    await expect
      .element(studio().getByRole("button", { name: "Apply to draft" }))
      .not.toBeInTheDocument();

    await composer.fill("Half a thought");
    await studio().getByRole("button", { name: "Versions", exact: true }).click();
    await studio().getByRole("button", { name: "Chat", exact: true }).click();
    await expect.element(composer).toHaveValue("Half a thought");

    await composer.click();
    await userEvent.keyboard("{Enter}");
    await expect.element(studio().getByText("The editor is working on it…")).toBeVisible();
    await mounted[Symbol.asyncDispose]();
    expect(signals[1]?.aborted).toBe(true);
  });

  it("refuses edits that would break a router's branches, explains problems and discards a new draft", async () => {
    const routed: TeamFlow = {
      name: "Routed crew",
      agents: [
        { id: "lead", name: "Lead", modelSelection: { instanceId: codex, model: "gpt-5.5" } },
        { id: "dev", name: "Developer", modelSelection: { instanceId: codex, model: "gpt-5.5" } },
      ],
      entry: "start",
      nodes: [
        { id: "start", name: "Message", kind: "start" },
        { id: "route", name: "Sort", kind: "router", agentId: "lead", context: "thread" },
        { id: "answer", name: "Answer", kind: "output", agentId: "lead", context: "thread" },
        { id: "build", name: "Build", kind: "agent", agentId: "dev", context: "thread" },
        { id: "test", name: "Tests", kind: "agent", agentId: "dev", context: "fresh" },
        { id: "review", name: "Review", kind: "agent", agentId: "dev", context: "fresh" },
        { id: "out", name: "Result", kind: "output" },
        { id: "orphan", name: "Orphan", kind: "output" },
      ],
      edges: [
        { from: "start", to: "route", kind: "next" },
        { from: "route", to: "answer", kind: "next", when: "Question" },
        { from: "route", to: "build", kind: "next", when: "Task" },
        { from: "build", to: "test", kind: "next" },
        { from: "build", to: "review", kind: "next" },
        { from: "test", to: "out", kind: "next" },
        { from: "review", to: "out", kind: "next" },
      ],
    };
    expect(validateTeamFlow(routed).map((issue) => issue.path)).toEqual(["nodes.orphan"]);
    await using _app = await installStudio({ versions: [published] });
    await expect.element(page.getByRole("heading", { name: "Saved teams" })).toBeVisible();
    const key = createUnpublishedDraft(ENVIRONMENT_ID, routed);
    const problems = () =>
      validateTeamFlow(getTeamFlowDraft(key)!.draft).map((issue) => issue.path);
    openTeamFlowStudio(key);
    await expect.element(studio()).toBeVisible();
    // A new draft lives only in memory, so leaving the page asks first.
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);

    await studio().getByRole("button", { name: "1 to fix" }).click();
    const fixes = studio().getByRole("region", { name: "Problems to fix before publishing" });
    await expect.element(fixes.getByText("Orphan")).toBeVisible();
    await expect
      .element(fixes.getByText("Nothing leads to this step, so it never runs."))
      .toBeVisible();

    // Build is the router's Task branch and leads to two steps.
    await step("Build").click();
    await studio().getByRole("button", { name: "Add step" }).click();
    await expect
      .element(page.getByRole("menuitem", { name: /^Parallel to Build/ }))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(page.getByText("A router runs one of its branches.", { exact: false }))
      .toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: /^Output: the team's answer/ }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    await step("Build").click();
    await studio().getByRole("button", { name: "Settings", exact: true }).click();
    await expect.element(studio().getByRole("button", { name: "Delete step" })).toBeDisabled();
    await expect
      .element(studio().getByText("This router branch leads to several steps.", { exact: false }))
      .toBeVisible();
    await step("Build").click();
    await userEvent.keyboard("{Delete}");
    await expect.element(step("Build")).toBeVisible();

    // Allowed edits keep the graph valid: another branch on the router, a parallel to Review.
    await step("Sort").click();
    await studio().getByRole("button", { name: "Add step" }).click();
    await page.getByRole("menuitem", { name: /^Output: the team's answer/ }).click();
    await step("Review").click();
    await studio().getByRole("button", { name: "Add step" }).click();
    await page.getByRole("menuitem", { name: /^Parallel to Review/ }).click();
    expect(problems()).toEqual(["nodes.orphan"]);

    await studio().getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Discard this draft" }).click();
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await expect.element(studio()).not.toBeInTheDocument();
    expect(getTeamFlowDraft(key)).toBeUndefined();
    expect(page.getByRole("button", { name: "Open Routed crew" }).elements()).toEqual([]);
  });

  it("offers a step only results every route to it produces and lets it clear one that isn't", async () => {
    const dev = (id: string, name: string, kind: "agent" | "router" = "agent") =>
      ({ id, name, kind, agentId: "dev", context: "fresh" }) as const;
    const joined: TeamFlow = {
      name: "Joined crew",
      agents: [
        { id: "dev", name: "Developer", modelSelection: { instanceId: codex, model: "gpt-5.5" } },
      ],
      entry: "start",
      nodes: [
        { id: "start", name: "Message", kind: "start" },
        dev("route", "Sort", "router"),
        dev("fast", "Quick fix"),
        dev("deep", "Rewrite"),
        { ...dev("join", "Merge"), context: "selected", inputs: ["fast"] },
        dev("lint", "Lint"),
        dev("test", "Tests"),
        { ...dev("check", "Summary"), context: "selected", inputs: ["lint"] },
        { id: "out", name: "Result", kind: "output" },
      ],
      edges: [
        { from: "start", to: "route", kind: "next" },
        { from: "route", to: "fast", kind: "next", when: "Small" },
        { from: "route", to: "deep", kind: "next", when: "Large" },
        { from: "fast", to: "join", kind: "next" },
        { from: "deep", to: "join", kind: "next" },
        { from: "join", to: "lint", kind: "next" },
        { from: "join", to: "test", kind: "next" },
        { from: "lint", to: "check", kind: "next" },
        { from: "test", to: "check", kind: "next" },
        { from: "check", to: "out", kind: "next" },
      ],
    };
    expect(validateTeamFlow(joined).map((issue) => issue.path)).toEqual(["nodes.join"]);
    await using _app = await installStudio({ versions: [published] });
    await expect.element(page.getByRole("heading", { name: "Saved teams" })).toBeVisible();
    const key = createUnpublishedDraft(ENVIRONMENT_ID, joined);
    const problems = () =>
      validateTeamFlow(getTeamFlowDraft(key)!.draft).map((issue) => issue.path);
    openTeamFlowStudio(key);
    await expect.element(studio()).toBeVisible();
    const reads = () => studio().getByRole("group", { name: "Results this step reads" });
    const offered = () =>
      reads()
        .getByRole("checkbox")
        .elements()
        .map((box) => box.closest("label")?.textContent);

    // The Large route skips Quick fix, so Merge may not read it; the chosen one stays to clear.
    await step("Merge").click();
    await studio().getByRole("button", { name: "Settings", exact: true }).click();
    await expect.element(reads()).toBeVisible();
    expect(offered()).toEqual(["Sort", "Quick fix"]);
    await reads().getByRole("checkbox", { name: "Quick fix" }).click();
    await reads().getByRole("checkbox", { name: "Sort" }).click();
    await vi.waitFor(() => expect(problems()).toEqual([]));
    expect(offered()).toEqual(["Sort"]);

    // Lint and Tests run side by side after Merge, so Summary may read either or both.
    await step("Summary").click();
    await expect.element(reads().getByRole("checkbox", { name: "Tests" })).toBeVisible();
    expect(offered()).toEqual(["Sort", "Merge", "Lint", "Tests"]);
    await reads().getByRole("checkbox", { name: "Tests" }).click();
    await vi.waitFor(() =>
      expect(
        getTeamFlowDraft(key)!.draft.nodes.find((node) => node.id === "check")?.inputs,
      ).toEqual(["lint", "test"]),
    );
    expect(problems()).toEqual([]);
  });

  describe("execution choices", () => {
    const draft = (flowId = published.id) =>
      getTeamFlowDraft(teamFlowDraftKey(ENVIRONMENT_ID, flowId))!.draft;
    const chooseExecution = async (agent: string, label: "Text only" | "Full agent") => {
      await studio()
        .getByRole("combobox", { name: `How ${agent} works` })
        .click();
      await page.getByRole("option", { name: label, exact: true }).click();
    };
    const editAgentOf = async (name: string) => {
      await step(name).click();
      await studio().getByRole("button", { name: "Settings", exact: true }).click();
      await studio()
        .getByRole("button", { name: /^Edit agent( for all its steps)?$/ })
        .click();
    };

    it("shows what Text only changes on every step first, and can switch just one step", async () => {
      await using _app = await installStudio({ versions: [published] }, undefined, true);
      await openCrew();
      await editAgentOf("Fix");
      await chooseExecution("Developer", "Text only");
      const effects = studio().getByRole("alert", { name: "Switch to text only" });
      await expect
        .element(effects.getByText("Build: The thread becomes a fresh session."))
        .toBeVisible();
      await expect
        .element(effects.getByText("Fix: Its last session in this run becomes a fresh session."))
        .toBeVisible();
      await expect
        .element(effects.getByText("Answer: The thread becomes a fresh session."))
        .toBeVisible();
      // Listing the effects changes nothing.
      expect(draft()).toEqual(studioTeam);

      await effects.getByRole("button", { name: "Only for Fix" }).click();
      await vi.waitFor(() => expect(draft().agents).toHaveLength(3));
      const copy = draft().agents[2]!;
      expect(copy).toMatchObject({
        execution: "text",
        modelSelection: { instanceId: codex, model: "gpt-5.5" },
      });
      expect(draft().nodes.find((node) => node.id === "fix")).toMatchObject({
        agentId: copy.id,
        context: "fresh",
      });
      expect(draft().nodes.find((node) => node.id === "build")).toMatchObject({
        agentId: "dev",
        context: "thread",
      });
      expect(validateTeamFlow(draft())).toEqual([]);
      await expect.element(step("Fix")).toHaveAccessibleName(/Text only/);
      await expect.element(step("Build")).not.toHaveAccessibleName(/Text only/);
      // A text-only agent has no permissions, workspace or skills to set.
      await expect
        .element(studio().getByRole("combobox", { name: `How ${copy.name} works` }))
        .toHaveTextContent("Text only");
      expect(
        studio()
          .getByRole("combobox", { name: /^(Permissions|Workspace) of / })
          .elements(),
      ).toEqual([]);

      // The switch is one edit, so one Undo brings the shared agent back everywhere.
      await studio().getByRole("button", { name: "Undo", exact: true }).click();
      await vi.waitFor(() => expect(draft()).toEqual(studioTeam));

      await editAgentOf("Build");
      await chooseExecution("Developer", "Text only");
      await studio()
        .getByRole("alert", { name: "Switch to text only" })
        .getByRole("button", { name: "Switch to text only" })
        .click();
      await vi.waitFor(() =>
        expect(draft().agents.find((agent) => agent.id === "dev")?.execution).toBe("text"),
      );
      expect(
        draft()
          .nodes.filter((node) => node.agentId === "dev")
          .map((node) => node.context),
      ).toEqual(["fresh", "fresh", "fresh"]);
      expect(validateTeamFlow(draft())).toEqual([]);

      // Full agent is the person's own choice; it gives back tools without touching contexts.
      await chooseExecution("Developer", "Full agent");
      await vi.waitFor(() =>
        expect(draft().agents.find((agent) => agent.id === "dev")).not.toHaveProperty("execution"),
      );
      await expect
        .element(studio().getByRole("combobox", { name: "Permissions of Developer" }))
        .toBeVisible();
    });

    it("offers a source step only from earlier steps every route produces, the same agent's for Continue", async () => {
      await using _app = await installStudio({ versions: [published] }, undefined, true);
      await openCrew();
      const pickContext = async (stepName: string, label: string) => {
        await step(stepName).click();
        await studio().getByRole("button", { name: "Settings", exact: true }).click();
        await studio()
          .getByRole("combobox", { name: `Context for ${stepName}` })
          .click();
        await page.getByRole("option", { name: label, exact: true }).click();
      };
      const sources = async (stepName: string) => {
        await studio()
          .getByRole("combobox", { name: `Source step for ${stepName}` })
          .click();
        const names = page
          .getByRole("option")
          .elements()
          .map((option) => option.textContent);
        return names;
      };

      // Fix runs the Developer, so it may go on only in Build's session, not Review's.
      await pickContext("Fix", "Continue from step");
      expect(await sources("Fix")).toEqual(["Choose a step…", "Build"]);
      await page.getByRole("option", { name: "Build", exact: true }).click();
      await vi.waitFor(() =>
        expect(draft().nodes.find((node) => node.id === "fix")).toMatchObject({
          context: "from-step",
          sourceStepId: "build",
        }),
      );

      // Fix already continues Build. Answer can continue Fix, but not that same turn of Build.
      await pickContext("Answer", "Continue from step");
      expect(await sources("Answer")).toEqual(["Choose a step…", "Build", "Fix"]);
      await page.getByRole("option", { name: "Build", exact: true }).click();
      await vi.waitFor(() =>
        expect(
          validateTeamFlow(draft()).some((issue) => issue.path === "nodes.output.sourceStepId"),
        ).toBe(true),
      );
      await studio().getByRole("button", { name: "2 to fix" }).click();
      const fixes = studio().getByRole("region", { name: "Problems to fix before publishing" });
      await expect
        .element(
          fixes
            .getByText(
              "Two steps continue the same session. Choose a different source or start a fresh session.",
            )
            .first(),
        )
        .toBeVisible();
      await fixes.getByRole("button", { name: /Answer/ }).click();
      await sources("Answer");
      await page.getByRole("option", { name: "Fix", exact: true }).click();
      await vi.waitFor(() => expect(validateTeamFlow(draft())).toEqual([]));

      // Compact may start from any agent's earlier step.
      await pickContext("Answer", "Compact");
      expect(await sources("Answer")).toEqual(["Choose a step…", "Build", "Review", "Fix"]);
      await page.getByRole("option", { name: "Review", exact: true }).click();
      await vi.waitFor(() => expect(validateTeamFlow(draft())).toEqual([]));

      // Leaving those contexts drops the source with them.
      await pickContext("Answer", "A fresh session");
      await vi.waitFor(() =>
        expect(draft().nodes.find((node) => node.id === "output")).not.toHaveProperty(
          "sourceStepId",
        ),
      );
    });

    it("imports a file's scripts and text-only agents as they are, after showing each script", async () => {
      const scripted: TeamFlow = {
        ...studioTeam,
        agents: studioTeam.agents.map((agent) =>
          agent.id === "reviewer" ? { ...agent, execution: "text" as const } : agent,
        ),
        nodes: [
          ...studioTeam.nodes.filter((node) => node.id !== "output"),
          {
            id: "lint",
            name: "Lint",
            kind: "script",
            script: { path: "scripts/lint.sh", args: ["--fix", ""] },
          },
          studioTeam.nodes.find((node) => node.id === "output")!,
        ],
        edges: [
          ...studioTeam.edges.filter((edge) => edge.to !== "output"),
          { from: "fix", to: "lint", kind: "next" },
          { from: "lint", to: "output", kind: "next" },
        ],
      };
      expect(validateTeamFlow(scripted)).toEqual([]);
      await using _app = await installStudio({ versions: [published] }, undefined, true);
      await page.getByRole("button", { name: "Import", exact: true }).click();
      await userEvent.upload(
        page.getByLabelText("Team file"),
        new File([JSON.stringify(exportTeamFlowFile(scripted))], "crew.t3team.json", {
          type: "application/json",
        }),
      );
      const scripts = page.getByRole("region", { name: "Scripts in this file" });
      await expect.element(scripts.getByText('"scripts/lint.sh" ["--fix",""]')).toBeVisible();
      await expect.element(page.getByText("Text only", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Import as a draft" }).click();
      await expect.element(studio()).toBeVisible();
      await expect.element(step("Lint")).toHaveAccessibleName(/scripts\/lint\.sh/);
      await expect.element(step("Review")).toHaveAccessibleName(/Text only/);
      await studio().getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Discard this draft" }).click();
      await page.getByRole("button", { name: "Discard", exact: true }).click();
    });

    it("authors a script step with an exact preview and simulates it without running it", async () => {
      await using _app = await installStudio({ versions: [published] }, undefined, true);
      await openCrew();
      await step("Review").click();
      await studio().getByRole("button", { name: "Add step" }).click();
      await page.getByRole("menuitem", { name: /^Script: run a project file/ }).click();
      const script = () => draft().nodes.find((node) => node.kind === "script");
      const file = studio().getByRole("textbox", { name: "Project file for Run script" });

      await file.fill("../outside.sh");
      await userEvent.keyboard("{Enter}");
      await expect.element(studio().getByText("Not saved:", { exact: false })).toBeVisible();
      expect(script()).not.toHaveProperty("script");

      await file.fill("scripts/check.sh");
      await userEvent.keyboard("{Enter}");
      await studio().getByRole("button", { name: "Add argument" }).click();
      await studio().getByRole("textbox", { name: "Argument 1" }).fill("a b ");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(script()?.script).toEqual({ path: "scripts/check.sh", args: ["a b "] }),
      );
      const preview = studio().getByRole("region", { name: "What each run asks you to approve" });
      await expect.element(preview.getByText('"scripts/check.sh"')).toBeVisible();
      await expect.element(preview.getByText('["a b "]')).toBeVisible();
      await expect.element(step("Run script")).toHaveAccessibleName(/scripts\/check\.sh/);
      expect(validateTeamFlow(draft())).toEqual([]);

      expect(script()).not.toHaveProperty("inputs");
      const reads = studio().getByRole("group", { name: "Results it reads" });
      await reads.getByRole("checkbox", { name: "Review" }).click();
      await vi.waitFor(() => expect(script()?.inputs).toEqual(["review"]));
      expect(validateTeamFlow(draft())).toEqual([]);
      await reads.getByRole("checkbox", { name: "Review" }).click();
      await vi.waitFor(() => expect(script()).not.toHaveProperty("inputs"));
      await reads.getByRole("checkbox", { name: "Build" }).click();
      await vi.waitFor(() => expect(script()?.inputs).toEqual(["build"]));
      expect(validateTeamFlow(draft())).toEqual([]);

      await studio().getByRole("button", { name: "Simulate" }).click();
      await studio().getByRole("button", { name: "Start simulation" }).click();
      const waiting = studio().getByText(
        "Run script would ask you to run scripts/check.sh. The simulation runs nothing.",
      );
      for (let moment = 0; moment < 12 && waiting.elements().length === 0; moment++)
        await studio().getByRole("button", { name: "Next moment" }).click();
      await expect.element(waiting).toBeVisible();
      await studio().getByRole("button", { name: "Close the simulation" }).click();

      await studio().getByRole("button", { name: "Publish v2" }).click();
      await expect.element(page.getByText("Published Review crew v2")).toBeVisible();
    });

    it("refuses a proposal that widens a text-only agent, and names the change", async () => {
      const textTeam: TeamFlow = {
        ...studioTeam,
        agents: studioTeam.agents.map((agent) =>
          agent.id === "reviewer" ? { ...agent, execution: "text" as const } : agent,
        ),
      };
      using _assistant = answerRpc(WS_METHODS.teamFlowsPropose, ((input: TeamFlowProposalInput) =>
        Effect.succeed({
          explanation: "Gave the reviewer its tools.",
          graph: {
            ...input.graph!,
            agents: input.graph!.agents.map(({ execution: _execution, ...agent }) => agent),
          },
        } satisfies TeamFlowProposal)) as never);
      // Its own id, so no version the app loaded in another test stands in for it.
      const flowId = "flow-text";
      await using _app = await installStudio(
        { versions: [{ ...published, id: flowId, graph: textTeam }] },
        undefined,
        true,
      );
      using _draft = {
        [Symbol.dispose]: () => discardTeamFlowDraft(teamFlowDraftKey(ENVIRONMENT_ID, flowId)),
      };
      await openCrew();
      await expect.element(step("Review")).toHaveAccessibleName(/Text only/);
      await studio().getByLabelText("Request for the team editor").fill("Give the reviewer tools");
      await userEvent.keyboard("{Enter}");
      const proposal = studio().getByRole("region", { name: "Proposal" });
      await expect.element(proposal.getByText("Text only → Full agent · 1 step")).toBeVisible();
      await expect
        .element(proposal.getByText("This proposal adds or widens a script", { exact: false }))
        .toBeVisible();
      await expect.element(proposal.getByRole("button", { name: "Apply to draft" })).toBeDisabled();
      await proposal.getByRole("button", { name: "Reject", exact: true }).click();
      expect(draft(flowId)).toEqual(textTeam);
    });

    it("offers none of it on a server that can't keep it, and refuses to save or import it there", async () => {
      await using _app = await installStudio({ versions: [published] });
      await openCrew();
      await editAgentOf("Review");
      await expect
        .element(studio().getByRole("combobox", { name: "Permissions of Reviewer" }))
        .toBeVisible();
      expect(studio().getByRole("combobox", { name: "How Reviewer works" }).elements()).toEqual([]);
      await studio().getByRole("button", { name: "Add step" }).click();
      await expect.element(page.getByRole("menuitem", { name: /^Router/ })).toBeVisible();
      expect(page.getByRole("menuitem", { name: /^Script/ }).elements()).toEqual([]);
      await userEvent.keyboard("{Escape}");

      // A text-only agent that got into the draft another way is refused, never saved as full.
      const key = teamFlowDraftKey(ENVIRONMENT_ID, published.id);
      editTeamFlowDraft(key, (graph) => ({
        ...graph,
        agents: graph.agents.map((agent) =>
          agent.id === "reviewer" ? { ...agent, execution: "text" as const } : agent,
        ),
      }));
      await studio().getByRole("button", { name: "Publish v2" }).click();
      await expect
        .element(
          page.getByText("This environment can't keep text-only agents, scripts or source steps"),
        )
        .toBeVisible();
      await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeEnabled();
      editTeamFlowDraft(key, () => studioTeam);
      await studio().getByRole("button", { name: "Close the editor" }).click();

      const file = exportTeamFlowFile({
        ...studioTeam,
        agents: studioTeam.agents.map((agent) =>
          agent.id === "reviewer" ? { ...agent, execution: "text" as const } : agent,
        ),
      });
      await page.getByRole("button", { name: "Import", exact: true }).click();
      await userEvent.upload(
        page.getByLabelText("Team file"),
        new File([JSON.stringify(file)], "crew.t3team.json", { type: "application/json" }),
      );
      await expect
        .element(
          page.getByText("This team uses text-only agents, scripts or source steps", {
            exact: false,
          }),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Import as a draft" })).toBeDisabled();
    });
  });

  it("imports a file only after each agent without a ready model gets one", async () => {
    const file = exportTeamFlowFile(studioTeam);
    const hinted = {
      ...file,
      flow: {
        ...file.flow,
        agents: file.flow.agents.map((agent) =>
          agent.id === "reviewer" ? { ...agent, model: { model: "model-not-here" } } : agent,
        ),
      },
    };
    await using _app = await installStudio({ versions: [published] });
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await userEvent.upload(
      page.getByLabelText("Team file"),
      new File([JSON.stringify(hinted)], "crew.t3team.json", { type: "application/json" }),
    );
    await expect
      .element(page.getByRole("button", { name: "Model of Developer: gpt-5.5" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Model of Reviewer: Choose a model" }))
      .toBeVisible();
    await expect.element(page.getByText("1 agent still needs a model")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Import as a draft" })).toBeDisabled();

    await page.getByRole("button", { name: "Model of Reviewer: Choose a model" }).click();
    await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
    await page.getByRole("button", { name: "Import as a draft" }).click();
    await expect.element(studio()).toBeVisible();
    await expect.element(step("Review")).toHaveAccessibleName(/GPT-5\.4/);
    await studio().getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Discard this draft" }).click();
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await expect.element(studio()).not.toBeInTheDocument();
  });

  it("opens an archived team read-only and fits a narrow window", async () => {
    await using _app = await installStudio(
      { versions: [published], archivedIds: ["flow-1"] },
      { width: 420, height: 860 },
    );
    await expect.element(page.getByText("Archived", { exact: true }).first()).toBeVisible();
    await page.getByRole("button", { name: "Open Review crew" }).click();
    await expect.element(studio()).toBeVisible();
    await expect.element(studio().getByRole("note")).toBeVisible();
    await expect.element(studio().getByRole("button", { name: "Publish v2" })).toBeDisabled();
    await expect.element(studio().getByLabelText("Request for the team editor")).toBeDisabled();

    await step("Build").click();
    await studio().getByRole("button", { name: "Settings", exact: true }).click();
    expect(studio().getByRole("button", { name: "Own copy for this step" }).elements()).toEqual([]);

    // The side panel stacks under the canvas instead of squeezing it, and nothing scrolls sideways.
    const region = studio().element();
    const canvas = studio().getByRole("group", { name: "Team graph" }).element();
    const pane = studio().getByRole("complementary", { name: "Side panel" }).element();
    expect(region.scrollWidth).toBeLessThanOrEqual(region.clientWidth);
    expect(pane.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      canvas.getBoundingClientRect().bottom - 1,
    );
    expect(canvas.getBoundingClientRect().width).toBeGreaterThan(360);
  });

  const versionOf = (version: number, name = "Review crew"): TeamFlowVersion => ({
    ...published,
    version,
    publishedAt: `2026-12-0${version}T10:00:00.000Z`,
    graph: { ...studioTeam, name },
  });
  const teamFlowPicks = (threadId: string) =>
    commandsFor(threadId).flatMap((command) =>
      command.type === "thread.metadata.update" && command.agentTeamId !== undefined
        ? [command.agentTeamId]
        : [],
    );

  it("pins a team's version for the next messages and moves to a newer one only on Update", async () => {
    await using _environment = await install([], true, {
      versions: [versionOf(1), versionOf(2)],
    });
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${fourth.id}`);
    await using _app = app;
    await expect.element(page.getByText("Answer 0 for thread-team-fourth.")).toBeVisible();

    await teamChip("Auto").click();
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Review crew\s*Version 2$/ }))
      .toBeVisible();
    await page.getByRole("menuitemradio", { name: /Review crew/ }).click();
    await expect.element(teamChip("Review crew v2")).toBeVisible();
    // A version runs the models its graph names, so the thread's model stays.
    expect(commandsFor(fourth.id).map((command) => command.type)).not.toContain(
      "thread.model-selection.set",
    );
    await send("First with v2");
    await vi.waitFor(() => expect(teamFlowPicks(fourth.id)).toEqual([teamFlowPick("flow-1", 2)]));

    // A newer version is offered, never applied by itself.
    setTeamFlows([versionOf(1), versionOf(2), versionOf(3)]);
    const notice = page.getByText("Review crew has version 3. This thread uses version 2.");
    await expect.element(notice).toBeVisible();
    await expect.element(teamChip("Review crew v2")).toBeVisible();
    await teamChip("Review crew v2").click();
    await expect
      .element(
        page.getByRole("menuitemradio", {
          name: /^Review crew\s*Version 2\. Version 3 is available\.$/,
        }),
      )
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await page.getByRole("button", { name: "Update", exact: true }).click();
    await expect.element(teamChip("Review crew v3")).toBeVisible();
    await expect.element(notice).not.toBeInTheDocument();
    await send("Next with v3");
    await vi.waitFor(() =>
      expect(teamFlowPicks(fourth.id)).toEqual([
        teamFlowPick("flow-1", 2),
        teamFlowPick("flow-1", 3),
      ]),
    );

    // Archived, the thread keeps its version and says so; gone, the message waits.
    setTeamFlows([versionOf(1), versionOf(2), versionOf(3)], { archivedIds: ["flow-1"] });
    await teamChip("Review crew v3").click();
    await expect.element(page.getByText("Archived. This thread keeps version 3.")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    setTeamFlows([]);
    await expect.element(teamChip("Team unavailable")).toBeVisible();
    const sent = commandsFor(fourth.id).length;
    await send("Without a team");
    await expect.element(page.getByText("Message not sent")).toBeVisible();
    expect(commandsFor(fourth.id)).toHaveLength(sent);
  });

  it("blocks a version pick on a server that keeps no versioned teams", async () => {
    await using _environment = await install([]);
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${fifth.id}`);
    await using _app = app;
    await expect.element(teamChip("Auto")).toBeVisible();
    useComposerDraftStore
      .getState()
      .setAgentTeam(scopeThreadRef(ENVIRONMENT_ID, fifth.id), teamFlowPick("flow-1", 1));
    await expect.element(teamChip("Team unavailable")).toBeVisible();
    await send("Runs nowhere");
    await expect
      .element(page.getByText("doesn't support versioned agent teams", { exact: false }))
      .toBeVisible();
    expect(commandsFor(fifth.id)).toEqual([]);
  });

  it("shows a team run on its own version's graph, controls it and reviews it in the editor", async () => {
    await using _environment = await install([], true, {
      versions: [published, versionOf(2, "Review crew, later")],
    });
    const { router, app } = await openApp(`/${ENVIRONMENT_ID}/${flowRunning.id}`);
    await using _app = app;
    await expect.element(page.getByText("Answer 0 for thread-team-flow.")).toBeVisible();
    useRightPanelStore
      .getState()
      .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, flowRunning.id), "popover", true);
    const section = page.getByRole("region", { name: "Agent team: Review crew v1" });
    await expect.element(section).toBeVisible();
    await expect.element(section.getByRole("status")).toHaveTextContent("Running");
    await expect.element(section.getByRole("group", { name: "Graph of this run" })).toBeVisible();
    const steps = section.getByRole("list", { name: "Steps of this run" });
    await expect
      .element(steps.getByRole("button", { name: /^Build\s*Developer · GPT-5\.5\s*Running/ }))
      .toBeVisible();

    await section.getByRole("button", { name: "Pause", exact: true }).click();
    await vi.waitFor(() =>
      expect(commandsFor(flowRunning.id)).toContainEqual(
        expect.objectContaining({ type: "team-flow.control", runId: flowRunId, action: "pause" }),
      ),
    );

    // The overview leaves zoom to the expanded graph, which shares the panel's selected step.
    expect(section.getByRole("button", { name: "Zoom in" }).elements()).toEqual([]);
    const expand = section.getByRole("button", { name: "Expand graph" });
    await expand.click();
    const expanded = page.getByRole("dialog", { name: "Agent team: Review crew v1" });
    await expect.element(expanded.getByRole("button", { name: "Zoom in" })).toBeVisible();
    const journal = expanded.getByRole("region", { name: "Run journal" });
    await expanded.getByRole("button", { name: /^Build,/ }).click();
    await expect
      .element(journal.getByRole("button", { name: /^Build/, expanded: true }))
      .toBeVisible();
    await expect.element(journal.getByRole("button", { name: "Open step" })).toBeVisible();
    await expect.element(journal.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    updateFakeThread(
      flowThreadAt("waiting-approval", [
        flowStep("start", 1, "completed"),
        flowStep("build", 1, "completed"),
        flowStep("review", 1, "waiting-approval"),
      ]),
    );
    await expect
      .element(journal.getByText("Review waits for you. Approve or decline it in the chat."))
      .toBeVisible();
    await journal.getByRole("button", { name: "Answer in the chat" }).click();
    await expect.element(expanded).not.toBeInTheDocument();
    await expect.element(expand).toHaveFocus();
    await expect
      .element(steps.getByRole("button", { name: /^Build/, expanded: true }))
      .toBeVisible();

    // A failed review waits; Retry names that attempt.
    updateFakeThread(
      flowThreadAt("running", [
        flowStep("start", 1, "completed"),
        flowStep("build", 1, "completed", { summary: "Built the form." }),
        flowStep("review", 1, "failed", { error: "The reviewer's model stopped." }),
      ]),
    );
    const reviewRow = steps.getByRole("button", { name: /^Review.*Failed/ });
    await expect.element(reviewRow).toBeVisible();
    await reviewRow.click();
    await expect.element(section.getByText("Error: The reviewer's model stopped.")).toBeVisible();
    await section.getByRole("button", { name: "Retry Review" }).click();
    await vi.waitFor(() =>
      expect(commandsFor(flowRunning.id)).toContainEqual(
        expect.objectContaining({
          type: "team-flow.control",
          action: "retry",
          stepKey: "review#1",
        }),
      ),
    );

    updateFakeThread(
      flowThreadAt("completed", [
        flowStep("start", 1, "completed"),
        flowStep("build", 1, "completed", { summary: "Built the form." }),
        flowStep("review", 1, "failed", { error: "The reviewer's model stopped." }),
        flowStep("review", 2, "completed", { summary: "Looks right.", tokens: 1200 }),
        flowStep("fix", 1, "completed"),
        flowStep("output", 1, "completed"),
      ]),
    );
    await expect.element(section.getByRole("status")).toHaveTextContent("Finished");
    await expect.element(section.getByText("Attempt 2 · Done · 42 s")).toBeVisible();
    // An older server's single count stands as it is; the first attempt reported nothing.
    await expect.element(section.getByText("1,200 tokens", { exact: true })).toBeVisible();
    await expect.element(section.getByText("All attempts 1,200 tokens (incomplete)")).toBeVisible();
    expect(section.getByRole("button", { name: "Pause", exact: true }).elements()).toEqual([]);
    // A newer version doesn't redraw the run: its graph stays v1's.
    expect(page.getByText("Review crew, later").elements()).toEqual([]);

    const inputs: TeamFlowProposalInput[] = [];
    using _assistant = answerRpc(WS_METHODS.teamFlowsPropose, ((input: TeamFlowProposalInput) => {
      inputs.push(input);
      return Effect.succeed({ explanation: "The review needed a second try; nothing to change." });
    }) as never);
    const ownDraft = ensurePublishedDraft(ENVIRONMENT_ID, published);
    editTeamFlowDraft(ownDraft, (draft) => ({ ...draft, name: "Another draft" }));
    await section.getByRole("button", { name: "Review in the editor" }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/agent-teams"));
    await expect.element(studio()).toBeVisible();
    await expect
      .element(studio().getByText("Reviewing a finished run of v1", { exact: false }))
      .toBeVisible();
    const composer = studio().getByLabelText("Request for the team editor");
    await expect
      .element(composer)
      .toHaveValue("Look at how Review went in this run and suggest what to change.");
    await composer.click();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(studio().getByText("The review needed a second try; nothing to change."))
      .toBeVisible();
    expect(inputs[0]).toMatchObject({
      graph: studioTeam,
      selectedNodeId: "review",
      projectId: PROJECT_ID,
      evidence: { version: 1, status: "completed" },
    });
    expect(inputs[0]?.evidence?.steps.map((step) => `${step.nodeId}#${step.attempt}`)).toEqual([
      "start#1",
      "build#1",
      "review#1",
      "review#2",
      "fix#1",
      "output#1",
    ]);
    // The evidence names steps, not the threads they ran in.
    expect(JSON.stringify(inputs[0]?.evidence)).not.toContain("thread-team-flow");
    await expect.element(studio().getByRole("button", { name: "Publish v3" })).toBeDisabled();
    await studio().getByRole("button", { name: "Close the editor" }).click();
    await page.getByRole("button", { name: "Open Review crew", exact: true }).click();
    await studio().getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Discard this draft" }).click();
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await expect.element(studio()).not.toBeInTheDocument();
    expect(page.getByRole("button", { name: "Open Review crew", exact: true }).elements()).toEqual(
      [],
    );
    expect(getTeamFlowDraft(ownDraft)?.draft.name).toBe("Another draft");
    discardTeamFlowDraft(ownDraft);
  });

  it("shows each attempt's usage, the run's total and what each step runs", async () => {
    const executionTeam: TeamFlow = {
      ...studioTeam,
      agents: [
        studioTeam.agents[0]!,
        {
          id: "writer",
          name: "Writer",
          modelSelection: { instanceId: codex, model: "gpt-5.5" },
          execution: "text",
        },
      ],
      nodes: [
        { id: "start", name: "Message", kind: "start" },
        { id: "build", name: "Build", kind: "agent", agentId: "dev", context: "thread" },
        {
          id: "check",
          name: "Check",
          kind: "script",
          script: { path: "scripts/check.sh", args: ["--strict"] },
        },
        { id: "sub", name: "Polish loop", kind: "subflow", subflowId: "loop" },
        { id: "summary", name: "Summary", kind: "agent", agentId: "writer", context: "fresh" },
      ],
      edges: [
        { from: "start", to: "build", kind: "next" },
        { from: "build", to: "check", kind: "next" },
        { from: "check", to: "sub", kind: "next" },
        { from: "sub", to: "summary", kind: "next" },
      ],
      subflows: [
        {
          id: "loop",
          name: "Loop",
          entry: "inner",
          nodes: [{ id: "inner", name: "Polish", kind: "agent", agentId: "dev", context: "fresh" }],
          edges: [],
        },
      ],
    };
    await using _environment = await install([], true, {
      // Its own version: the app's query cache outlives a test and keeps v1's graph.
      versions: [published, { ...published, version: 4, graph: executionTeam }],
    });
    updateFakeThread(
      flowThreadAt(
        "running",
        [
          flowStep("start", 1, "completed"),
          flowStep("build", 1, "failed", {
            usage: {
              inputTokens: 300,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              requests: 1,
            },
          }),
          flowStep("build", 2, "completed", {
            usage: {
              inputTokens: 1200,
              cachedInputTokens: 900,
              cacheCreationTokens: 100,
              outputTokens: 54,
              requests: 2,
            },
          }),
          flowStep("check", 1, "completed"),
          // A subflow that runs again starts its steps' attempts at one.
          flowStep("inner", 1, "completed", {
            key: "sub#1/inner#1",
            subflowPath: ["sub"],
            usage: { inputTokens: 10, outputTokens: 5 },
          }),
          flowStep("inner", 1, "running", {
            key: "sub#2/inner#1",
            subflowPath: ["sub"],
            threadId: ThreadId.make("thread-team-flow-inner"),
          }),
          flowStep("summary", 1, "failed", { usage: { outputTokens: 0 } }),
          flowStep("summary", 2, "completed", {
            usage: { inputTokens: 40, outputTokens: 0 },
          }),
        ],
        4,
      ),
    );
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${flowRunning.id}`);
    await using _app = app;
    useRightPanelStore
      .getState()
      .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, flowRunning.id), "popover", true);
    const section = page.getByRole("region", { name: "Agent team: Review crew v4" });
    // Cache counts are part of the input; the running attempt has reported nothing yet.
    await expect
      .element(
        section.getByText(
          "Total usage 1,550 in, incl. 900 cache read, 100 cache write · 59 out · 3 model requests (incomplete)",
          { exact: true },
        ),
      )
      .toBeVisible();
    const steps = section.getByRole("list", { name: "Steps of this run" });
    await expect
      .element(steps.getByRole("button", { name: /^Check\s*Script: scripts\/check\.sh\s*Done/ }))
      .toBeVisible();
    await expect
      .element(
        steps.getByRole("button", {
          name: /^Summary\s*Writer · GPT-5\.5 · Text only · Attempt 2\s*Done/,
        }),
      )
      .toBeVisible();
    await expect
      .element(
        steps.getByRole("button", { name: /^Polish\s*Developer · GPT-5\.5 · Attempt 2\s*Running/ }),
      )
      .toBeVisible();

    await steps.getByRole("button", { name: /^Build/ }).click();
    const build = section.getByRole("list", { name: "Attempts of Build" });
    await expect
      .element(
        build.getByText(
          "All attempts 1,500 in, incl. 900 cache read, 100 cache write · 54 out · 3 model requests",
          { exact: true },
        ),
      )
      .toBeVisible();
    // A reported zero is a count, shown as zero.
    await expect
      .element(
        build.getByText("300 in, incl. 0 cache read, 0 cache write · 0 out · 1 model request"),
      )
      .toBeVisible();

    await steps.getByRole("button", { name: /^Polish/ }).click();
    const polish = section.getByRole("list", { name: "Attempts of Polish" });
    await expect.element(polish.getByText("Attempt 1 · Done · 42 s")).toBeVisible();
    await expect.element(polish.getByText("10 in · 5 out", { exact: true })).toBeVisible();
    await expect.element(polish.getByText("Attempt 2 · Running")).toBeVisible();
    await expect.element(polish.getByText("Usage not reported")).toBeVisible();
    await expect
      .element(polish.getByText("All attempts 10 in · 5 out (incomplete)", { exact: true }))
      .toBeVisible();

    await steps.getByRole("button", { name: /^Check/ }).click();
    const check = section.getByRole("list", { name: "Attempts of Check" });
    await expect.element(check.getByText("No model use")).toBeVisible();
    await steps.getByRole("button", { name: /^Summary/ }).click();
    // A provider can report zero output without reporting whether it made a request.
    const summary = section.getByRole("list", { name: "Attempts of Summary" });
    await expect.element(summary.getByText("0 out", { exact: true })).toBeVisible();
    // Requests the provider didn't report are left out, never shown as zero.
    await expect
      .element(
        section
          .getByRole("list", { name: "Attempts of Summary" })
          .getByText("40 in · 0 out", { exact: true }),
      )
      .toBeVisible();

    // The expanded journal shows the same usage beside the full graph.
    await section.getByRole("button", { name: "Expand graph" }).click();
    const journal = page
      .getByRole("dialog", { name: "Agent team: Review crew v4" })
      .getByRole("region", { name: "Run journal" });
    await expect
      .element(
        journal.getByText(
          "Total usage 1,550 in, incl. 900 cache read, 100 cache write · 59 out · 3 model requests (incomplete)",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect
      .element(
        journal
          .getByRole("list", { name: "Attempts of Summary" })
          .getByText("40 in · 0 out", { exact: true }),
      )
      .toBeVisible();
    updateFakeThread(flowRunning);
  });

  it("shows a team script's executable and every argument, and approves one run only", async () => {
    await using _environment = await install([], true, { versions: [published] });
    updateFakeThread({
      ...flowApproval,
      items: flowApproval.items.map((item) =>
        item.type === "approval_request"
          ? ({
              ...item,
              title: "Release",
              prompt: teamFlowScriptApprovalQuestion({
                path: "scripts/release.sh",
                args: ["--tag", "v 1", ""],
              }),
            } as FakeThread["items"][number])
          : item,
      ),
    });
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${flowApproval.id}`);
    await using _app = app;
    const card = page.getByRole("group", { name: "Team script approval: Release" });
    await expect.element(card).toBeVisible();
    const script = card.getByRole("group", { name: "Script to run" });
    await expect.element(script.getByText('"scripts/release.sh"')).toBeVisible();
    await expect.element(script.getByText("3 arguments, passed as written")).toBeVisible();
    const args = script.getByRole("list", { name: "Arguments" }).getByRole("listitem");
    expect(args.elements().map((element) => element.textContent)).toEqual([
      '"--tag"',
      '"v 1"',
      '""',
    ]);
    // The question is shown as its parts, not as the server's raw lines.
    expect(card.getByText("Executable:", { exact: false }).elements()).toEqual([]);
    await expect
      .element(card.getByText("Approving runs this executable once", { exact: false }))
      .toBeVisible();
    expect(card.getByRole("button", { name: "More approval options" }).elements()).toEqual([]);
    expect(card.getByRole("button", { name: "Approve", exact: true }).elements()).toEqual([]);
    expect(page.getByText("Always allow this session").elements()).toEqual([]);
    await card.getByRole("button", { name: "Run script once" }).click();
    await vi.waitFor(() =>
      expect(
        commandsFor(flowApproval.id).filter(
          (command) => command.type === "runtime-request.respond",
        ),
      ).toEqual([expect.objectContaining({ requestId: flowApprovalId, decision: "accept" })]),
    );
    updateFakeThread(flowApproval);
  });

  it("shows the file digest a team script's run pinned beside its executable", async () => {
    await using _environment = await install([], true, { versions: [published] });
    const sha256 = "3a".repeat(32);
    updateFakeThread({
      ...flowApproval,
      items: flowApproval.items.map((item) =>
        item.type === "approval_request"
          ? ({
              ...item,
              title: "Release",
              prompt: teamFlowScriptApprovalQuestion({ path: "scripts/release.sh" }, sha256),
            } as FakeThread["items"][number])
          : item,
      ),
    });
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${flowApproval.id}`);
    await using _app = app;
    const card = page.getByRole("group", { name: "Team script approval: Release" });
    const script = card.getByRole("group", { name: "Script to run" });
    await expect.element(script.getByText('"scripts/release.sh"')).toBeVisible();
    await expect.element(script.getByText("SHA-256 of the file when the run began")).toBeVisible();
    await expect.element(script.getByText(sha256, { exact: true })).toBeVisible();
    await expect.element(script.getByText("No arguments")).toBeVisible();
    await expect
      .element(card.getByText("only while its file still has the SHA-256 above", { exact: false }))
      .toBeVisible();
    expect(card.getByText("SHA-256:", { exact: false }).elements()).toEqual([]);
    updateFakeThread(flowApproval);
  });

  it("warns before redirecting a provider even with a team decision first", async () => {
    await using _environment = await install([], true, { versions: [published] });
    updateFakeThread({
      ...flowApproval,
      runtimeRequests: [
        ...(flowApproval.runtimeRequests ?? []),
        ...(approval.runtimeRequests ?? []),
      ],
      items: [
        ...flowApproval.items,
        { ...approval.items[1]!, ordinal: 3 } as FakeThread["items"][number],
      ],
    });
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${flowApproval.id}`);
    await using _app = app;
    await expect
      .element(page.getByRole("group", { name: "Team approval: Your approval" }))
      .toBeVisible();
    await expect
      .element(page.getByText("Send a message to decline and redirect the agent"))
      .toBeVisible();
    await send("Skip the release script");
    await vi.waitFor(() =>
      expect(commandsFor(flowApproval.id)).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", text: "Skip the release script" }),
      ),
    );
    expect(
      commandsFor(flowApproval.id).filter((command) => command.type === "runtime-request.respond"),
    ).toEqual([expect.objectContaining({ requestId: "team-approval", decision: "decline" })]);
  });

  it("asks only Approve or Decline for a team's approval step, naming the step", async () => {
    await using _environment = await install([], true, { versions: [published] });
    const { app } = await openApp(`/${ENVIRONMENT_ID}/${flowApproval.id}`);
    await using _app = app;
    const card = page.getByRole("group", { name: "Team approval: Your approval" });
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("Ship the release to everyone?")).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Decline", exact: true })).toBeVisible();
    expect(card.getByRole("button", { name: "More approval options" }).elements()).toEqual([]);
    expect(page.getByText("Always allow this session").elements()).toEqual([]);
    await send("Check the next release");
    await vi.waitFor(() =>
      expect(commandsFor(flowApproval.id)).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", text: "Check the next release" }),
      ),
    );
    expect(commandsFor(flowApproval.id).some((cmd) => cmd.type === "runtime-request.respond")).toBe(
      false,
    );
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    await vi.waitFor(() =>
      expect(commandsFor(flowApproval.id)).toContainEqual(
        expect.objectContaining({
          type: "runtime-request.respond",
          requestId: flowApprovalId,
          decision: "accept",
        }),
      ),
    );
  });
});

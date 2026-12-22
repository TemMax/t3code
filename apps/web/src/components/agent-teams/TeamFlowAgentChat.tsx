import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type TeamFlow,
  type TeamFlowEditorContext,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { MessageSquareTextIcon, RotateCcwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { newThreadId } from "../../lib/utils";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useOpenThreadPage } from "../workflows/WorkflowThreadPane";
import type { TeamFlowSelection } from "./TeamFlowInspector";
import { TeamFlowProposalCard } from "./TeamFlowProposalCard";
import {
  applyTeamFlowProposal,
  chatTeamId,
  getTeamFlowDraft,
  nextTeamFlowRequestId,
  rejectTeamFlowProposal,
  setTeamFlowAgentChat,
  setTeamFlowProposal,
  type TeamFlowAgentChat as AgentChat,
  type TeamFlowDraftSession,
} from "./teamFlowDrafts";
import {
  isTeamFlowAsSent,
  sameTeamFlow,
  scopeOf,
  type TeamFlowChange,
} from "./teamFlowEditor.logic";
import { useTeamFlowModels } from "./useTeamFlowModels";
import { teamFlowFailureText, useTeamFlowModelChoices } from "./useTeamFlowModelChoices";

const SYNC_DELAY_MS = 250;
/** The picker's choice of no project: the chat then works in the environment's scratch folder. */
const NO_PROJECT = "none";

export interface TeamFlowAgentChatProps {
  readonly environmentId: EnvironmentId;
  readonly session: TeamFlowDraftSession;
  readonly subflowId: string | null;
  readonly selection: TeamFlowSelection;
  /** Why the draft can't change here; proposals then can't be applied. */
  readonly readOnlyReason?: string;
  readonly compareSide: "before" | "after";
  readonly changes: readonly TeamFlowChange[];
  readonly currentChange: TeamFlowChange | undefined;
  readonly onProposal: (graph: TeamFlow | undefined) => void;
  readonly onLocateChange: (change: TeamFlowChange) => void;
  /** A request to start the composer with, as from a run's review. */
  readonly seedRequest?: string;
}

/** What the person picked on the canvas, as the chat's agent is told of it. */
function chatFocus(graph: TeamFlow, subflowId: string | null, selection: TeamFlowSelection) {
  const scope = scopeOf(graph, subflowId);
  if (!selection || !scope) return;
  switch (selection.type) {
    case "agent":
      return graph.agents.some((agent) => agent.id === selection.id)
        ? { selectedAgentId: selection.id }
        : undefined;
    case "node":
      return scope.nodes.some((node) => node.id === selection.id)
        ? { selectedNodeId: selection.id }
        : undefined;
    case "edge":
      return scope.edges[selection.index] ? { selectedEdgeIndex: selection.index } : undefined;
  }
}

/**
 * The editor chat as a thread: an agent with the project, the web, skills and tools, plus one tool
 * that reads this draft and proposes changes to it. No thread list shows the thread. A saved
 * team's chat is kept with the team until the person ends it; a chat of a team not published yet
 * is deleted with its draft. A proposal is only shown on the canvas until the person applies it.
 */
export function TeamFlowAgentChat(props: TeamFlowAgentChatProps) {
  const { environmentId, session, seedRequest } = props;
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const pickable = projects.filter((project) => !project.isScratch);
  // An environment whose home sits inside a repository offers no folder for a chat without one.
  const scratchOffered =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.scratchWorkspaceRoot !==
    undefined;
  const modelChoices = useTeamFlowModelChoices(environmentId);
  // Used only when the project has no model of its own to start a thread on.
  const fallbackModel = useTeamFlowModels(environmentId).defaultModel();
  const startChat = useAtomCommand(serverEnvironment.startTeamFlowEditorChat, {
    reportFailure: false,
  });
  const findChat = useAtomCommand(serverEnvironment.findTeamFlowEditorChat, {
    reportFailure: false,
  });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const teamId = chatTeamId(session);
  const chat = session.agentChat;
  const [picked, setPicked] = useState<string | null>(null);
  /** Where the team's last chat worked, which the next one starts in unless the person picks. */
  const [remembered, setRemembered] = useState<ProjectId | null>(null);
  const [looking, setLooking] = useState(teamId !== undefined && chat === undefined);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const resume = useStableCallback(async (id: string) => {
    if (chat !== undefined) return;
    const result = await findChat({ environmentId, input: { id } });
    setLooking(false);
    // A server that keeps no chat with a team answers with a failure; the chat then starts anew.
    if (result._tag !== "Success" || result.value === null) return;
    const { threadId, projectId } = result.value;
    setRemembered(projectId);
    if (threadId !== null && getTeamFlowDraft(session.key)?.agentChat === undefined)
      setTeamFlowAgentChat(session.key, { threadId, projectId });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the team's chat is kept on the server, which is asked for it once the editor shows the team
  useEffect(() => {
    if (teamId !== undefined) void resume(teamId);
  }, [resume, teamId]);

  const rememberedProject = pickable.find((project) => project.id === remembered);
  const choice = picked ?? session.review?.projectId ?? rememberedProject?.id ?? NO_PROJECT;
  const project =
    pickable.find((candidate) => candidate.id === choice) ??
    (scratchOffered ? undefined : pickable[0]);
  const canStart = project !== undefined || scratchOffered;

  const start = async () => {
    if (starting || !canStart) return;
    setStarting(true);
    setProblem(null);
    let projectId = project?.id;
    if (projectId === undefined) {
      const scratch = await openScratch({ environmentId, input: {} });
      if (scratch._tag !== "Success") {
        setStarting(false);
        setProblem(
          thrownErrorMessage(squashAtomCommandFailure(scratch), m) ??
            gt`Could not start the chat without a project. Choose a project.`,
        );
        return;
      }
      projectId = scratch.value.id;
    }
    const threadId = newThreadId();
    const result = await startChat({
      environmentId,
      input: {
        threadId,
        projectId,
        ...(teamId === undefined ? {} : { teamId }),
        ...(fallbackModel === null ? {} : { modelSelection: fallbackModel }),
        context: {
          graph: session.draft,
          models: modelChoices(session.draft),
          ...(session.review === undefined ? {} : { evidence: session.review.evidence }),
        },
      },
    });
    setStarting(false);
    if (result._tag === "Failure") {
      setProblem(teamFlowFailureText(result.cause, m));
      return;
    }
    // The draft may have been discarded while the chat started; then nothing holds the thread.
    if (getTeamFlowDraft(session.key) === undefined) return;
    // The team may already have a chat, as one started in another window: that one is shown.
    const started = result.value.threadId;
    if (started !== threadId && teamId !== undefined) {
      const kept = await findChat({ environmentId, input: { id: teamId } });
      if (kept._tag === "Success" && kept.value !== null) projectId = kept.value.projectId;
    }
    if (seedRequest !== undefined)
      useComposerDraftStore
        .getState()
        .setPrompt(scopeThreadRef(environmentId, started), seedRequest);
    setTeamFlowAgentChat(session.key, { threadId: started, projectId });
  };

  if (chat !== undefined)
    return (
      <StartedChat
        {...props}
        chat={chat}
        teamId={teamId}
        project={projects.find((candidate) => candidate.id === chat.projectId)}
        onEnded={() => setRemembered(chat.projectId)}
      />
    );

  if (looking)
    return (
      <p className="p-3 text-xs text-muted-foreground" role="status">
        <T>Loading the chat…</T>
      </p>
    );

  return (
    <section className="grid content-start gap-3 p-3" aria-label={gt`Editor chat`}>
      <p className="flex items-start gap-2 text-sm text-muted-foreground">
        <MessageSquareTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
        <T>
          Talk the team over with an agent that can read the project, search the web and use skills.
          It proposes changes on the graph, and only you apply them.
        </T>{" "}
        {teamId === undefined ? (
          <T>The chat stays out of your threads and is deleted with the draft.</T>
        ) : (
          <T>The chat stays out of your threads and is kept with this team until you end it.</T>
        )}
      </p>
      {canStart ? (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={project?.id ?? NO_PROJECT}
            disabled={starting}
            onValueChange={(value) => {
              if (value !== null) setPicked(value);
            }}
          >
            <SelectTrigger
              aria-label={gt`Project the chat works in`}
              className="min-w-40"
              size="sm"
            >
              <SelectValue>{project?.title ?? gt`No project`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {scratchOffered ? (
                <SelectItem value={NO_PROJECT}>
                  <T>No project</T>
                </SelectItem>
              ) : null}
              {pickable.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button type="button" size="sm" disabled={starting} onClick={() => void start()}>
            {starting ? <Spinner size="sm" /> : null}
            <T>Start chat</T>
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>Add a project to this environment to start the chat.</T>
        </p>
      )}
      {problem === null ? null : (
        <p className="text-xs text-destructive" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

function StartedChat({
  environmentId,
  session,
  subflowId,
  selection,
  readOnlyReason,
  compareSide,
  changes,
  currentChange,
  onProposal,
  onLocateChange,
  chat,
  teamId,
  project,
  onEnded,
}: TeamFlowAgentChatProps & {
  readonly chat: AgentChat;
  readonly teamId: string | undefined;
  readonly project: { readonly title: string; readonly isScratch?: true } | undefined;
  readonly onEnded: () => void;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, chat.threadId);
  const shell = useQuietThreadShell(threadRef);
  const openThreadPage = useOpenThreadPage();
  const modelChoices = useTeamFlowModelChoices(environmentId);
  const syncChat = useAtomCommand(serverEnvironment.syncTeamFlowEditorChat, {
    reportFailure: false,
  });
  const endChat = useAtomCommand(serverEnvironment.endTeamFlowEditorChat, {
    reportFailure: false,
  });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const watch = useAtomValue(
    serverEnvironment.teamFlowEditorWatch({ environmentId, input: { threadId: chat.threadId } }),
  );
  const watched = Option.getOrUndefined(AsyncResult.value(watch));
  const [resync, setResync] = useState(0);

  const proposal = session.proposal;
  const preview =
    proposal !== null && sameTeamFlow(session.draft, proposal.against) ? proposal : null;
  const visible = preview && compareSide === "after" ? preview.graph : session.draft;
  const focus = chatFocus(visible, subflowId, selection);
  const scoped = subflowId !== null && scopeOf(visible, subflowId) !== undefined;

  const context: TeamFlowEditorContext = {
    graph: session.draft,
    ...(preview === null ? {} : { proposal: preview.graph, compareSide }),
    ...focus,
    ...(scoped ? { subflowId } : {}),
    models: modelChoices(session.draft),
    ...(session.review === undefined ? {} : { evidence: session.review.evidence }),
    ...(session.lastDecision === undefined ? {} : { lastDecision: session.lastDecision }),
  };
  // A server that restarted lost the draft, and a dropped proposal is still pending there.
  // The team is sent too: a draft's first publish is what makes its chat the team's.
  const signature = JSON.stringify([context, teamId, watched?.lost ?? 0, resync]);
  const sendContext = useStableCallback(() => {
    void syncChat({
      environmentId,
      input: {
        threadId: chat.threadId,
        ...(teamId === undefined ? {} : { teamId }),
        context,
      },
    });
  });
  /** The team the server was last told this chat is of. */
  const toldTeam = useRef<string | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the draft to the server, where the chat's agent reads it
  useEffect(() => {
    // A team the server has not heard of yet is sent at once: the editor may close right after
    // the publish that made it, and the chat would then stay a draft's.
    const delay = teamId !== undefined && toldTeam.current !== teamId ? 0 : SYNC_DELAY_MS;
    const timer = window.setTimeout(
      () => {
        toldTeam.current = teamId;
        sendContext();
      },
      delay,
      signature,
    );
    return () => window.clearTimeout(timer);
  }, [sendContext, signature, teamId]);

  const arrived = watched?.proposal;
  const showArrived = useStableCallback(() => {
    if (arrived === undefined || arrived.sequence === chat.sequence) return;
    setTeamFlowAgentChat(session.key, { ...chat, sequence: arrived.sequence });
    if (!isTeamFlowAsSent(session.draft, arrived.against)) {
      toastManager.add({
        type: "info",
        title: gt`The draft changed while the agent worked`,
        description: gt`Its proposal was dropped. Ask it again.`,
      });
      // The server still holds the dropped proposal as pending; the draft sent next clears it.
      setResync((count) => count + 1);
      return;
    }
    setTeamFlowProposal(session.key, {
      id: nextTeamFlowRequestId(),
      explanation: arrived.explanation,
      graph: arrived.graph,
      against: session.draft,
    });
    onProposal(arrived.graph);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a proposal arrives from the server's stream, not from an action here
  useEffect(showArrived, [showArrived, arrived?.sequence]);

  const openFull = () => openThreadPage(threadRef);
  // The diff panel and the terminal drawer belong to the full thread view, so both lead there.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };
  // A chat ended in another window loses its thread here while its watch goes on.
  const [seen, setSeen] = useState(false);
  if (shell !== null && !seen) setSeen(true);
  const ended = AsyncResult.isFailure(watch) || (seen && shell === null);
  const end = async () => {
    const { threadId } = chat;
    setTeamFlowAgentChat(session.key, null);
    onEnded();
    const result = await endChat({ environmentId, input: { threadId } });
    // A server that could not end it, or an older one, still loses the thread: a team's chat
    // whose thread is gone counts as ended.
    if (result._tag === "Failure") void deleteThread({ environmentId, input: { threadId } });
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={gt`Editor chat`}>
      <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">
          {project === undefined
            ? null
            : project.isScratch
              ? gt`Works without a project`
              : gt`Works in ${{ project: project.title }}`}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`End this chat and delete it`}
              onClick={() => void end()}
            >
              <RotateCcwIcon />
            </Button>
          }
          label={gt`End this chat and delete it`}
          side="bottom"
        />
      </div>
      {proposal === null ? null : (
        <div className="flex max-h-[45%] shrink-0 flex-col border-b p-3">
          <TeamFlowProposalCard
            environmentId={environmentId}
            session={session}
            proposal={proposal}
            changes={changes}
            currentChange={currentChange}
            readOnlyReason={readOnlyReason}
            onApply={() => {
              const applied = applyTeamFlowProposal(session.key);
              if (applied) onProposal(applied);
            }}
            onReject={() => {
              rejectTeamFlowProposal(session.key);
              onProposal(undefined);
            }}
            onLocateChange={onLocateChange}
          />
        </div>
      )}
      {ended ? (
        <p className="p-3 text-sm text-muted-foreground" role="status">
          <T>This chat is no longer there. End it to start a new one.</T>
        </p>
      ) : shell === null ? (
        <p className="p-3 text-xs text-muted-foreground" role="status">
          <T>Loading the chat…</T>
        </p>
      ) : (
        // The attribute is how the embedded chat knows the keyboard is meant for it.
        <div data-side-chat-pane={chat.threadId} className="flex min-h-0 flex-1 flex-col">
          <BackgroundThreadContext value>
            <ComposerHandleContext value={null}>
              <ChatView
                environmentId={environmentId}
                threadId={chat.threadId}
                routeKind="server"
                embedded={panel}
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
      )}
    </section>
  );
}

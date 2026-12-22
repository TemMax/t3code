import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import { useEffect, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { newThreadId } from "../../lib/utils";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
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
 * that reads this draft and proposes changes to it. No thread list shows the thread, and it is
 * deleted with the draft. A proposal is only shown on the canvas until the person applies it.
 */
export function TeamFlowAgentChat(props: TeamFlowAgentChatProps) {
  const { environmentId, session, seedRequest } = props;
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const modelChoices = useTeamFlowModelChoices(environmentId);
  // Used only when the project has no model of its own to start a thread on.
  const fallbackModel = useTeamFlowModels(environmentId).defaultModel();
  const startChat = useAtomCommand(serverEnvironment.startTeamFlowEditorChat, {
    reportFailure: false,
  });
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const chat = session.agentChat;
  const projectId =
    picked ?? session.review?.projectId ?? projects.find((project) => !project.isScratch)?.id;
  const project = projects.find((candidate) => candidate.id === projectId) ?? projects[0];

  const start = async () => {
    if (project === undefined || starting) return;
    setStarting(true);
    setProblem(null);
    const threadId = newThreadId();
    const result = await startChat({
      environmentId,
      input: {
        threadId,
        projectId: project.id,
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
    if (seedRequest !== undefined)
      useComposerDraftStore
        .getState()
        .setPrompt(scopeThreadRef(environmentId, threadId), seedRequest);
    setTeamFlowAgentChat(session.key, { threadId, projectId: project.id });
  };

  if (chat !== undefined)
    return (
      <StartedChat
        {...props}
        chat={chat}
        projectTitle={projects.find((candidate) => candidate.id === chat.projectId)?.title}
      />
    );

  return (
    <section className="grid content-start gap-3 p-3" aria-label={gt`Editor chat`}>
      <p className="flex items-start gap-2 text-sm text-muted-foreground">
        <MessageSquareTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
        <T>
          Talk the team over with an agent that can read the project, search the web and use skills.
          It proposes changes on the graph, and only you apply them. The chat stays out of your
          threads and is deleted with the draft.
        </T>
      </p>
      {project === undefined ? (
        <p className="text-sm text-muted-foreground">
          <T>Add a project to this environment to start the chat.</T>
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={project.id}
            disabled={starting}
            onValueChange={(value) => {
              if (value !== null) setPicked(value as ProjectId);
            }}
          >
            <SelectTrigger
              aria-label={gt`Project the chat works in`}
              className="min-w-40"
              size="sm"
            >
              <SelectValue>{project.title}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projects.map((candidate) => (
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
  projectTitle,
}: TeamFlowAgentChatProps & {
  readonly chat: AgentChat;
  readonly projectTitle: string | undefined;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(environmentId, chat.threadId);
  const shell = useQuietThreadShell(threadRef);
  const openThreadPage = useOpenThreadPage();
  const modelChoices = useTeamFlowModelChoices(environmentId);
  const syncChat = useAtomCommand(serverEnvironment.syncTeamFlowEditorChat, {
    reportFailure: false,
  });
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
  const signature = JSON.stringify([context, watched?.lost ?? 0, resync]);
  const sendContext = useStableCallback(() => {
    void syncChat({ environmentId, input: { threadId: chat.threadId, context } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the draft to the server, where the chat's agent reads it
  useEffect(() => {
    const timer = window.setTimeout(sendContext, SYNC_DELAY_MS, signature);
    return () => window.clearTimeout(timer);
  }, [sendContext, signature]);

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
  const ended = AsyncResult.isFailure(watch);

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={gt`Editor chat`}>
      <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">
          {projectTitle === undefined ? null : gt`Works in ${{ project: projectTitle }}`}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`End this chat and delete it`}
              onClick={() => setTeamFlowAgentChat(session.key, null)}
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

import type {
  EnvironmentId,
  ProjectId,
  TeamFlow,
  TeamFlowRunEvidence,
  TeamFlowVersion,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { isElectron } from "../../env";
import { sameTeamFlow } from "./teamFlowEditor.logic";

/** What the editor chat says, kept with the draft so a closed studio opens where it was. */
export type TeamFlowChatEntry =
  | {
      readonly id: number;
      readonly role: "person";
      readonly text: string;
      readonly stepName?: string;
    }
  | { readonly id: number; readonly role: "assistant"; readonly text: string }
  | {
      readonly id: number;
      readonly role: "note";
      readonly note: "applied" | "rejected" | "stale" | "invalid" | "failed" | "cancelled";
      readonly detail?: string;
    };

export interface TeamFlowProposal {
  readonly id: number;
  readonly explanation: string;
  readonly graph: TeamFlow;
  /** The draft the proposal was made against; applying it on another one is refused. */
  readonly against: TeamFlow;
}

/** A finished run the editor reviews: the assistant sees what happened, never ids or prompts. */
export interface TeamFlowRunReview {
  readonly evidence: TeamFlowRunEvidence;
  /** The run's project, which decides the providers the assistant may use. */
  readonly projectId?: ProjectId;
  /** A step of the top graph the person picked in the run, which the editor opens selected. */
  readonly selectedNodeId?: string;
  /** What the composer starts with. */
  readonly request: string;
}

export interface TeamFlowDraftSession {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  /** Null until the first publish creates the team. */
  readonly flowId: string | null;
  /** The latest version when the draft started or last published: what a publish replaces. */
  readonly base: TeamFlowVersion | null;
  readonly draft: TeamFlow;
  readonly past: ReadonlyArray<TeamFlow>;
  readonly future: ReadonlyArray<TeamFlow>;
  readonly chat: ReadonlyArray<TeamFlowChatEntry>;
  readonly proposal: TeamFlowProposal | null;
  /** Set when the draft was opened to review a run of `base`. */
  readonly review?: TeamFlowRunReview;
}

const HISTORY_LIMIT = 60;

/**
 * Drafts live for the page's lifetime, per environment and team, so closing the studio, leaving
 * settings or switching tabs keeps them. Only Publish sends a draft anywhere.
 */
const sessions = new Map<string, TeamFlowDraftSession>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, TeamFlowDraftSession> = new Map();
let counter = 0;

const holdUnload = (event: BeforeUnloadEvent) => event.preventDefault();
let holdingUnload = false;

/**
 * Drafts stay in memory only, so prompts never reach the disk; leaving the page with one unsaved
 * asks first. Not in Electron: its window has no `will-prevent-unload` handler, so a held unload
 * would silently block quitting and reloading.
 */
function guardUnload() {
  const hold = !isElectron && [...sessions.values()].some(isTeamFlowDraftDirty);
  if (hold === holdingUnload) return;
  holdingUnload = hold;
  if (hold) window.addEventListener("beforeunload", holdUnload);
  else window.removeEventListener("beforeunload", holdUnload);
}

const notify = () => {
  snapshot = new Map(sessions);
  guardUnload();
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const teamFlowDraftKey = (environmentId: EnvironmentId, flowId: string) =>
  `${environmentId}:${flowId}`;

export function useTeamFlowDrafts(): ReadonlyMap<string, TeamFlowDraftSession> {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export function useTeamFlowDraft(key: string | null): TeamFlowDraftSession | undefined {
  const all = useTeamFlowDrafts();
  return key === null ? undefined : all.get(key);
}

export function getTeamFlowDraft(key: string): TeamFlowDraftSession | undefined {
  return sessions.get(key);
}

/** Opens the draft of a published team, keeping one already in progress. */
export function ensurePublishedDraft(
  environmentId: EnvironmentId,
  version: TeamFlowVersion,
): string {
  const key = teamFlowDraftKey(environmentId, version.id);
  if (!sessions.has(key)) {
    sessions.set(key, {
      key,
      environmentId,
      flowId: version.id,
      base: version,
      draft: version.graph,
      past: [],
      future: [],
      chat: [],
      proposal: null,
    });
    notify();
  }
  return key;
}

/**
 * A draft to review a finished run of `version`. The team's own draft is used when it is still
 * that version unchanged; otherwise the review gets a draft of its own, so it never replaces
 * edits in progress.
 */
export function createReviewDraft(
  environmentId: EnvironmentId,
  version: TeamFlowVersion,
  review: TeamFlowRunReview,
): string {
  const own = teamFlowDraftKey(environmentId, version.id);
  const current = sessions.get(own);
  const fits =
    current === undefined ||
    (current.base?.version === version.version &&
      !isTeamFlowDraftDirty(current) &&
      current.proposal === null);
  const key = fits ? own : `${environmentId}:review-${++counter}`;
  sessions.set(key, {
    key,
    environmentId,
    flowId: version.id,
    base: version,
    draft: version.graph,
    past: [],
    future: [],
    chat: fits ? (current?.chat ?? []) : [],
    proposal: null,
    review,
  });
  notify();
  return key;
}

/** A draft of a published team kept apart from the team's own, as one made to review a run. */
export const isDetachedTeamFlowDraft = (session: TeamFlowDraftSession) =>
  session.flowId !== null &&
  session.key !== teamFlowDraftKey(session.environmentId, session.flowId);

/** A draft for a team that doesn't exist yet: from a template, a file, a copy or a run. */
export function createUnpublishedDraft(environmentId: EnvironmentId, graph: TeamFlow): string {
  const key = `${environmentId}:new-${++counter}`;
  sessions.set(key, {
    key,
    environmentId,
    flowId: null,
    base: null,
    draft: graph,
    past: [],
    future: [],
    chat: [],
    proposal: null,
  });
  notify();
  return key;
}

export function discardTeamFlowDraft(key: string): void {
  if (sessions.delete(key)) notify();
}

function update(key: string, change: (session: TeamFlowDraftSession) => TeamFlowDraftSession) {
  const current = sessions.get(key);
  if (current === undefined) return;
  const next = change(current);
  if (next === current) return;
  sessions.set(key, next);
  notify();
}

/** One undoable edit. A proposal shown against the old draft is dropped, since it no longer fits. */
export function editTeamFlowDraft(key: string, edit: (draft: TeamFlow) => TeamFlow): void {
  update(key, (session) => {
    const draft = edit(session.draft);
    if (sameTeamFlow(draft, session.draft)) return session;
    return {
      ...session,
      draft,
      past: [...session.past, session.draft].slice(-HISTORY_LIMIT),
      future: [],
    };
  });
}

export function undoTeamFlowDraft(key: string): void {
  update(key, (session) => {
    const previous = session.past.at(-1);
    if (previous === undefined) return session;
    return {
      ...session,
      draft: previous,
      past: session.past.slice(0, -1),
      future: [session.draft, ...session.future],
    };
  });
}

export function redoTeamFlowDraft(key: string): void {
  update(key, (session) => {
    const [next, ...rest] = session.future;
    if (next === undefined) return session;
    return { ...session, draft: next, past: [...session.past, session.draft], future: rest };
  });
}

/**
 * After a publish: the draft is now the latest version, and its history starts over. Returns the
 * key the draft now lives under.
 */
export function markTeamFlowPublished(key: string, version: TeamFlowVersion): string {
  // A review was of the version before; the new one has no run yet.
  update(key, ({ review: _review, ...session }) => ({
    ...session,
    flowId: version.id,
    base: version,
    draft: version.graph,
    past: [],
    future: [],
    proposal: null,
  }));
  // A new team's draft moves under its id, where opening the team finds it, unless the team
  // already has a draft there, which it must not replace.
  const session = sessions.get(key);
  const published =
    session === undefined ? key : teamFlowDraftKey(session.environmentId, version.id);
  if (session !== undefined && published !== key && !sessions.has(published)) {
    sessions.delete(key);
    sessions.set(published, { ...session, key: published });
    notify();
    return published;
  }
  return key;
}

/** Replaces the draft with another graph as one undoable edit: a restored version or a file. */
export function replaceTeamFlowDraft(key: string, graph: TeamFlow): void {
  editTeamFlowDraft(key, () => graph);
  update(key, (session) => ({ ...session, proposal: null }));
}

type NewChatEntry = TeamFlowChatEntry extends infer Entry
  ? Entry extends TeamFlowChatEntry
    ? Omit<Entry, "id">
    : never
  : never;

export function addTeamFlowChat(key: string, entry: NewChatEntry): void {
  update(key, (session) => ({
    ...session,
    chat: [...session.chat, { ...entry, id: ++counter } as TeamFlowChatEntry].slice(-80),
  }));
}

export function setTeamFlowProposal(key: string, proposal: TeamFlowProposal | null): void {
  update(key, (session) => ({ ...session, proposal }));
}

export const nextTeamFlowRequestId = () => ++counter;

export function isTeamFlowDraftDirty(session: TeamFlowDraftSession): boolean {
  return session.base === null || !sameTeamFlow(session.base.graph, session.draft);
}

let openStudioKey: string | null = null;
const studioListeners = new Set<() => void>();

/**
 * Which draft the Agent teams settings page shows in the studio. Other surfaces open one by
 * creating a draft, calling this and navigating to that page.
 */
export function openTeamFlowStudio(key: string | null): void {
  if (openStudioKey === key) return;
  openStudioKey = key;
  for (const listener of studioListeners) listener();
}

export function useOpenTeamFlowStudio(): string | null {
  return useSyncExternalStore(
    (listener) => {
      studioListeners.add(listener);
      return () => studioListeners.delete(listener);
    },
    () => openStudioKey,
  );
}

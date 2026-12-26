// oxlint-disable effecttsgo/global-date -- list rows read the wall clock for labels and snooze menus.
import {
  threadGroupRows,
  groupRowsEqual,
  type ThreadGroupRow,
  adjacentGroupMembers,
  threadGroupIcons,
  threadGroupCollapsed,
  threadGroups,
  threadGroupPullRequestCount,
  pinnedThreadsByGroup,
  threadGroupPinTargets,
  partitionGroupWorkers,
  resolveThreadGroupPlacement,
  resolveThreadGroupSection,
  splitThreadGroups,
  type ThreadGroupMemberState,
} from "./threadGroups.ts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  type ThreadGroup,
  sameThreadGroup,
  isListedThreadLineage,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import { formatCompactRelativeElapsed, relativeTimeElapsedMs } from "../relativeTime.ts";
import { resolveThreadProviderStack, type EnvironmentThreadShell } from "./models.ts";
import { groupThreadsByProject, projectFolderDot } from "./projectFolders.ts";
import { ownWorkingSubagentCount, withWorkingSubagents } from "./subagentActivity.ts";
import { createInboxReturnTracker, isThreadWorking } from "./threadInbox.ts";
import { canMarkThreadUnread } from "./threadSelection.ts";
import { threadLimitRecoveryOwnsSnooze } from "./threadExecution.ts";
import { threadHandoffClosesComposer } from "./peerLinks.ts";
import {
  createMemoizedSectionThreadSorters,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  filterVisibleThreadListThreads,
  partitionThreadList,
  resolveThreadListSection,
  searchThreadList,
  type ThreadListMessageMatches,
  type ThreadListSection,
} from "./threadList.ts";
import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
  type ThreadMoveAvailability,
} from "./threadOrder.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";
import { filterSearchableThreads, threadSearchMatchKey } from "./threadSearch.ts";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
  type SnoozePreset,
} from "./threadSettled.ts";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
} from "./threadSort.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus as resolveBaseThreadListRowStatus,
  resolveThreadListStatus as resolveBaseThreadListStatus,
  type ThreadListStatusInput,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "./threadStatus.ts";

/** A queued or drafted task listed above the threads; each app brings its own shape. */
export interface ThreadListPendingTask {
  readonly key: string;
}

/** A row menu entry; structurally an app's native menu action. */
export interface ThreadListMenuAction {
  readonly id?: string;
  readonly title: string;
  readonly image?: string;
}

/** An app's menu action, or a submenu the list layout groups them under. */
export type ThreadListMenuGroup<A> =
  | A
  | {
      id: string;
      title: string;
      image: string;
      subactions: ThreadListMenuGroup<A>[];
    };

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<ThreadListProvider> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread).flatMap((instanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return provider === undefined ? [] : [provider];
  });
  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return stack.at(-1)?.instanceId === currentInstanceId ? stack : [];
}

export function resolveThreadListProviderDrivers(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<string> {
  return resolveThreadListProviderStack(thread, providers).map((provider) => provider.driver);
}

export type { ThreadListStatus };
export type ThreadListSwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

export function threadTitleDeadline(thread: EnvironmentThreadShell | null) {
  if (!thread) return null;
  const grace = resolveThreadListSnoozeGateExpiryMs(thread, {
    now: thread.latestUserMessageAt ?? "",
  });
  return grace === null ? null : grace + 1;
}

export function threadTitleActions(thread: EnvironmentThreadShell, now: string) {
  if (
    thread.archivedAt !== null ||
    !isListedThreadLineage(thread.lineage) ||
    isProviderNativeSubagentThread(thread.source) ||
    threadHandoffClosesComposer(thread.handoff)
  )
    return null;

  const snoozed = effectiveSnoozed(thread, { now });
  if (snoozed && threadLimitRecoveryOwnsSnooze(thread, Date.parse(now))) return null;
  return {
    pin: thread.pinnedAt == null ? "pinThread" : "unpinThread",
    primary: snoozed
      ? "unsnoozeThread"
      : thread.settledOverride === "settled"
        ? "unsettleThread"
        : "settleThread",
    snooze: !snoozed && canSnooze(thread, { now }),
  } as const;
}

export function threadTitleSnoozes(now: Date, presets: readonly SnoozePresetSetting[], resolve: M) {
  const shown = resolveSnoozePresets(now, { presets }, resolve);
  return shown.map(({ id, label, whenLabel }) => ({
    id,
    title: label,
    subtitle: whenLabel,
    pick: () => pickSnoozePreset({ id, shown, now: new Date(), presets, resolve })?.snoozedUntil,
  }));
}

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListSnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: M = mSource,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListSnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly resolve?: M;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: input.resolve ?? mSource,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListSwipeActions(input: {
  readonly variant: ThreadListVariant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
  /** A settled group member can sit in a live group as a card, and still swipes to unsettle. */
  readonly settled?: boolean;
}): {
  readonly primary: Exclude<ThreadListSwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim" || input.settled === true
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

export const THREAD_SWIPE_ACTIONS = [
  "settle",
  "pin",
  "copy-thread",
  "mark-unread",
  "snooze",
] as const;

export const ThreadSwipePreferences = Schema.Struct({
  full: Schema.Literals(THREAD_SWIPE_ACTIONS),
  secondary: Schema.Literals(THREAD_SWIPE_ACTIONS),
}).check(Schema.makeFilter(({ full, secondary }) => full !== secondary));
export type ThreadSwipePreferences = typeof ThreadSwipePreferences.Type;

export const DEFAULT_THREAD_SWIPES: ThreadSwipePreferences = {
  full: "settle",
  secondary: "snooze",
};

export function hasDefaultThreadSwipes(preferences: ThreadSwipePreferences) {
  return (
    preferences.full === DEFAULT_THREAD_SWIPES.full &&
    preferences.secondary === DEFAULT_THREAD_SWIPES.secondary
  );
}

export function changeThreadSwipe(
  current: ThreadSwipePreferences,
  slot: keyof ThreadSwipePreferences,
  id: string,
): ThreadSwipePreferences {
  const action = THREAD_SWIPE_ACTIONS.find((choice) => choice === id);
  if (!action || current[slot] === action) return current;
  if (slot === "secondary") {
    return action === current.full ? current : { ...current, secondary: action };
  }
  return {
    full: action,
    secondary: action === current.secondary ? current.full : current.secondary,
  };
}

export function resolveThreadSwipeButtons(
  defaults: ReturnType<typeof resolveThreadListSwipeActions>,
  preferences: ThreadSwipePreferences = DEFAULT_THREAD_SWIPES,
  thread: Pick<EnvironmentThreadShell, "pinnedAt" | "latestRun" | "runtime" | "source">,
  canOperate: boolean,
  pinningSupported: boolean,
) {
  if (defaults.primary === "unsnooze" || hasDefaultThreadSwipes(preferences)) return defaults;
  function resolve(id: ThreadSwipePreferences["full"]) {
    if (id === "settle") return defaults.primary;
    if (id === "snooze") return defaults.secondary;
    if (!canOperate) return null;
    if (id === "pin") return pinningSupported ? (thread.pinnedAt == null ? "pin" : "unpin") : null;
    if (id === "mark-unread" && !canMarkThreadUnread(thread)) return null;
    return id;
  }
  // A missing primary leaves the second button tap-only.
  return {
    primary: resolve(preferences.full),
    secondary: resolve(preferences.secondary),
  } as const;
}

function submenuOrSingle<A extends ThreadListMenuAction>(
  group: { readonly id: string; readonly title: string; readonly image: string },
  children: readonly ThreadListMenuGroup<A>[],
): ThreadListMenuGroup<A>[] {
  return children.length <= 1 ? [...children] : [{ ...group, subactions: [...children] }];
}

// Keeps row menus short on both platforms; on iOS a taller menu scrolls and
// cancels press-drag-release selection, and on Android it covers the screen.
export function layoutThreadListRowMenuActions<A extends ThreadListMenuAction>(
  input: {
    readonly direct: readonly A[];
    readonly secondary?: readonly A[];
    readonly organize?: readonly A[];
    readonly handOff?: readonly A[];
    readonly trailing?: readonly A[];
    readonly destructive?: readonly A[];
  },
  resolve: M = mSource,
): ThreadListMenuGroup<A>[] {
  const moreSubactions: ThreadListMenuGroup<A>[] = [
    ...(input.secondary ?? []),
    ...submenuOrSingle(
      {
        id: "organize-menu",
        title: resolve(
          msg({ context: "submenu of thread actions that move or arrange a thread" })`Organize`,
        ),
        image: "folder",
      },
      input.organize ?? [],
    ),
    ...submenuOrSingle(
      {
        id: "hand-off-menu",
        title: resolve(
          msg({ context: "submenu for moving a thread to another machine or person" })`Hand off`,
        ),
        image: "arrow.up.right",
      },
      input.handOff ?? [],
    ),
    ...(input.trailing ?? []),
  ];
  return [
    ...input.direct,
    ...submenuOrSingle(
      {
        id: "more",
        title: resolve(msg({ context: "menu that holds more thread actions" })`More`),
        image: "ellipsis.circle",
      },
      moreSubactions,
    ),
    ...(input.destructive ?? []),
  ];
}

export function resolveThreadListSnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListLayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export { hasUnseenCompletion as threadHasUnseenCompletion };

export function resolveThreadListWokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  if (wokeAt === null) return null;
  const wokeAtMs = Date.parse(wokeAt);
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

type LeadQuestionInput = Partial<Pick<EnvironmentThreadShell, "hasOpenLeadQuestion">>;

export function resolveThreadListStatus(
  thread: ThreadListStatusInput & LeadQuestionInput,
): ThreadListStatus {
  const status = resolveBaseThreadListStatus(thread);
  // A worker whose question its lead has not answered waits, once nothing else claims the row.
  return status === "ready" && thread.hasOpenLeadQuestion ? "waiting" : status;
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(
  thread: ThreadListRowStatusInput & LeadQuestionInput,
): ThreadListStatus {
  return resolveThreadListStatus(thread) === "waiting" &&
    resolveBaseThreadListStatus(thread) === "ready"
    ? "waiting"
    : resolveBaseThreadListRowStatus(thread);
}

/** A stopped worker whose question its lead has not answered: the row names who is awaited. */
export function threadWaitsOnLead(thread: ThreadListStatusInput & LeadQuestionInput): boolean {
  return (
    thread.hasOpenLeadQuestion === true &&
    thread.runtime?.status !== "running" &&
    thread.runtime?.status !== "idle" &&
    resolveThreadListStatus(thread) === "waiting"
  );
}

/** The minute snooze menus resolve their times against. */
export function threadListMinute(now: string) {
  return `${now.slice(0, 16)}:00.000Z`;
}

// Shared by getThreadListOrderedSection and the layout so a shell update sorts each section once.
let sortSectionsReusingLast:
  | ReturnType<typeof createMemoizedSectionThreadSorters<EnvironmentThreadShell>>
  | undefined;

export function getThreadListOrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Folder mode lists project pins in their folders, out of the Pinned section. */
  readonly projectPinsInFolders?: boolean;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const visible = filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const threads = visible.filter((thread) => {
    if (input.projectPinsInFolders === true && thread.pinScope === "project") return false;
    const snoozed = effectiveSnoozed(thread, { now: input.now });
    const settled =
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
    return (
      resolveThreadListSection({ snoozed, settled, pinned: thread.pinnedAt != null }) ===
      input.section
    );
  });
  sortSectionsReusingLast ??= createMemoizedSectionThreadSorters<EnvironmentThreadShell>();
  const ordered =
    input.section === "pinned"
      ? sortSectionsReusingLast.pinned(threads)
      : sortSectionsReusingLast.active(threads, visible);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  // Moves plan against the visible order, which keeps group members together.
  return [
    ...adjacentGroupMembers(
      applyPendingThreadOrder(ordered, input.section, pending),
      input.section !== "pinned",
    ),
  ];
}

export type ThreadListVariant = "card" | "slim" | "folder";
export type ProjectFolderDot = "attention" | "failed" | "unread" | "working";

export const PROJECT_FOLDER_PREVIEW_COUNT = 6;

export interface ThreadListProjectFolders {
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    readonly keepEmpty?: boolean;
  }>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly showAllKeys: ReadonlySet<string>;
}

export interface ThreadListProjectFolder {
  readonly key: string;
  readonly collapsed: boolean;
  readonly startIndex: number;
  readonly rowCount: number;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly canShowLess: boolean;
}

export function resolveProjectFolderDot(
  threads: ReadonlyArray<ThreadListRowStatusInput>,
): ProjectFolderDot | null {
  let hasFailed = false;
  let hasUnread = false;
  let hasWorking = false;
  for (const thread of threads) {
    const status = resolveBaseThreadListRowStatus(thread);
    if (
      status === "input" ||
      status === "action" ||
      status === "approval" ||
      status === "request" ||
      status === "limited"
    )
      return "attention";
    if (status === "failed") hasFailed = true;
    else if (status === "ready" && hasUnseenCompletion(thread)) hasUnread = true;
    else if (status === "working" || status === "preparing" || status === "waiting")
      hasWorking = true;
  }
  return hasFailed ? "failed" : hasWorking ? "working" : hasUnread ? "unread" : null;
}

/** Group active threads into boring-mode project folders and slice each folder's preview. */
function buildProjectFolderSections(input: {
  readonly projectFolders: ThreadListProjectFolders;
  readonly activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly startIndex: number;
  readonly selectedThreadKey: string | null;
  /** Workers follow their lead into its folder, whatever their project. */
  readonly workersOf: (lead: EnvironmentThreadShell) => ReadonlyArray<EnvironmentThreadShell>;
}): {
  readonly folders: ThreadListProjectFolder[];
  readonly visibleThreads: EnvironmentThreadShell[];
} {
  const { groups, collapsedKeys, showAllKeys } = input.projectFolders;
  const groupIndexByProject = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const ref of group.memberProjectRefs) {
      groupIndexByProject.set(`${ref.environmentId}:${ref.projectId}`, index);
    }
  });
  const buckets = groups.map((): EnvironmentThreadShell[] => []);
  for (const thread of input.activeThreads) {
    const idx = groupIndexByProject.get(`${thread.environmentId}:${thread.projectId}`);
    if (idx !== undefined) buckets[idx]!.push(thread);
  }
  const folders: ThreadListProjectFolder[] = [];
  const visibleThreads: EnvironmentThreadShell[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const threads = buckets[index]!;
    if (threads.length === 0 && !group.keepEmpty) continue;
    const collapsed = collapsedKeys.has(group.key);
    const showAll = !collapsed && showAllKeys.has(group.key);
    const previewCount = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
    const tail = threads.slice(previewCount);
    const isSelected = (thread: EnvironmentThreadShell) =>
      `${thread.environmentId}:${thread.id}` === input.selectedThreadKey;
    const hidden = tail.filter((thread) => !isSelected(thread));
    const listsAll = showAll || hidden.length === 0;
    const shown = listsAll
      ? threads
      : [...threads.slice(0, previewCount), ...tail.filter(isSelected)];
    const hiddenThreads = listsAll
      ? []
      : hidden.flatMap((thread) => [thread, ...input.workersOf(thread)]);
    folders.push({
      key: group.key,
      collapsed,
      startIndex: input.startIndex + visibleThreads.length,
      rowCount: shown.length,
      hiddenCount: hiddenThreads.length,
      dot: resolveProjectFolderDot(hiddenThreads),
      canShowLess: showAll && hidden.length > 0,
    });
    visibleThreads.push(...shown);
  }
  return { folders, visibleThreads };
}

export interface ThreadListGroupHeading {
  /** `group:<section>:<group id>`; a group with threads in two sections has a heading in each. */
  readonly key: string;
  readonly group: ThreadGroup;
  readonly section: ThreadListSection;
  readonly count: number;
  /** The shelf lists only some of the group's loaded threads, so the count reads "3+". */
  readonly partial: boolean;
  readonly collapsed: boolean;
  /** The group holds the selected thread. */
  readonly active: boolean;
  /** Only while collapsed: the most urgent state among the group's threads. */
  readonly dot: ProjectFolderDot | null;
  readonly pullRequestCount: number;
  /** Every thread under a Snoozed heading wakes at this time. */
  readonly sharedWakeAt: string | null;
  /** The machines of the threads under the heading, sorted. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** `<environment id>:<thread id>` of the threads under the heading, also while collapsed. */
  readonly threadKeys: ReadonlyArray<string>;
}

export type ThreadGroupHeadingAction = "pin" | "settle" | "snooze" | "wake";

export type ThreadGroupHeadingActionPlan =
  | {
      readonly kind: "pin" | "unpin" | "settle" | "unsettle" | "snooze" | "unsnooze";
      readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    }
  /** A thread under the heading cannot snooze yet, so the group keeps its threads together. */
  | {
      readonly kind: "cannot-snooze";
      readonly thread: EnvironmentThreadShell;
      /** Why, for the alert. */
      readonly reason: string;
    };

// The order canSnooze checks in: what waits on the user, then a guest's message, then a turn starting.
function snoozeBlockedReason(thread: EnvironmentThreadShell) {
  const request = thread.source?.pendingRuntimeRequest;
  if (
    thread.hasPendingApprovals ||
    thread.pendingSubagentRequest != null ||
    (request != null && request.kind !== "user_input")
  ) {
    return msg("This thread is waiting on you. Respond to the pending request before snoozing it.");
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return msg("A guest sent this thread a message. Review it before snoozing the thread.");
  }
  return msg("This thread is still starting a turn. Try again once it's running.");
}

/** Which of a group heading's menu items this connection may use on every machine under it. */
export function threadGroupHeadingPermissions(input: {
  readonly heading: Pick<ThreadListGroupHeading, "environmentIds">;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
  /** Settle, snooze and their undo, which a triage-only connection may also do. */
  readonly canTriage: (environmentId: EnvironmentId) => boolean;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const every = (allowed: (environmentId: EnvironmentId) => boolean) =>
    input.heading.environmentIds.every(allowed);
  return {
    canEdit: every(input.canOperate),
    canPin: every((id) => input.canOperate(id) && input.pinningEnvironmentIds.has(id)),
    canSettle: every((id) => input.canTriage(id) && input.settlementEnvironmentIds.has(id)),
    canSnooze: every((id) => input.canTriage(id) && input.snoozeEnvironmentIds.has(id)),
  };
}

/**
 * What a group heading's menu item does to the current threads under it, as the web sidebar's
 * group menu does: Pin and Settle turn into Unpin and Reopen in their own sections.
 */
export function resolveThreadGroupHeadingAction(input: {
  readonly heading: Pick<ThreadListGroupHeading, "section" | "group" | "threadKeys">;
  readonly action: ThreadGroupHeadingAction;
  /** Every loaded thread shell. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: string;
}): ThreadGroupHeadingActionPlan {
  const { heading, action } = input;
  const byKey = new Map<string, EnvironmentThreadShell>(
    input.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
  );
  // In the heading's order, so pinning keeps the group's order. The keys date from the last
  // render, so a thread that has since left the group is dropped.
  const members = heading.threadKeys.flatMap((key) => {
    const thread = byKey.get(key);
    return thread?.group?.id === heading.group.id ? [thread] : [];
  });
  switch (action) {
    case "pin":
      return {
        kind: heading.section === "pinned" ? "unpin" : "pin",
        threads: threadGroupPinTargets(
          { section: heading.section, groupId: heading.group.id },
          members,
          pinnedThreadsByGroup(input.threads),
        ),
      };
    case "settle":
      return { kind: heading.section === "settled" ? "unsettle" : "settle", threads: members };
    case "wake":
      return { kind: "unsnooze", threads: members };
    case "snooze": {
      const blocked = members.find((thread) => !canSnooze(thread, { now: input.now }));
      return blocked
        ? { kind: "cannot-snooze", thread: blocked, reason: snoozeBlockedReason(blocked) }
        : { kind: "snooze", threads: members };
    }
  }
}

export interface ThreadListGroupHeadingPlacement {
  /** Lists before `items[index]`, or last in its section when no row of the section follows. */
  readonly index: number;
  readonly heading: ThreadListGroupHeading;
}

export function threadGroupHeadingsEqual(a: ThreadListGroupHeading, b: ThreadListGroupHeading) {
  return (
    a.key === b.key &&
    sameThreadGroup(a.group, b.group) &&
    a.count === b.count &&
    a.partial === b.partial &&
    a.collapsed === b.collapsed &&
    a.active === b.active &&
    a.dot === b.dot &&
    a.pullRequestCount === b.pullRequestCount &&
    a.sharedWakeAt === b.sharedWakeAt &&
    a.environmentIds.join("\n") === b.environmentIds.join("\n") &&
    a.threadKeys.join("\n") === b.threadKeys.join("\n")
  );
}

/**
 * Headings for the groups in one section's rows, and the rows left once collapsed groups hide
 * theirs. A collapsed group still lists the selected thread. `loaded` is every loaded thread of
 * the shelf when `threads` shows part of it.
 */
function layoutThreadGroupSection(input: {
  readonly groupIcons: ReturnType<typeof threadGroupIcons>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly loaded?: ReadonlyArray<EnvironmentThreadShell>;
  readonly section: ThreadListSection;
  /** The list index of the section's first row. */
  readonly startIndex: number;
  readonly toggledGroupKeys: ReadonlySet<string> | undefined;
  readonly selectedThreadKey: string | null;
}) {
  const { threads, section } = input;
  const groups = threadGroups(threads);
  const headings: ThreadListGroupHeadingPlacement[] = [];
  const ends = new Set<EnvironmentThreadShell>();
  const activeIds = new Set<string>();
  if (groups.size === 0) return { threads, outlines: null, headings, ends, activeIds };
  const loadedGroups =
    input.loaded === undefined || input.loaded === threads ? null : threadGroups(input.loaded);
  const outlines = threadGroupRows(threads, input.groupIcons);
  const shown: EnvironmentThreadShell[] = [];
  const collapsedIds = new Set<string>();
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.id}`;
    const group = thread.group;
    if (!group) {
      shown.push(thread);
      continue;
    }
    const members = groups.get(group.id);
    if (members) {
      groups.delete(group.id);
      const collapsed = threadGroupCollapsed(section, group.id, input.toggledGroupKeys);
      if (collapsed) collapsedIds.add(group.id);
      const wake = members[0]!.snoozedUntil ?? null;
      const selected = members.find(
        (member) => `${member.environmentId}:${member.id}` === input.selectedThreadKey,
      );
      const last = collapsed ? selected : members.at(-1);
      if (last) ends.add(last);
      if (selected) activeIds.add(group.id);
      const icon = input.groupIcons.get(group.id);
      headings.push({
        index: input.startIndex + shown.length,
        heading: {
          key: `group:${section}:${group.id}`,
          group: icon ? { ...group, icon } : group,
          section,
          count: members.length,
          partial: (loadedGroups?.get(group.id)?.length ?? 0) > members.length,
          collapsed,
          active: selected !== undefined,
          dot: collapsed ? resolveProjectFolderDot(members) : null,
          pullRequestCount: threadGroupPullRequestCount(members),
          sharedWakeAt:
            section === "snoozed" && members.every((member) => member.snoozedUntil === wake)
              ? wake
              : null,
          environmentIds: [...new Set(members.map((member) => member.environmentId))].sort(),
          threadKeys: members.map((member) => `${member.environmentId}:${member.id}`),
        },
      });
    }
    if (!collapsedIds.has(group.id) || key === input.selectedThreadKey) shown.push(thread);
  }
  return { threads: shown, outlines, headings, ends, activeIds };
}

export interface ThreadListItem {
  /** The named group the row lists in. A worker takes its lead's. */
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row its group's heading lists. */
  readonly groupEnd?: boolean;
  /** Its group holds the selected thread. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
  /** Listed under its project's folder header, so the row leaves out the project name. */
  readonly inFolder?: boolean;
  /** Search lists threads flat; the row's menu still needs the thread's group role. */
  readonly groupRole?: "lead" | "worker";
  readonly group?:
    | {
        readonly role: "lead";
        readonly workerCount: number;
        readonly collapsed: boolean;
        /** The workers' most urgent state while the group is collapsed. */
        readonly dot: ProjectFolderDot | null;
        /** The lead's own state, which can differ from the section its workers put it in. */
        readonly ownState: ThreadGroupMemberState;
      }
    | {
        readonly role: "worker";
        readonly memberState: ThreadGroupMemberState;
        /** No overflow row follows this worker. */
        readonly isLastInGroup: boolean;
        readonly leadKey: string;
      };
}

interface ThreadListGroupOverflowRow {
  readonly leadKey: string;
  readonly kind: "settled" | "snoozed";
  readonly count: number;
  readonly expanded: boolean;
  readonly inFolder: boolean;
  /** The lead lists in a named group, whose line runs past this row. */
  readonly outlined: boolean;
  readonly color?: ProjectIconColor | undefined;
  /** The last row its named group's heading lists. */
  readonly groupEnd?: boolean;
}

export interface ThreadListGroupOverflow extends ThreadListGroupOverflowRow {
  /** The overflow row goes before the item at this index. */
  readonly index: number;
}

export interface ThreadListFolderGroup {
  readonly key: string;
  readonly title: string;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly pinned: boolean;
  readonly archived: boolean;
}

interface ThreadListSyncedFolder {
  readonly title: string;
  readonly count: number;
  readonly collapsed: boolean;
  readonly dot: ProjectFolderDot | null;
  /** The listed folders this one trades places with; pinned and archived folders keep their section. */
  readonly moveUpKey: string | null;
  readonly moveDownKey: string | null;
}

export interface ThreadListFolderHeader extends ThreadListSyncedFolder {
  readonly index: number;
  readonly key: string;
}

export interface ThreadListLayout {
  readonly items: ThreadListItem[];
  readonly projectFolders?: ReadonlyArray<ThreadListProjectFolder> | null;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Synced project folder headers; each sits before the item at its index. */
  readonly folderHeaders: ReadonlyArray<ThreadListFolderHeader>;
  readonly groupOverflows: ReadonlyArray<ThreadListGroupOverflow>;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
  /** In list order. */
  readonly groupHeadings?: ReadonlyArray<ThreadListGroupHeadingPlacement>;
}

export interface ThreadListGroupListItem {
  readonly type: "list-group";
  readonly key: string;
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
}

export interface ThreadListThreadRow {
  readonly type: "list-thread";
  readonly key: string;
  readonly item: ThreadListItem;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListPendingListItem<
  P extends ThreadListPendingTask = ThreadListPendingTask,
> {
  readonly type: "list-pending";
  readonly key: string;
  readonly pendingTask: P;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListWorkingShelfListItem {
  readonly type: "list-working-shelf";
  readonly key: "list-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListSnoozedShelfListItem {
  readonly type: "list-snoozed-shelf";
  readonly key: "list-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListSettledShelfListItem {
  readonly type: "list-settled-shelf";
  readonly key: "list-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListProjectFolderListItem {
  readonly type: "list-project-folder";
  readonly key: string;
  readonly folderKey: string;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled: boolean;
}

export interface ThreadListProjectFolderMoreListItem {
  readonly type: "list-project-folder-more";
  readonly key: string;
  readonly folderKey: string;
  readonly hiddenCount: number;
}

export type ThreadListRowItem<P extends ThreadListPendingTask = ThreadListPendingTask> =
  | ThreadListThreadRow
  | ThreadListGroupListItem
  | ThreadListPendingListItem<P>
  | ThreadListProjectFolderListItem
  | ThreadListProjectFolderMoreListItem
  | ThreadListWorkingShelfListItem
  | ThreadListSnoozedShelfListItem
  | ThreadListSettledShelfListItem;

export interface ThreadListSyncedFolderListItem extends ThreadListSyncedFolder {
  readonly type: "list-synced-folder";
  readonly key: string;
  readonly folderKey: string;
}

export interface ThreadListGroupOverflowListItem extends ThreadListGroupOverflowRow {
  readonly type: "list-group-overflow";
  readonly key: string;
}

/** The rows of a list that nests workers under their lead or lists synced project folders. */
export type ThreadListTreeRowItem<P extends ThreadListPendingTask = ThreadListPendingTask> =
  | ThreadListRowItem<P>
  | ThreadListSyncedFolderListItem
  | ThreadListGroupOverflowListItem;

function spliceProjectFolderListItems<Item>(
  rowsBetween: (start: number, end: number) => ReadonlyArray<Item>,
  folders: ReadonlyArray<ThreadListProjectFolder>,
  shelfDisabled: boolean,
): Array<Item | ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem> {
  const out: Array<Item | ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem> =
    [];
  for (const folder of folders) {
    out.push({
      type: "list-project-folder",
      key: `list-project-folder:${folder.key}`,
      folderKey: folder.key,
      collapsed: folder.collapsed,
      hiddenCount: folder.hiddenCount,
      dot: folder.dot,
      disabled: shelfDisabled,
    });
    out.push(...rowsBetween(folder.startIndex, folder.startIndex + folder.rowCount));
    if ((!folder.collapsed && folder.hiddenCount > 0) || folder.canShowLess) {
      out.push({
        type: "list-project-folder-more",
        key: `list-project-folder-more:${folder.key}`,
        folderKey: folder.key,
        hiddenCount: folder.collapsed ? 0 : folder.hiddenCount,
      });
    }
  }
  return out;
}

function projectFolderListItemsAreEqual(
  previous: { readonly type: string },
  item: ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem,
): boolean {
  if (item.type === "list-project-folder") {
    const prev = previous as ThreadListProjectFolderListItem;
    return (
      prev.type === "list-project-folder" &&
      prev.folderKey === item.folderKey &&
      prev.collapsed === item.collapsed &&
      prev.hiddenCount === item.hiddenCount &&
      prev.dot === item.dot &&
      prev.disabled === item.disabled
    );
  }
  const prev = previous as ThreadListProjectFolderMoreListItem;
  return (
    prev.type === "list-project-folder-more" &&
    prev.folderKey === item.folderKey &&
    prev.hiddenCount === item.hiddenCount
  );
}

/**
 * Interleaves group headings with the thread rows of one or more adjacent sections, the rows
 * at `start` up to `end` of `rows`. Headings of other sections are left out.
 */
function withThreadGroupHeadings<Row>(
  rows: ReadonlyArray<Row>,
  start: number,
  end: number,
  headings: ReadonlyArray<ThreadListGroupHeadingPlacement>,
  sections: ReadonlyArray<ThreadListSection>,
  toItem: (heading: ThreadListGroupHeading) => ThreadListGroupListItem,
  /** Rows that close a worker group, by the index of the row they go before. */
  overflowsByIndex: ReadonlyMap<number, ReadonlyArray<Row>>,
): Array<Row | ThreadListGroupListItem> {
  const listed = headings.filter((placement) => sections.includes(placement.heading.section));
  if (listed.length === 0 && overflowsByIndex.size === 0) return rows.slice(start, end);
  const out: Array<Row | ThreadListGroupListItem> = [];
  let next = 0;
  for (let index = start; index <= end; index += 1) {
    // At `start` they close a group of the section above.
    if (index > start) out.push(...(overflowsByIndex.get(index) ?? []));
    while (next < listed.length && listed[next]!.index <= index) {
      out.push(toItem(listed[next]!.heading));
      next += 1;
    }
    if (index < end) out.push(rows[index]!);
  }
  return out;
}

function workerGroupsAreEqual(
  previous: ThreadListItem["group"],
  group: ThreadListItem["group"],
): boolean {
  if (previous === undefined || group === undefined) return previous === group;
  if (previous.role === "lead") {
    return (
      group.role === "lead" &&
      previous.workerCount === group.workerCount &&
      previous.collapsed === group.collapsed &&
      previous.dot === group.dot &&
      previous.ownState === group.ownState
    );
  }
  return (
    group.role === "worker" &&
    previous.memberState === group.memberState &&
    previous.isLastInGroup === group.isLastInGroup &&
    previous.leadKey === group.leadKey
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListRowsAreEqual<P extends ThreadListPendingTask>(
  previous: ThreadListTreeRowItem<P>,
  item: ThreadListTreeRowItem<P>,
): boolean {
  switch (item.type) {
    case "list-thread":
      return (
        previous.type === "list-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.groupEnd === item.item.groupEnd &&
        previous.item.groupActive === item.item.groupActive &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.item.inFolder === item.item.inFolder &&
        previous.item.groupRole === item.item.groupRole &&
        workerGroupsAreEqual(previous.item.group, item.item.group) &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "list-synced-folder":
      return (
        previous.type === "list-synced-folder" &&
        previous.key === item.key &&
        previous.title === item.title &&
        previous.count === item.count &&
        previous.collapsed === item.collapsed &&
        previous.dot === item.dot &&
        previous.moveUpKey === item.moveUpKey &&
        previous.moveDownKey === item.moveDownKey
      );
    case "list-group-overflow":
      return (
        previous.type === "list-group-overflow" &&
        previous.key === item.key &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.inFolder === item.inFolder &&
        previous.outlined === item.outlined &&
        previous.color === item.color &&
        previous.groupEnd === item.groupEnd
      );
    case "list-group":
      return (
        previous.type === "list-group" &&
        previous.sharedWakeLabelText === item.sharedWakeLabelText &&
        threadGroupHeadingsEqual(previous.heading, item.heading)
      );
    case "list-pending":
      return (
        previous.type === "list-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "list-project-folder":
    case "list-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "list-working-shelf":
      return (
        previous.type === "list-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-snoozed-shelf":
      return (
        previous.type === "list-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-settled-shelf":
      return (
        previous.type === "list-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

// Shells are replaced on change, so a shell's status checks and parsed label time stay valid.
const threadTimeLabelSources = new WeakMap<
  EnvironmentThreadShell,
  {
    readonly variant: ThreadListVariant;
    readonly snoozed: boolean;
    readonly timestamp: number | null;
  }
>();

/** The epoch ms a row's time label counts from, or null when its status replaces the label. */
function threadTimeLabelTimestamp(
  thread: EnvironmentThreadShell,
  variant: ThreadListVariant,
  snoozed: boolean,
): number | null {
  const cached = threadTimeLabelSources.get(thread);
  if (cached?.variant === variant && cached.snoozed === snoozed) return cached.timestamp;
  const timestamp =
    variant !== "slim" &&
    (resolveThreadListRowStatus(thread) !== "ready" || hasUnseenCompletion(thread))
      ? null
      : Date.parse(
          (variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null) ??
            resolveThreadActivityTimestamp(thread) ??
            thread.createdAt,
        );
  threadTimeLabelSources.set(thread, { variant, snoozed, timestamp });
  return timestamp;
}

/**
 * Resolves row time labels for one list build. Rows share few distinct elapsed times, so each
 * is translated once per resolver; make a new one per build so the clock and language stay current.
 */
function createThreadListTimeLabelResolver(resolve: M) {
  const elapsedLabels = new Map<number, string>();
  return (item: ThreadListItem, showSnoozeWakeLabel: boolean): string => {
    if (showSnoozeWakeLabel || (item.variant !== "slim" && item.wokeAt !== null)) return "";
    const timestamp = threadTimeLabelTimestamp(item.thread, item.variant, item.snoozed);
    if (timestamp === null) return "";
    const elapsedMs = relativeTimeElapsedMs(timestamp);
    if (elapsedMs === null) return "";
    let label = elapsedLabels.get(elapsedMs);
    if (label === undefined) {
      label = formatCompactRelativeElapsed(elapsedMs, resolve);
      elapsedLabels.set(elapsedMs, label);
    }
    return label;
  };
}

interface ThreadListRowItemsInput<P extends ThreadListPendingTask> {
  readonly items: ReadonlyArray<ThreadListItem>;
  readonly pendingTasks: ReadonlyArray<P>;
  readonly projectFolders?: ThreadListLayout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  /** Rows report `reorderSupported` only when the app passes these. */
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly groupHeadings?: ThreadListLayout["groupHeadings"];
  readonly resolve?: M;
}

type ThreadListTreeRows = Pick<ThreadListLayout, "folderHeaders" | "groupOverflows">;

export function buildThreadListRowItems<P extends ThreadListPendingTask>(
  input: ThreadListRowItemsInput<P> &
    Partial<ThreadListTreeRows> &
    (Pick<ThreadListTreeRows, "folderHeaders"> | Pick<ThreadListTreeRows, "groupOverflows">),
): ThreadListTreeRowItem<P>[];
export function buildThreadListRowItems<P extends ThreadListPendingTask>(
  input: ThreadListRowItemsInput<P>,
): ThreadListRowItem<P>[];
export function buildThreadListRowItems<P extends ThreadListPendingTask>(
  input: ThreadListRowItemsInput<P> & Partial<ThreadListTreeRows>,
): ThreadListTreeRowItem<P>[] {
  const resolve = input.resolve ?? mSource;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const timeLabel = createThreadListTimeLabelResolver(resolve);
  const threadItems = input.items.map((item): ThreadListTreeRowItem<P> => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    const move =
      item.variant === "card" && item.group?.role !== "worker"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    const reorderSupported =
      !item.snoozed &&
      item.group?.role !== "worker" &&
      (item.pinned
        ? input.pinReorderEnvironmentIds?.has(item.thread.environmentId) === true
        : input.workingShelfEnabled !== true &&
          input.activeReorderEnvironmentIds?.has(item.thread.environmentId) === true);
    return {
      type: "list-thread",
      key: `list-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: timeLabel(item, snoozeWakeLabelText !== undefined),
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      reorderSupported,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const overflowsByIndex = new Map<number, ThreadListGroupOverflowListItem[]>();
  for (const { index, ...overflow } of input.groupOverflows ?? []) {
    const row: ThreadListGroupOverflowListItem = {
      type: "list-group-overflow",
      key: `group-overflow:${overflow.leadKey}:${overflow.kind}`,
      ...overflow,
    };
    const rows = overflowsByIndex.get(index);
    if (rows) rows.push(row);
    else overflowsByIndex.set(index, [row]);
  }
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListRowItem<P> => ({
    type: "list-pending",
    key: `list-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListGroupHeading): ThreadListGroupListItem => ({
    type: "list-group",
    key: `list-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(
      threadItems,
      start,
      end,
      headings,
      sections,
      toGroupItem,
      overflowsByIndex,
    );
  const folders = input.projectFolders;
  const syncedFolders = input.folderHeaders ?? [];
  // Folders list only the active section, whose rows have no headings.
  const pinnedEnd = syncedFolders[0]?.index ?? folders?.[0]?.startIndex ?? activeEnd;
  const folderRows = (start: number, end: number) => section(start, end, []);
  const result: ThreadListTreeRowItem<P>[] = [
    ...pendingItems,
    ...(syncedFolders.length > 0
      ? [
          ...section(0, pinnedEnd, ["pinned"]),
          ...syncedFolders.flatMap(({ index, key, ...folder }, position) => [
            {
              type: "list-synced-folder" as const,
              key: `list-synced-folder:${key}`,
              folderKey: key,
              ...folder,
            },
            ...folderRows(index, syncedFolders[position + 1]?.index ?? activeEnd),
          ]),
        ]
      : folders != null
        ? [
            ...section(0, pinnedEnd, ["pinned"]),
            ...spliceProjectFolderListItems(folderRows, folders, shelfDisabled),
          ]
        : section(0, activeEnd, ["pinned", "active"])),
  ];
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "list-working-shelf",
      key: "list-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "list-snoozed-shelf",
      key: "list-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "list-settled-shelf",
      key: "list-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return result.map((entry, index) => {
    if (entry.type !== "list-thread" && entry.type !== "list-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "list-thread" || (next?.type === "list-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

// threadList.ts re-exports this module and is the entry apps import, so this module runs first:
// nothing imported from it may be read until a function here is called.
let sortSettledThreadsReusingLast:
  | ReturnType<typeof createMemoizedSettledThreadSorter<EnvironmentThreadShell>>
  | undefined;

const NO_CONTENT_ONLY_KEYS: ReadonlySet<string> = new Set();

function threadsDot(threads: ReadonlyArray<EnvironmentThreadShell>) {
  return projectFolderDot(
    threads.map((thread) => {
      const status = withWorkingSubagents(
        resolveThreadListStatus(thread),
        ownWorkingSubagentCount(thread),
      );
      return { status, unread: status === "ready" && hasUnseenCompletion(thread) };
    }),
  );
}

function leadKeyOf(
  workersByLeadKey: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>> | undefined,
  threadKey: string | null,
): string | null {
  if (threadKey === null) return null;
  for (const [leadKey, workers] of workersByLeadKey ?? []) {
    if (workers.some((worker) => `${worker.environmentId}:${worker.id}` === threadKey)) {
      return leadKey;
    }
  }
  return threadKey;
}

function earliestWakeAt(threads: ReadonlyArray<EnvironmentThreadShell>): string | null {
  let earliest: string | null = null;
  for (const { snoozedUntil } of threads) {
    if (snoozedUntil == null) continue;
    if (earliest === null || Date.parse(snoozedUntil) < Date.parse(earliest)) {
      earliest = snoozedUntil;
    }
  }
  return earliest;
}

/** Lists a lead's row, then the workers its group shows and the rows that open the rest. */
function pushWorkerGroup(input: {
  readonly item: ThreadListItem;
  readonly workers: ReadonlyArray<EnvironmentThreadShell>;
  readonly section: ThreadListSection;
  readonly threadGroups: {
    readonly collapsedKeys: ReadonlySet<string>;
    readonly openOverflowKeys: ReadonlySet<string>;
  };
  readonly selectedThreadKey: string | null;
  readonly memberStateOf: (thread: EnvironmentThreadShell) => ThreadGroupMemberState;
  readonly isListedSettled: ((thread: EnvironmentThreadShell) => boolean) | undefined;
  readonly now: string;
  readonly items: ThreadListItem[];
  readonly groupOverflows: ThreadListGroupOverflow[];
}): void {
  const { item, workers, section, threadGroups, selectedThreadKey, memberStateOf } = input;
  const { items, groupOverflows } = input;
  const { groupEnd, ...leadItem } = item;
  const lead = item.thread;
  const slim = section === "snoozed" || section === "settled";
  const inFolder = item.inFolder === true;
  const workerOutline = item.outline && { ...item.outline, heading: null };
  const leadKey = `${lead.environmentId}:${lead.id}`;
  const isSelected = (thread: EnvironmentThreadShell) =>
    `${thread.environmentId}:${thread.id}` === selectedThreadKey;
  const collapsed = threadGroups.collapsedKeys.has(leadKey) && !workers.some(isSelected);
  const ownState = memberStateOf(lead);
  items.push({
    ...leadItem,
    snoozed: ownState === "snoozed",
    group: {
      role: "lead",
      workerCount: workers.length,
      collapsed,
      dot: collapsed ? threadsDot(workers) : null,
      ownState,
    },
  });
  // The group's last row is whatever this lead lists last: itself, a worker or an overflow row.
  const endGroup = () => {
    if (groupEnd !== true) return;
    const overflow = groupOverflows.at(-1);
    if (overflow?.leadKey === leadKey && overflow.index === items.length) {
      groupOverflows[groupOverflows.length - 1] = { ...overflow, groupEnd };
    } else {
      items[items.length - 1] = { ...items.at(-1)!, groupEnd };
    }
  };
  if (collapsed) {
    endGroup();
    return;
  }
  const { isListedSettled } = input;
  const listedWorkers =
    section === "settled" && isListedSettled !== undefined
      ? workers.filter((worker) => isListedSettled(worker) || isSelected(worker))
      : workers;
  const parts = partitionGroupWorkers(listedWorkers, memberStateOf);
  const overflows = (["settled", "snoozed"] as const).flatMap((kind) => {
    const members = kind === "settled" ? parts.settledOverflow : parts.snoozedOverflow;
    if (members.length === 0) return [];
    const open =
      threadGroups.openOverflowKeys.has(`${leadKey}:${kind}`) || members.some(isSelected);
    return [{ kind, members, open }];
  });
  const pushOverflow = ({ kind, members, open }: (typeof overflows)[number]) => {
    groupOverflows.push({
      index: items.length,
      leadKey,
      kind,
      count: members.length,
      expanded: open,
      inFolder,
      outlined: workerOutline !== undefined,
      ...(workerOutline?.color ? { color: workerOutline.color } : {}),
    });
  };
  const pushWorker = (worker: EnvironmentThreadShell, isLastInGroup: boolean) => {
    const memberState = memberStateOf(worker);
    items.push({
      thread: worker,
      outline: workerOutline,
      variant: slim ? "slim" : item.variant,
      snoozed: memberState === "snoozed",
      pinned: worker.pinnedAt != null,
      wokeAt:
        slim || memberState !== "live" ? null : resolveThreadListWokeAt(worker, { now: input.now }),
      isLast: false,
      ...(inFolder ? { inFolder } : {}),
      ...(item.groupActive ? { groupActive: true } : {}),
      group: { role: "worker", memberState, isLastInGroup, leadKey },
    });
  };
  for (const [index, worker] of parts.inline.entries()) {
    pushWorker(worker, overflows.length === 0 && index === parts.inline.length - 1);
  }
  for (const overflow of overflows) {
    if (!overflow.open) continue;
    for (const worker of overflow.members) pushWorker(worker, false);
    pushOverflow(overflow);
  }
  for (const overflow of overflows) {
    if (!overflow.open) pushOverflow(overflow);
  }
  endGroup();
}

export function buildThreadListItems(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly messageMatches?: ThreadListMessageMatches;
  /** Titles a search also matches, by `environmentId:projectId`; leave scratch projects out. */
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListProjectFolders | null;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
  /** Groups toggled away from how their section starts (see threadGroupCollapseKey). */
  readonly toggledGroupKeys?: ReadonlySet<string>;
  /** Active threads in the synced project folders; null keeps the block flat. Wins over `projectFolders`. */
  readonly syncedProjectFolders?: {
    readonly groups: ReadonlyArray<ThreadListFolderGroup>;
    readonly collapsedKeys: ReadonlySet<string>;
  } | null;
  /** Nests workers under their lead; null keeps every thread its own row. Search stays flat. */
  readonly threadGroups?: {
    readonly collapsedKeys: ReadonlySet<string>;
    readonly openOverflowKeys: ReadonlySet<string>;
  } | null;
}): ThreadListLayout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListOrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const scopedProjectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const syncedProjectFolders =
    scopedProjectKeys === null ? (input.syncedProjectFolders ?? null) : null;
  const projectFolders = syncedProjectFolders === null ? (input.projectFolders ?? null) : null;
  const folderMode = syncedProjectFolders !== null || projectFolders !== null;
  const workingShelfEnabled = input.workingShelfEnabled === true && !folderMode;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const isWorking = input.isWorking ?? isThreadWorking;
  const searching = foldSearchQuery(input.searchQuery).length > 0;
  const threadGroups = searching ? null : (input.threadGroups ?? null);
  const listsTree = threadGroups !== null || syncedProjectFolders !== null;
  const listedThreads = listsTree
    ? filterVisibleThreadListThreads(input.threads, {
        environmentId: input.environmentId,
        scopedProjectKeys,
        delegatedUnderParent: input.delegatedUnderParent,
      })
    : input.threads;
  const split = threadGroups === null ? null : splitThreadGroups(listedThreads);
  const workersOf = (thread: EnvironmentThreadShell) =>
    split?.workersByParentKey.get(`${thread.environmentId}:${thread.id}`) ?? [];
  const memberStateOf = (thread: EnvironmentThreadShell): ThreadGroupMemberState =>
    effectiveSnoozed(thread, { now })
      ? "snoozed"
      : thread.settledOverride === "settled" &&
          queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true
        ? "settled"
        : "live";
  const placementOf = (lead: EnvironmentThreadShell) =>
    resolveThreadGroupPlacement([memberStateOf(lead), ...workersOf(lead).map(memberStateOf)]);
  const roots = split?.roots ?? listedThreads;
  // Pins inside synced folders lead their folder, so only a pin above projects gathers its group.
  const folderPinned =
    syncedProjectFolders === null || searching
      ? []
      : roots.filter(
          (thread) =>
            thread.pinnedAt != null &&
            thread.pinScope === "project" &&
            memberStateOf(thread) === "live",
        );
  sortSettledThreadsReusingLast ??= createMemoizedSettledThreadSorter<EnvironmentThreadShell>();
  sortSectionsReusingLast ??= createMemoizedSectionThreadSorters<EnvironmentThreadShell>();
  const partition = partitionThreadList<EnvironmentThreadShell>({
    threads:
      folderPinned.length === 0 ? roots : roots.filter((thread) => !folderPinned.includes(thread)),
    ...(listsTree ? { orderContext: listedThreads } : {}),
    now,
    environmentId: input.environmentId,
    scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    queuedThreadKeys,
    workingShelfEnabled,
    sortActiveBySend: folderMode,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
    sortSections: sortSectionsReusingLast,
    ...(split === null
      ? {}
      : {
          // A lead lists where its most live member belongs.
          overrideThread: (thread) => {
            if (workersOf(thread).length === 0) return null;
            const state = memberStateOf(thread);
            const ownSection = resolveThreadListSection({
              snoozed: state === "snoozed",
              settled: state === "settled",
              pinned: thread.pinnedAt != null,
              working: workingShelfEnabled && !thread.group && isWorking(thread),
            });
            return { thread, section: resolveThreadGroupSection(ownSection, placementOf(thread)) };
          },
        }),
  });

  if (searching) {
    // Searching lists every match across shelves, in the order the palette and
    // the web sidebar use. Each row keeps its shelf's look.
    const { projectTitleByKey, environmentLabelById } = input;
    const { results, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.messageMatches,
      Date.parse(now),
      {
        ...(projectTitleByKey === undefined
          ? {}
          : {
              projectTitleOf: (thread) =>
                projectTitleByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            }),
        ...(environmentLabelById === undefined
          ? {}
          : {
              environmentLabelOf: (thread) =>
                environmentLabelById.get(thread.environmentId) ?? null,
            }),
      },
    );
    const contentOnlyThreadKeys = new Set(
      contentMatches.map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
    );
    const slim = new Set([...partition.snoozedThreads, ...partition.settledThreads]);
    const snoozedThreads = new Set(partition.snoozedThreads);
    const pinnedThreads = new Set(partition.pinnedThreads);
    const searchGroups = splitThreadGroups(partition.visibleThreads);
    const searchRoots = new Set(searchGroups.roots);
    const groupRoleOf = (thread: EnvironmentThreadShell): Pick<ThreadListItem, "groupRole"> =>
      !searchRoots.has(thread)
        ? { groupRole: "worker" }
        : searchGroups.workersByParentKey.has(`${thread.environmentId}:${thread.id}`)
          ? { groupRole: "lead" }
          : {};
    return {
      items: results.map((thread, index) => ({
        thread,
        ...groupRoleOf(thread),
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListWokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      folderHeaders: [],
      groupOverflows: [],
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  // A pending reorder can split a group, so its members are put back together.
  const orderedPinned = adjacentGroupMembers(
    applyPendingThreadOrder(partition.pinnedThreads, "pinned", pending),
  );
  const orderedActive =
    folderMode || workingShelfEnabled
      ? partition.activeThreads
      : adjacentGroupMembers(
          applyPendingThreadOrder(partition.activeThreads, "active", pending),
          true,
        );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  // A selected worker keeps its lead visible, wherever the lead's shelf is folded.
  const selectedLeadKey = leadKeyOf(split?.workersByParentKey, selectedThreadKey);
  const shelves = deriveThreadListShelves({
    workingThreads: partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedLeadKey,
    parkedRouteThreadKey: selectedLeadKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
    isListedSettled: input.isListedSettled,
    unloadedSettledCount: input.unloadedSettledCount,
  });

  const items: ThreadListItem[] = [];
  const groupHeadings: ThreadListGroupHeadingPlacement[] = [];
  const groupIcons = threadGroupIcons(input.threads);
  const groupOverflows: ThreadListGroupOverflow[] = [];
  const pushRow = (item: ThreadListItem, section: ThreadListSection) => {
    const workers = workersOf(item.thread);
    if (threadGroups === null || workers.length === 0) {
      items.push(item);
      return;
    }
    pushWorkerGroup({
      item,
      workers,
      section,
      threadGroups,
      selectedThreadKey,
      memberStateOf,
      isListedSettled: input.isListedSettled,
      now,
      items,
      groupOverflows,
    });
  };
  const push = (
    section: ThreadListSection,
    listed: ReadonlyArray<EnvironmentThreadShell>,
    shape: Pick<ThreadListItem, "variant" | "snoozed" | "inFolder">,
    loaded: ReadonlyArray<EnvironmentThreadShell> | null = listed,
  ) => {
    // A closed shelf keeps only the open thread. Its group cannot expand until the shelf opens.
    const grouped =
      loaded === null || shape.variant === "folder" || shape.inFolder === true
        ? { threads: listed, outlines: null, headings: [], ends: null, activeIds: null }
        : layoutThreadGroupSection({
            threads: listed,
            groupIcons,
            loaded,
            section,
            startIndex: 0,
            toggledGroupKeys: input.toggledGroupKeys,
            selectedThreadKey: selectedLeadKey,
          });
    // Workers list under their lead, so a heading's place shifts by the rows before it.
    const starts: number[] = [];
    for (const thread of grouped.threads) {
      starts.push(items.length);
      pushRow(
        {
          thread,
          outline: grouped.outlines?.get(thread),
          ...(grouped.ends?.has(thread) ? { groupEnd: true } : {}),
          ...(thread.group && grouped.activeIds?.has(thread.group.id) ? { groupActive: true } : {}),
          ...shape,
          // A pinned group brings its unpinned members into Pinned.
          pinned: shape.variant !== "slim" && thread.pinnedAt != null,
          wokeAt: shape.variant !== "slim" ? resolveThreadListWokeAt(thread, { now }) : null,
          isLast: false,
        },
        section,
      );
    }
    starts.push(items.length);
    for (const { index, heading } of grouped.headings) {
      groupHeadings.push({ index: starts[index]!, heading });
    }
  };
  push("pinned", orderedPinned, { variant: "card", snoozed: false });
  const folderHeaders: ThreadListFolderHeader[] = [];
  let folders: ThreadListProjectFolder[] | null = null;
  if (syncedProjectFolders !== null) {
    const synced = groupThreadsByProject(
      syncedProjectFolders.groups,
      [...sortPinnedThreadsByOrderKey(folderPinned), ...orderedActive],
      (group) => group.pinned && !group.archived,
    );
    const sectionOf = (group: ThreadListFolderGroup) =>
      group.archived ? "archived" : group.pinned ? "pinned" : "open";
    for (const [position, { group, threads }] of synced.entries()) {
      const collapsed = syncedProjectFolders.collapsedKeys.has(group.key);
      const visible = collapsed
        ? threads.filter((thread) => `${thread.environmentId}:${thread.id}` === selectedLeadKey)
        : threads;
      const neighborKey = (neighbor: (typeof synced)[number] | undefined) =>
        neighbor && sectionOf(neighbor.group) === sectionOf(group) ? neighbor.group.key : null;
      folderHeaders.push({
        index: items.length,
        key: group.key,
        title: group.title,
        count: threads.length,
        collapsed,
        dot: collapsed
          ? threadsDot(
              threads.flatMap((thread) =>
                visible.includes(thread) ? [] : [thread, ...workersOf(thread)],
              ),
            )
          : null,
        moveUpKey: neighborKey(synced[position - 1]),
        moveDownKey: neighborKey(synced[position + 1]),
      });
      push("active", visible, { variant: "card", snoozed: false, inFolder: true });
    }
  } else if (projectFolders !== null) {
    const built = buildProjectFolderSections({
      projectFolders,
      activeThreads: orderedActive,
      startIndex: 0,
      selectedThreadKey: selectedLeadKey,
      workersOf,
    });
    folders = built.folders.map((folder) => {
      const startIndex = items.length;
      push(
        "active",
        built.visibleThreads.slice(folder.startIndex, folder.startIndex + folder.rowCount),
        { variant: "folder", snoozed: false },
      );
      return { ...folder, startIndex, rowCount: items.length - startIndex };
    });
  } else {
    push("active", orderedActive, { variant: "card", snoozed: false });
  }
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  push(
    "working",
    shelves.visibleWorkingThreads,
    { variant: "card", snoozed: false },
    input.workingShelfExpanded ? partition.workingThreads : null,
  );
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  push(
    "snoozed",
    shelves.visibleSnoozedThreads,
    { variant: "slim", snoozed: true },
    input.snoozedShelfExpanded ? partition.snoozedThreads : null,
  );
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  push(
    "settled",
    shelves.renderedSettledThreads,
    { variant: "slim", snoozed: false },
    input.settledShelfExpanded !== false ? partition.settledThreads : null,
  );
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    projectFolders: folders,
    hiddenSettledCount: shelves.hiddenSettledCount,
    listedSettledThreads: shelves.listedSettledThreads,
    workingCount: shelves.workingCount,
    workingShelfHeaderIndex,
    snoozedCount: shelves.snoozedCount,
    snoozedShelfHeaderIndex,
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    folderHeaders,
    groupOverflows,
    nextSnoozeWakeAt:
      split === null
        ? partition.nextSnoozeWakeAt
        : earliestWakeAt(listedThreads.filter((thread) => memberStateOf(thread) === "snoozed")),
    contentOnlyThreadKeys: NO_CONTENT_ONLY_KEYS,
    groupHeadings,
  };
}

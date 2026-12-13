import { msg, plural, part as gtPart } from "gt-react-native";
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
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  groupThreadsByProject,
  projectFolderDot,
  type ProjectFolderDot,
} from "@t3tools/client-runtime/state/project-folders";
import {
  adjacentGroupMembers,
  groupRowsEqual,
  partitionGroupWorkers,
  placePinnedGroups,
  resolveThreadGroupPlacement,
  resolveThreadGroupSection,
  splitThreadGroups,
  threadGroupRows,
  type ThreadGroupMemberState,
  type ThreadGroupRow,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  ownWorkingSubagentCount,
  withWorkingSubagents,
} from "@t3tools/client-runtime/state/subagent-activity";
import {
  filterSearchableThreads,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import {
  createInboxReturnTracker,
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  buildProjectFolderSections,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  filterVisibleThreadListThreads,
  layoutThreadListV2RowMenuActions,
  projectFolderListItemsAreEqual,
  resolveProjectFolderDot,
  resolveThreadListSection,
  searchThreadList,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListV2ProjectFolder,
  type ThreadListV2ProjectFolderListItem,
  type ThreadListV2ProjectFolderMoreListItem,
  type ThreadListV2ProjectFolders,
  type ThreadListV2Variant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderStack(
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

export type ThreadListV2Status = ThreadListStatus;
export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

export function resolveThreadListV2SnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, presetOptions(settings), resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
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
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: ThreadListV2Variant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
  /** A settled group member can sit in a live group as a card. */
  readonly settled?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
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

export { layoutThreadListV2RowMenuActions };

export function resolveThreadListV2SnoozeGateExpiryMs(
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
export function threadListV2LayoutTime(input: {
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

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = THREAD_LIST_SETTLED_INITIAL_COUNT;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = THREAD_LIST_SETTLED_PAGE_COUNT;

export { hasUnseenCompletion as threadHasUnseenCompletion };

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export function resolveThreadListV2Status(
  thread: Parameters<typeof resolveThreadListStatus>[0] &
    Pick<EnvironmentThreadShell, "hasOpenLeadQuestion">,
): ThreadListV2Status {
  const status = resolveThreadListStatus(thread);
  // A worker whose question its lead has not answered waits, once nothing else claims the row.
  return status === "ready" && thread.hasOpenLeadQuestion ? "waiting" : status;
}

export function threadListV2ShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

/** A stopped worker whose question its lead has not answered: the row names who is awaited. */
export function threadWaitsOnLead(
  thread: Parameters<typeof resolveThreadListV2Status>[0],
): boolean {
  return (
    thread.hasOpenLeadQuestion === true &&
    thread.runtime?.status !== "running" &&
    thread.runtime?.status !== "idle" &&
    resolveThreadListV2Status(thread) === "waiting"
  );
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListV2Variant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListRowStatus>[0] &
    Pick<EnvironmentThreadShell, "hasOpenLeadQuestion">,
): ThreadListV2Status {
  return resolveThreadListV2Status(thread) === "waiting" &&
    resolveThreadListStatus(thread) === "ready"
    ? "waiting"
    : resolveThreadListRowStatus(thread);
}

export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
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
    const snoozed =
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      effectiveSnoozed(thread, { now: input.now });
    const settled =
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
    return (
      resolveThreadListSection({ snoozed, settled, pinned: thread.pinnedAt != null }) ===
      input.section
    );
  });
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads, undefined, visible);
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

export interface ThreadListV2Item {
  /** The named group the row lists in. A worker takes its lead's, without the heading. */
  readonly outline?: ThreadGroupRow | undefined;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListV2Variant;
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

export interface ThreadListV2GroupOverflow {
  /** The overflow row goes before the item at this index. */
  readonly index: number;
  readonly leadKey: string;
  readonly kind: "settled" | "snoozed";
  readonly count: number;
  readonly expanded: boolean;
  readonly inFolder: boolean;
  /** The lead lists in a named group, whose line runs past this row. */
  readonly outlined: boolean;
}

export interface ThreadListV2FolderGroup {
  readonly key: string;
  readonly title: string;
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly pinned: boolean;
  readonly archived: boolean;
}

export interface ThreadListV2FolderHeader {
  readonly index: number;
  readonly key: string;
  readonly title: string;
  readonly count: number;
  readonly collapsed: boolean;
  readonly dot: ProjectFolderDot | null;
  /** The listed folders this one trades places with; pinned and archived folders keep their section. */
  readonly moveUpKey: string | null;
  readonly moveDownKey: string | null;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  readonly projectFolders?: ReadonlyArray<ThreadListV2ProjectFolder> | null;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Project folder headers; each sits before the item at its index. Empty outside folder mode. */
  readonly folderHeaders: ReadonlyArray<ThreadListV2FolderHeader>;
  readonly groupOverflows: ReadonlyArray<ThreadListV2GroupOverflow>;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2SyncedFolderListItem {
  readonly type: "v2-synced-folder";
  readonly key: string;
  readonly folderKey: string;
  readonly title: string;
  readonly count: number;
  readonly collapsed: boolean;
  readonly dot: ProjectFolderDot | null;
  readonly moveUpKey: string | null;
  readonly moveDownKey: string | null;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2WorkingShelfListItem {
  readonly type: "v2-working-shelf";
  readonly key: "v2-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2GroupOverflowListItem {
  readonly type: "v2-group-overflow";
  readonly key: string;
  readonly leadKey: string;
  readonly kind: "settled" | "snoozed";
  readonly count: number;
  readonly expanded: boolean;
  readonly inFolder: boolean;
  readonly outlined: boolean;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2GroupOverflowListItem
  | ThreadListV2SyncedFolderListItem
  | ThreadListV2PendingListItem
  | ThreadListV2ProjectFolderListItem
  | ThreadListV2ProjectFolderMoreListItem
  | ThreadListV2WorkingShelfListItem
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-synced-folder" ||
    value.type === "v2-group-overflow" ||
    value.type === "v2-pending" ||
    value.type === "v2-project-folder" ||
    value.type === "v2-project-folder-more" ||
    value.type === "v2-working-shelf" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

function threadGroupsAreEqual(
  previous: ThreadListV2Item["group"],
  group: ThreadListV2Item["group"],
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
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.item.inFolder === item.item.inFolder &&
        previous.item.groupRole === item.item.groupRole &&
        threadGroupsAreEqual(previous.item.group, item.item.group) &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-synced-folder":
      return (
        previous.type === "v2-synced-folder" &&
        previous.key === item.key &&
        previous.title === item.title &&
        previous.count === item.count &&
        previous.collapsed === item.collapsed &&
        previous.dot === item.dot &&
        previous.moveUpKey === item.moveUpKey &&
        previous.moveDownKey === item.moveDownKey
      );
    case "v2-group-overflow":
      return (
        previous.type === "v2-group-overflow" &&
        previous.key === item.key &&
        previous.leadKey === item.leadKey &&
        previous.kind === item.kind &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.inFolder === item.inFolder &&
        previous.outlined === item.outlined
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-project-folder":
    case "v2-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "v2-working-shelf":
      return (
        previous.type === "v2-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant !== "slim" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      ownWorkingSubagentCount(thread) > 0 ||
      item.wokeAt !== null ||
      hasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly projectFolders?: ThreadListV2Layout["projectFolders"];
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
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly folderHeaders?: ReadonlyArray<ThreadListV2FolderHeader>;
  readonly groupOverflows?: ReadonlyArray<ThreadListV2GroupOverflow>;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threadItems = input.items.map((item): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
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
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      reorderSupported,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListV2ListItem => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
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
  const result: ThreadListV2ListItem[] = [...pendingItems];
  const folderHeaders = input.folderHeaders ?? [];
  const activeItems = threadItems.slice(0, activeEnd);
  let nextFolder = 0;
  const pushFoldersThrough = (index: number) => {
    for (let header = folderHeaders[nextFolder]; header && header.index <= index;) {
      result.push({
        type: "v2-synced-folder",
        key: `v2-synced-folder:${header.key}`,
        folderKey: header.key,
        title: header.title,
        count: header.count,
        collapsed: header.collapsed,
        dot: header.dot,
        moveUpKey: header.moveUpKey,
        moveDownKey: header.moveDownKey,
      });
      nextFolder += 1;
      header = folderHeaders[nextFolder];
    }
  };
  const groupOverflows = input.groupOverflows ?? [];
  let nextOverflow = 0;
  const pushOverflowsThrough = (index: number) => {
    for (let overflow = groupOverflows[nextOverflow]; overflow && overflow.index <= index;) {
      result.push({
        type: "v2-group-overflow",
        key: `group-overflow:${overflow.leadKey}:${overflow.kind}`,
        leadKey: overflow.leadKey,
        kind: overflow.kind,
        count: overflow.count,
        expanded: overflow.expanded,
        inFolder: overflow.inFolder,
        outlined: overflow.outlined,
      });
      nextOverflow += 1;
      overflow = groupOverflows[nextOverflow];
    }
  };
  const pushThreadItems = (start: number, end: number) => {
    for (let index = start; index < end; index += 1) {
      pushOverflowsThrough(index);
      result.push(threadItems[index]!);
    }
    pushOverflowsThrough(end);
  };
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const projectFolders = input.projectFolders ?? [];
  let nextProjectFolder = 0;
  let projectFolderOpen = false;
  const pushProjectFoldersThrough = (index: number) => {
    for (let folder = projectFolders[nextProjectFolder]; folder;) {
      if (!projectFolderOpen) {
        if (folder.startIndex > index) return;
        result.push({
          type: "v2-project-folder",
          key: `v2-project-folder:${folder.key}`,
          folderKey: folder.key,
          collapsed: folder.collapsed,
          hiddenCount: folder.hiddenCount,
          dot: folder.dot,
          disabled: shelfDisabled,
        });
        projectFolderOpen = true;
      }
      if (folder.startIndex + folder.rowCount > index) return;
      if ((!folder.collapsed && folder.hiddenCount > 0) || folder.canShowLess) {
        result.push({
          type: "v2-project-folder-more",
          key: `v2-project-folder-more:${folder.key}`,
          folderKey: folder.key,
          hiddenCount: folder.collapsed ? 0 : folder.hiddenCount,
        });
      }
      projectFolderOpen = false;
      nextProjectFolder += 1;
      folder = projectFolders[nextProjectFolder];
    }
  };
  for (const [index, threadItem] of activeItems.entries()) {
    pushOverflowsThrough(index);
    pushProjectFoldersThrough(index);
    pushFoldersThrough(index);
    result.push(threadItem);
  }
  pushOverflowsThrough(activeItems.length);
  pushProjectFoldersThrough(activeItems.length);
  pushFoldersThrough(Number.POSITIVE_INFINITY);
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    pushThreadItems(workingShelfHeaderIndex, workingEnd);
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    pushThreadItems(snoozedShelfHeaderIndex, snoozedEnd);
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    pushThreadItems(settledShelfHeaderIndex, threadItems.length);
  }
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

const sortSettledThreadsReusingLast = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListV2ProjectFolders | null;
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
  /** Active threads in the synced project folders; null keeps the block flat. Wins over `projectFolders`. */
  readonly syncedProjectFolders?: {
    readonly groups: ReadonlyArray<ThreadListV2FolderGroup>;
    readonly collapsedKeys: ReadonlySet<string>;
  } | null;
  /** Groups workers under their lead; null keeps every thread its own row. Search stays flat. */
  readonly threadGroups?: {
    readonly collapsedKeys: ReadonlySet<string>;
    readonly openOverflowKeys: ReadonlySet<string>;
  } | null;
}): ThreadListV2Layout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const query = foldSearchQuery(input.searchQuery);
  const nowMs = Date.parse(now);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;

  const syncedProjectFolders = projectKeys === null ? (input.syncedProjectFolders ?? null) : null;
  const projectFolders = syncedProjectFolders === null ? (input.projectFolders ?? null) : null;
  const folderMode = syncedProjectFolders !== null || projectFolders !== null;
  // Folders already separate the work, so folder mode has no Working shelf, as on desktop.
  const workingShelfEnabled = input.workingShelfEnabled === true && !folderMode;
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  let nextSnoozeWakeAt: string | null = null;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const listedThreads = filterVisibleThreadListThreads(input.threads, {
    environmentId: input.environmentId,
    scopedProjectKeys: projectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
  });
  // The same matches as the command palette, typo fallback included, then threads listed for
  // their messages in the server's order. Only listed threads are ranked: a hidden exact match
  // must not turn typos off.
  const search =
    query.length > 0
      ? searchThreadList(
          filterSearchableThreads(listedThreads),
          input.searchQuery,
          input.matchedThreadKeys,
          nowMs,
          {
            ...(input.projectTitleByKey === undefined
              ? {}
              : {
                  projectTitleOf: (thread) =>
                    input.projectTitleByKey?.get(`${thread.environmentId}:${thread.projectId}`) ??
                    null,
                }),
            ...(input.environmentLabelById === undefined
              ? {}
              : {
                  environmentLabelOf: (thread) =>
                    input.environmentLabelById?.get(thread.environmentId) ?? null,
                }),
          },
        )
      : null;
  const searchResults = search === null ? null : [...search.titleMatches, ...search.contentMatches];
  // Threads listed only because their messages match; only their rows show
  // the message and open at it.
  const contentOnlyThreadKeys = new Set(
    (search?.contentMatches ?? []).map((thread) =>
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  const supportsSettlement = (thread: EnvironmentThreadShell) =>
    input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
  const supportsSnooze = (thread: EnvironmentThreadShell) =>
    input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
  const isSnoozedNow = (thread: EnvironmentThreadShell) =>
    supportsSnooze(thread) && effectiveSnoozed(thread, { now });
  const isSettledNow = (thread: EnvironmentThreadShell) =>
    supportsSettlement(thread) &&
    thread.settledOverride === "settled" &&
    queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
  const memberStateOf = (thread: EnvironmentThreadShell): ThreadGroupMemberState =>
    isSnoozedNow(thread) ? "snoozed" : isSettledNow(thread) ? "settled" : "live";
  const noteSnoozeWake = (thread: EnvironmentThreadShell) => {
    if (
      thread.snoozedUntil != null &&
      (nextSnoozeWakeAt === null ||
        parseTimestampMs(thread.snoozedUntil) < parseTimestampMs(nextSnoozeWakeAt))
    ) {
      nextSnoozeWakeAt = thread.snoozedUntil;
    }
  };
  const threadGroups = searchResults === null ? (input.threadGroups ?? null) : null;
  const split = threadGroups === null ? null : splitThreadGroups(listedThreads);
  const workersOf = (thread: EnvironmentThreadShell) =>
    split?.workersByParentKey.get(`${thread.environmentId}:${thread.id}`) ?? [];
  for (const thread of searchResults ?? split?.roots ?? listedThreads) {
    const ownSection = isSnoozedNow(thread)
      ? "snoozed"
      : isSettledNow(thread)
        ? "settled"
        : thread.pinnedAt != null
          ? "pinned"
          : // A visual group stays in place while its members work, so its threads never wait in Working.
            workingShelfEnabled && !thread.group && (input.isWorking ?? isThreadWorking)(thread)
            ? "working"
            : "active";
    const workers = workersOf(thread);
    const section =
      workers.length === 0
        ? ownSection
        : resolveThreadGroupSection(
            ownSection,
            resolveThreadGroupPlacement([memberStateOf(thread), ...workers.map(memberStateOf)]),
          );
    for (const member of [thread, ...workers]) {
      if (isSnoozedNow(member)) noteSnoozeWake(member);
    }
    if (section === "snoozed") snoozed.push(thread);
    else if (section === "settled") settled.push(thread);
    else if (section === "pinned") pinned.push(thread);
    else if (section === "working") working.push(thread);
    else active.push(thread);
  }

  if (searchResults !== null) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const slim = new Set([...snoozed, ...settled]);
    const snoozedThreads = new Set(snoozed);
    const pinnedThreads = new Set(pinned);
    const results = searchResults;
    const searchGroups = splitThreadGroups(listedThreads);
    const searchRoots = new Set(searchGroups.roots);
    const groupRoleOf = (thread: EnvironmentThreadShell) =>
      !searchRoots.has(thread)
        ? ("worker" as const)
        : searchGroups.workersByParentKey.has(`${thread.environmentId}:${thread.id}`)
          ? ("lead" as const)
          : null;
    return {
      items: results.map((thread, index) => ({
        thread,
        ...(groupRoleOf(thread) ? { groupRole: groupRoleOf(thread)! } : {}),
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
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
      nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  // A visual group gathers rows of their own: a worker stays under its lead, whatever its group.
  // Pins inside synced folders lead their folder, so only a pin above projects gathers its group.
  const folderPinned =
    syncedProjectFolders === null ? [] : pinned.filter((thread) => thread.pinScope === "project");
  const shelfPinned =
    folderPinned.length === 0 ? pinned : pinned.filter((thread) => thread.pinScope !== "project");
  placePinnedGroups(shelfPinned, active);
  // A pending reorder can split a group, so its members are put back together.
  const orderedPinned = adjacentGroupMembers(
    applyPendingThreadOrder(sortPinnedThreadsByOrderKey(shelfPinned), "pinned", pending),
  );
  const orderedActive = adjacentGroupMembers(
    folderMode
      ? sortWorkingThreadsBySend(active)
      : workingShelfEnabled
        ? sortInboxThreadsByReturn(active, input.inboxReturnAt, listedThreads)
        : applyPendingThreadOrder(
            sortActiveThreadsByOrderKey(active, undefined, listedThreads),
            "active",
            pending,
          ),
    true,
  );
  const orderedWorking = adjacentGroupMembers(sortWorkingThreadsBySend(working), true);
  const orderedSnoozed = adjacentGroupMembers(
    [...snoozed].sort(
      (left, right) =>
        parseTimestampMs(left.snoozedUntil ?? "") - parseTimestampMs(right.snoozedUntil ?? ""),
    ),
    true,
  );
  const orderedSettled = sortSettledThreadsReusingLast(settled);
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const leadKeyByWorkerKey = new Map<string, string>();
  for (const [leadKey, workers] of split?.workersByParentKey ?? []) {
    for (const worker of workers)
      leadKeyByWorkerKey.set(`${worker.environmentId}:${worker.id}`, leadKey);
  }
  // A selected worker keeps its lead visible, wherever the lead's shelf is folded.
  const selectedLeadKey =
    selectedThreadKey === null
      ? null
      : (leadKeyByWorkerKey.get(selectedThreadKey) ?? selectedThreadKey);
  const shelves = deriveThreadListShelves({
    workingThreads: orderedWorking,
    snoozedThreads: orderedSnoozed,
    settledThreads: orderedSettled,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedLeadKey,
    parkedRouteThreadKey: selectedLeadKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
    isListedSettled: input.isListedSettled,
    unloadedSettledCount: input.unloadedSettledCount,
  });

  const items: ThreadListV2Item[] = [];
  const groupOverflows: ThreadListV2GroupOverflow[] = [];
  const dotRowOf = (thread: EnvironmentThreadShell) => {
    const status = withWorkingSubagents(
      resolveThreadListV2Status(thread),
      ownWorkingSubagentCount(thread),
    );
    return { status, unread: status === "ready" && hasUnseenCompletion(thread) };
  };
  const pushRow = (
    item: ThreadListV2Item,
    section: "pinned" | "working" | "active" | "snoozed" | "settled",
  ) => {
    const lead = item.thread;
    const workers = workersOf(lead);
    if (workers.length === 0) {
      items.push(item);
      return;
    }
    const slim = section === "snoozed" || section === "settled";
    const inFolder = item.inFolder === true;
    const workerOutline = item.outline && { ...item.outline, heading: null };
    const leadKey = `${lead.environmentId}:${lead.id}`;
    const selectedWorker = selectedLeadKey === leadKey && selectedThreadKey !== leadKey;
    const collapsed = threadGroups!.collapsedKeys.has(leadKey) && !selectedWorker;
    items.push({
      ...item,
      snoozed: memberStateOf(lead) === "snoozed",
      group: {
        role: "lead",
        workerCount: workers.length,
        collapsed,
        dot: collapsed ? projectFolderDot(workers.map(dotRowOf)) : null,
        ownState: memberStateOf(lead),
      },
    });
    if (collapsed) return;
    const listedWorkers =
      section === "settled" && input.isListedSettled !== undefined
        ? workers.filter(
            (worker) =>
              input.isListedSettled!(worker) ||
              `${worker.environmentId}:${worker.id}` === selectedThreadKey,
          )
        : workers;
    const parts = partitionGroupWorkers(listedWorkers, memberStateOf);
    const overflows = (["settled", "snoozed"] as const).flatMap((kind) => {
      const members = kind === "settled" ? parts.settledOverflow : parts.snoozedOverflow;
      if (members.length === 0) return [];
      const open =
        threadGroups!.openOverflowKeys.has(`${leadKey}:${kind}`) ||
        members.some((member) => `${member.environmentId}:${member.id}` === selectedThreadKey);
      return [{ kind, members, open }];
    });
    const rows = [
      ...parts.inline.map((worker) => ({ worker, overflow: null })),
      ...overflows.flatMap(({ kind, members, open }) =>
        open ? members.map((worker) => ({ worker, overflow: kind })) : [],
      ),
    ];
    const lastIndex = overflows.length === 0 ? rows.length - 1 : -1;
    const pushOverflow = (kind: "settled" | "snoozed") => {
      const entry = overflows.find((overflow) => overflow.kind === kind);
      if (!entry) return;
      groupOverflows.push({
        index: items.length,
        leadKey,
        kind,
        count: entry.members.length,
        expanded: entry.open,
        inFolder,
        outlined: workerOutline !== undefined,
      });
    };
    let openedKind: "settled" | "snoozed" | null = null;
    const closeKind = () => {
      if (openedKind !== null) pushOverflow(openedKind);
      openedKind = null;
    };
    for (const [index, { worker, overflow }] of rows.entries()) {
      if (overflow !== openedKind) closeKind();
      openedKind = overflow;
      const memberState = memberStateOf(worker);
      items.push({
        thread: worker,
        outline: workerOutline,
        variant: slim ? "slim" : item.variant,
        snoozed: memberState === "snoozed",
        pinned: worker.pinnedAt != null,
        wokeAt: slim || memberState !== "live" ? null : resolveThreadListV2WokeAt(worker, { now }),
        isLast: false,
        ...(inFolder ? { inFolder } : {}),
        group: { role: "worker", memberState, isLastInGroup: index === lastIndex, leadKey },
      });
    }
    closeKind();
    for (const { kind, open } of overflows) {
      if (!open) pushOverflow(kind);
    }
  };
  const pinnedOutlines = threadGroupRows(orderedPinned);
  for (const thread of orderedPinned) {
    pushRow(
      {
        thread,
        outline: pinnedOutlines.get(thread),
        variant: "card",
        snoozed: false,
        pinned: thread.pinnedAt != null,
        wokeAt: resolveThreadListV2WokeAt(thread, { now }),
        isLast: false,
      },
      "pinned",
    );
  }
  const folderHeaders: ThreadListV2FolderHeader[] = [];
  // Folder rows have no outline: a group can span projects, so its members can sit apart.
  const activeOutlines = folderMode ? null : threadGroupRows(orderedActive);
  const pushActive = (thread: EnvironmentThreadShell, inFolder: boolean) => {
    pushRow(
      {
        thread,
        outline: activeOutlines?.get(thread),
        variant: "card",
        snoozed: false,
        pinned: thread.pinnedAt != null,
        wokeAt: resolveThreadListV2WokeAt(thread, { now }),
        isLast: false,
        ...(inFolder ? { inFolder } : {}),
      },
      "active",
    );
  };
  const builtProjectFolders: ThreadListV2ProjectFolder[] = [];
  if (syncedProjectFolders) {
    const folders = groupThreadsByProject(
      syncedProjectFolders.groups,
      [...sortPinnedThreadsByOrderKey(folderPinned), ...orderedActive],
      (group) => group.pinned && !group.archived,
    );
    for (const folder of folders) {
      const collapsed = syncedProjectFolders.collapsedKeys.has(folder.group.key);
      const visible = collapsed
        ? folder.threads.filter(
            (thread) => `${thread.environmentId}:${thread.id}` === selectedLeadKey,
          )
        : folder.threads;
      const dot = collapsed
        ? projectFolderDot(
            folder.threads
              .flatMap((thread) => (visible.includes(thread) ? [] : [thread, ...workersOf(thread)]))
              .map(dotRowOf),
          )
        : null;
      folderHeaders.push({
        index: items.length,
        key: folder.group.key,
        title: folder.group.title,
        count: folder.threads.length,
        collapsed,
        dot,
        moveUpKey: null,
        moveDownKey: null,
      });
      for (const thread of visible) pushActive(thread, true);
    }
    const sectionOf = (group: ThreadListV2FolderGroup) =>
      group.archived ? "archived" : group.pinned ? "pinned" : "open";
    folders.forEach((folder, index) => {
      const previous = folders[index - 1];
      const next = folders[index + 1];
      const section = sectionOf(folder.group);
      folderHeaders[index] = {
        ...folderHeaders[index]!,
        moveUpKey: previous && sectionOf(previous.group) === section ? previous.group.key : null,
        moveDownKey: next && sectionOf(next.group) === section ? next.group.key : null,
      };
    });
  } else if (projectFolders) {
    // A group is one unit: workers follow their lead into its folder, whatever their project.
    const sections = buildProjectFolderSections({
      projectFolders,
      activeThreads: orderedActive,
      startIndex: 0,
      selectedThreadKey: selectedLeadKey,
    });
    const groupByKey = new Map(projectFolders.groups.map((group) => [group.key, group]));
    for (const folder of sections.folders) {
      const shown = sections.visibleThreads.slice(
        folder.startIndex,
        folder.startIndex + folder.rowCount,
      );
      const projectKeysOfFolder = new Set(
        groupByKey
          .get(folder.key)
          ?.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
      );
      const hiddenRows = orderedActive.flatMap((thread) =>
        !shown.includes(thread) &&
        projectKeysOfFolder.has(`${thread.environmentId}:${thread.projectId}`)
          ? [thread, ...workersOf(thread)]
          : [],
      );
      const startIndex = items.length;
      for (const thread of shown) {
        pushRow(
          {
            thread,
            variant: "folder",
            snoozed: false,
            pinned: thread.pinnedAt != null,
            wokeAt: resolveThreadListV2WokeAt(thread, { now }),
            isLast: false,
          },
          "active",
        );
      }
      builtProjectFolders.push({
        ...folder,
        startIndex,
        rowCount: items.length - startIndex,
        hiddenCount: folder.hiddenCount === 0 ? 0 : hiddenRows.length,
        dot: folder.hiddenCount === 0 ? null : resolveProjectFolderDot(hiddenRows),
      });
    }
  } else {
    for (const thread of orderedActive) pushActive(thread, false);
  }
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  const workingOutlines = threadGroupRows(shelves.visibleWorkingThreads);
  for (const thread of shelves.visibleWorkingThreads) {
    pushRow(
      {
        thread,
        outline: workingOutlines.get(thread),
        variant: "card",
        snoozed: false,
        pinned: thread.pinnedAt != null,
        wokeAt: resolveThreadListV2WokeAt(thread, { now }),
        isLast: false,
      },
      "working",
    );
  }
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  const snoozedOutlines = threadGroupRows(shelves.visibleSnoozedThreads);
  for (const thread of shelves.visibleSnoozedThreads) {
    pushRow(
      {
        thread,
        outline: snoozedOutlines.get(thread),
        variant: "slim",
        snoozed: true,
        pinned: false,
        wokeAt: null,
        isLast: false,
      },
      "snoozed",
    );
  }
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  const settledOutlines = threadGroupRows(shelves.renderedSettledThreads, orderedSettled);
  for (const thread of shelves.renderedSettledThreads) {
    pushRow(
      {
        thread,
        outline: settledOutlines.get(thread),
        variant: "slim",
        snoozed: false,
        pinned: false,
        wokeAt: null,
        isLast: false,
      },
      "settled",
    );
  }
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    projectFolders: projectFolders === null ? null : builtProjectFolders,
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
    nextSnoozeWakeAt,
    contentOnlyThreadKeys,
  };
}

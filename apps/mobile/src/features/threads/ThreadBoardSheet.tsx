import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  boardCardsRefreshKey,
  layoutBoard,
  type BOARD_STAGE_ORDER,
} from "@t3tools/client-runtime/state/thread-board";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { steadyNavigationThreadShellsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { BoardTopicRow, ThreadBoardCard } from "./ThreadBoardCard";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-list";
import { useReturnToThread } from "./thread-inspector-navigation";

type BoardTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBoardSheet({ route }: StaticScreenProps<BoardTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const returnToThread = useReturnToThread();
  const openPullRequest = useOpenPullRequest();
  const shells = useAtomValue(steadyNavigationThreadShellsAtom);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const query = useEnvironmentQuery(
    orchestrationEnvironment.threadBoard({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }),
  );
  const visitBoard = useAtomCommand(threadEnvironment.visitBoard, { reportFailure: false });
  // The first settled load's board; marking it viewed moves the server's watermark, not this one.
  const [opened, setOpened] = useState<{
    readonly viewedAt: string | null;
    readonly leadThreadId: ThreadId | null;
  } | null>(null);
  const board = query.successResult?.value ?? null;
  if (board !== null && opened === null) {
    setOpened({ viewedAt: board.viewedAt, leadThreadId: board.leadThreadId });
  }

  const markViewed = useEffectEvent((leadThreadId: ThreadId) => {
    void visitBoard({
      environmentId: target.environmentId,
      input: { threadId: leadThreadId, viewedAt: new Date().toISOString() },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the visit with the server once, when the board first shows
  useEffect(() => {
    if (opened?.leadThreadId != null) markViewed(opened.leadThreadId);
  }, [opened]);

  const shellOf = (threadId: ThreadId) =>
    shells.find((shell) => shell.environmentId === target.environmentId && shell.id === threadId);
  const leadThreadId =
    board?.leadThreadId ?? shellOf(target.threadId)?.groupParentThreadId ?? target.threadId;
  const boardUpdatedAt = shellOf(leadThreadId)?.boardUpdatedAt ?? null;
  const members = shells.filter(
    (shell) =>
      shell.environmentId === target.environmentId && shell.groupParentThreadId === leadThreadId,
  );
  const refreshKey = JSON.stringify([boardUpdatedAt, boardCardsRefreshKey(members)]);
  const refreshBoard = query.refresh;
  // Taken at mount, before the read, so a post that lands during the read still refreshes.
  const lastRefreshedFor = useRef(refreshKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server read when an agent posts or a worker's state moves, which only the shells report
  useEffect(() => {
    if (lastRefreshedFor.current === refreshKey) return;
    lastRefreshedFor.current = refreshKey;
    refreshBoard();
  }, [refreshKey, refreshBoard]);

  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") return;
    const path = resolveFileLinkPath(selectedThreadCwd, link.path);
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(target.environmentId),
      threadId: String(target.threadId),
      path: fileRoutePathSegments(
        resolveWorkspaceRelativeFilePath(selectedThreadCwd, path) ?? path,
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };

  const viewedAt = opened?.viewedAt ?? null;
  const topics = board?.topics ?? [];
  const layout = board === null ? null : layoutBoard(board);
  const [doneOpen, setDoneOpen] = useState(false);

  const editorOf = (threadId: ThreadId) => {
    const editor = shellOf(threadId);
    return editor === undefined
      ? null
      : { title: editor.title, status: resolveThreadListStatus(editor) };
  };
  const topicRow = (topic: (typeof topics)[number]) => (
    <BoardTopicRow
      key={topic.id}
      topic={topic}
      viewedAt={viewedAt}
      editor={editorOf(topic.lastEditorThreadId)}
      onLinkPress={openLink}
    />
  );
  const stageTitle = (stage: (typeof BOARD_STAGE_ORDER)[number]) =>
    stage === "needs_you"
      ? gt({ context: "board stage" })`Waiting for you`
      : stage === "in_progress"
        ? gt({ context: "board stage" })`In progress`
        : gt({ context: "board stage" })`Done`;
  const stageCount = (count: number) => (
    <Text className="text-sm text-foreground-muted">{count}</Text>
  );
  const sectionHeaderClass = "min-h-11 flex-row items-center gap-2 pt-3";

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt({ context: "thread group board" })`Board`}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-5"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {query.error !== null ? (
            <Text selectable className="pt-6 text-center text-sm text-danger-foreground">
              {query.error}
            </Text>
          ) : board === null ? null : topics.length === 0 &&
            (layout === null || layout.stages.every((stage) => stage.cards.length === 0)) ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>No topics yet. Agents in this group post their current state here.</T>
            </Text>
          ) : layout === null ? (
            topics.map(topicRow)
          ) : (
            <>
              {layout.stages.map(({ stage, cards }) => {
                if (cards.length === 0) return null;
                const collapsed = stage === "done" && !doneOpen;
                const title = stageTitle(stage);
                return (
                  <View key={stage}>
                    {stage === "done" ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded: doneOpen }}
                        accessibilityLabel={title}
                        className={sectionHeaderClass}
                        onPress={() => setDoneOpen((open) => !open)}
                      >
                        <Text className="text-sm font-semibold text-foreground">{title}</Text>
                        {stageCount(cards.length)}
                        <SymbolView
                          name={doneOpen ? "chevron.down" : "chevron.right"}
                          size={12}
                          tintColorClassName="accent-foreground-muted"
                        />
                      </Pressable>
                    ) : (
                      <View accessibilityRole="header" className={sectionHeaderClass}>
                        <Text className="text-sm font-semibold text-foreground">{title}</Text>
                        {stageCount(cards.length)}
                      </View>
                    )}
                    {collapsed
                      ? null
                      : cards.map(({ card, topics: cardTopics }) => (
                          <ThreadBoardCard
                            key={card.threadId}
                            card={card}
                            topics={cardTopics}
                            viewedAt={viewedAt}
                            editorOf={editorOf}
                            onOpenThread={(threadId) =>
                              returnToThread({
                                environmentId: String(target.environmentId),
                                threadId: String(threadId),
                              })
                            }
                            onOpenPullRequest={(url) => void openPullRequest(url)}
                            onLinkPress={openLink}
                          />
                        ))}
                  </View>
                );
              })}
              {layout.notes.length === 0 ? null : (
                <View>
                  <View accessibilityRole="header" className={sectionHeaderClass}>
                    <Text className="text-sm font-semibold text-foreground">
                      <T>Group notes</T>
                    </Text>
                    {stageCount(layout.notes.length)}
                  </View>
                  {layout.notes.map(topicRow)}
                </View>
              )}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

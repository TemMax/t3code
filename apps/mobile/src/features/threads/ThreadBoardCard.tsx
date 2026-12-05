import type {
  OrchestrationV2BoardCard,
  OrchestrationV2BoardTopic,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { RelativeTime } from "../../components/RelativeTime";
import { cn } from "../../lib/cn";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { statusDotClass } from "./ThreadGroupStrip";
import {
  boardCardWaitsOnLead,
  presentBoardCardPending,
  presentBoardCardPullRequest,
  presentBoardCardQuestion,
  presentBoardCardState,
  presentBoardTopic,
} from "./threadBoardPresentation";
import type { ThreadListV2Status } from "./threadListV2";

const BRIEF_CLAMP_THRESHOLD = 140;

export type BoardTopicRowTopic = Pick<
  OrchestrationV2BoardTopic,
  "id" | "title" | "text" | "editCount" | "updatedAt"
> & { readonly authorInGroup: boolean };

export function BoardTopicRow(props: {
  readonly topic: BoardTopicRowTopic;
  readonly viewedAt: string | null;
  readonly editor: { readonly title: string; readonly status: ThreadListV2Status } | null;
  readonly onLinkPress: (href: string) => void;
  readonly className?: string;
}) {
  const { topic, editor } = props;
  const messages = useMessages();
  const styles = useMarkdownPreviewStyles();
  const presentation = presentBoardTopic(topic, props.viewedAt, messages);
  return (
    <View className={cn("gap-2 border-b border-border py-4", props.className)}>
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 shrink text-base font-semibold text-foreground">
          {topic.title}
        </Text>
        {presentation.updated ? (
          <View className="rounded-full bg-subtle px-2 py-0.5">
            <Text className="text-xs text-foreground">
              <T context="badge on a board topic changed since last visit">Updated</T>
            </Text>
          </View>
        ) : null}
      </View>
      <SelectableMarkdownText
        markdown={topic.text}
        textStyle={styles.nativeTextStyle}
        // Android's renderer aligns relative to each paragraph's direction.
        textAlign={Platform.OS === "android" ? undefined : "left"}
        onLinkPress={props.onLinkPress}
      />
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
        <Text className="text-xs text-foreground-muted">
          <RelativeTime timestamp={topic.updatedAt} />
        </Text>
        {editor === null ? null : (
          <View className="min-w-0 shrink flex-row items-center gap-1.5">
            <View
              className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass(editor.status))}
            />
            <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
              {editor.title}
            </Text>
          </View>
        )}
        {presentation.editedLabel === null ? null : (
          <Text className="text-xs text-foreground-muted">{presentation.editedLabel}</Text>
        )}
        {presentation.authorLeft ? (
          <Text className="text-xs text-foreground-muted">
            <T>Author left the group</T>
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function ThreadBoardCard(props: {
  readonly card: OrchestrationV2BoardCard;
  readonly topics: ReadonlyArray<BoardTopicRowTopic & { readonly lastEditorThreadId: ThreadId }>;
  readonly viewedAt: string | null;
  readonly editorOf: (
    threadId: ThreadId,
  ) => { readonly title: string; readonly status: ThreadListV2Status } | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenPullRequest: (url: string) => void;
  readonly onLinkPress: (href: string) => void;
}) {
  const { card } = props;
  const gt = useGT();
  const messages = useMessages();
  const [briefExpanded, setBriefExpanded] = useState(false);
  const waitsOnLead = boardCardWaitsOnLead(card);
  const pending = presentBoardCardPending(
    card.pendingRequestKind,
    messages,
    card.question != null && !waitsOnLead,
  );
  const question = presentBoardCardQuestion(card);
  const brief = card.brief?.trim() ?? "";
  const clampable = brief.length > BRIEF_CLAMP_THRESHOLD || brief.split("\n").length > 2;
  return (
    <View className="mb-3 rounded-2xl border border-border px-4">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Open {title}", { title: card.title })}
        className="min-h-11 justify-center pt-1"
        onPress={() => props.onOpenThread(card.threadId)}
      >
        <Text className="text-base font-semibold text-foreground" numberOfLines={2}>
          {card.title}
        </Text>
      </Pressable>
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0">
        <Text className="text-sm text-foreground">
          {presentBoardCardState(card.state, messages, waitsOnLead)}
        </Text>
        {card.activity === null ? null : (
          <Text className="text-sm text-foreground-muted">{card.activity.label}</Text>
        )}
        {pending === null ? null : <Text className="text-sm text-foreground-muted">{pending}</Text>}
        {card.pullRequests.map((pullRequest) => {
          const status = presentBoardCardPullRequest(pullRequest, messages);
          return (
            <Pressable
              key={pullRequest.url}
              accessibilityRole="button"
              accessibilityLabel={
                status === null
                  ? gt("Open pull request {number}", { number: pullRequest.number })
                  : gt("Open pull request {number}, {status}", {
                      number: pullRequest.number,
                      status,
                    })
              }
              className="min-h-11 justify-center"
              onPress={() => props.onOpenPullRequest(pullRequest.url)}
            >
              <View className="rounded-full bg-subtle px-2.5 py-1">
                <Text className="text-xs text-foreground">
                  {status === null ? `#${pullRequest.number}` : `#${pullRequest.number} ${status}`}
                </Text>
              </View>
            </Pressable>
          );
        })}
        {card.archived ? (
          <Text className="text-sm text-foreground-muted">
            {gt("Archived", { $context: "board card, the worker thread is archived" })}
          </Text>
        ) : null}
      </View>
      {question === null ? null : (
        <Text className="pt-1 text-sm text-foreground-muted" numberOfLines={3}>
          {question}
        </Text>
      )}
      {brief === "" ? null : (
        <Text
          className="pt-1 text-sm text-foreground-muted"
          numberOfLines={clampable && !briefExpanded ? 2 : undefined}
        >
          {brief}
        </Text>
      )}
      {clampable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: briefExpanded }}
          className="min-h-11 justify-center self-start"
          onPress={() => setBriefExpanded((expanded) => !expanded)}
        >
          <Text className="text-sm text-foreground-muted">
            {briefExpanded ? gt("Show less") : gt("Show more")}
          </Text>
        </Pressable>
      ) : null}
      {props.topics.map((topic, index) => (
        <BoardTopicRow
          key={topic.id}
          topic={topic}
          viewedAt={props.viewedAt}
          editor={props.editorOf(topic.lastEditorThreadId)}
          onLinkPress={props.onLinkPress}
          className={index === props.topics.length - 1 ? "border-b-0" : undefined}
        />
      ))}
    </View>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { presentThreadAgentNotes } from "./threadAgentNotesPresentation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/**
 * Notes other agents left for this thread, folded to one row above the composer until the
 * thread's next run delivers them. Only an open row reads them from the server.
 */
export function ThreadAgentNotesBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly count: number;
  readonly updatedAt: string | null;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const label = gt(
    "{count, plural, one {Agents · {count} message} other {Agents · {count} messages}}",
    { count: props.count },
  );
  return (
    <View className="px-4 pb-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        // With the row's own height this is a 44pt target that stops short of the sender link below.
        hitSlop={{ top: 14, bottom: 2 }}
        className="min-h-8 flex-row items-center gap-2"
        onPress={() => {
          void Haptics.selectionAsync();
          setExpanded((value) => !value);
        }}
      >
        <SymbolView
          name="bubble.left.and.bubble.right"
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {label}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={10}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {expanded ? (
        <ExpandedAgentNotes threadRef={props.threadRef} updatedAt={props.updatedAt} />
      ) : null}
    </View>
  );
}

/** The same sender or text can repeat, so a key also counts its earlier twins. */
function withOccurrence<T>(
  items: ReadonlyArray<T>,
  keyOf: (item: T) => string,
): ReadonlyArray<readonly [string, T]> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const key = keyOf(item);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return [`${key}#${occurrence}`, item] as const;
  });
}

function ExpandedAgentNotes(props: {
  readonly threadRef: ScopedThreadRef;
  readonly updatedAt: string | null;
}) {
  const { threadRef, updatedAt } = props;
  const shells = useAtomValue(steadyNavigationThreadShellsAtom);
  const query = useEnvironmentQuery(
    orchestrationEnvironment.threadNotes({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const refreshNotes = query.refresh;
  // Taken at mount, before the read, so a note that lands during the read still refreshes.
  const lastRefreshedFor = useRef(updatedAt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server read when an agent leaves a note, which only the shell reports
  useEffect(() => {
    if (lastRefreshedFor.current === updatedAt) return;
    lastRefreshedFor.current = updatedAt;
    refreshNotes();
  }, [updatedAt, refreshNotes]);

  const notes = query.successResult?.value.notes ?? null;
  if (notes === null) return null;
  const presentation = presentThreadAgentNotes({
    notes,
    titleOf: (id) =>
      shells.find((shell) => shell.environmentId === threadRef.environmentId && shell.id === id)
        ?.title,
  });
  return (
    <View className="gap-2 pb-1 pt-1">
      {withOccurrence(presentation.groups, (group) => group.key).map(([groupKey, group]) => {
        // A linked sender lives in another environment; its group key is `environment:thread`.
        const linkedEnvironmentId = notes.find(
          (note) =>
            note.linkedSender !== undefined &&
            `${note.linkedSender.environmentId}:${note.linkedSender.threadId}` === group.key,
        )?.linkedSender?.environmentId;
        return (
          <View key={groupKey} className="gap-0.5">
            <SenderTitle
              title={group.title}
              target={
                group.senderThreadId === undefined
                  ? null
                  : scopeThreadRef(
                      linkedEnvironmentId ?? threadRef.environmentId,
                      group.senderThreadId,
                    )
              }
              linked={linkedEnvironmentId !== undefined}
            />
            {withOccurrence(group.texts, (text) => text).map(([textKey, text]) => (
              <Text key={textKey} selectable className="text-sm text-foreground">
                {text}
              </Text>
            ))}
          </View>
        );
      })}
    </View>
  );
}

function SenderTitle(props: {
  readonly title: string | null;
  readonly target: ScopedThreadRef | null;
  readonly linked: boolean;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const linkedEnvironment = useEnvironmentPresentation(
    props.linked && props.target ? props.target.environmentId : null,
  );
  const title = props.title?.trim() || gt("Agent");
  const target = props.target;
  const text = (
    <Text numberOfLines={1} className="font-t3-medium text-xs text-foreground-secondary">
      {title}
    </Text>
  );
  // A linked environment's thread opens only when this client is connected to it.
  if (target === null || (props.linked && linkedEnvironment.presentation === null)) return text;
  return (
    <Pressable
      accessibilityRole="link"
      hitSlop={{ top: 2, bottom: 25 }}
      onPress={() =>
        openLinkedThread({
          environmentId: String(target.environmentId),
          threadId: String(target.threadId),
        })
      }
    >
      {text}
    </Pressable>
  );
}

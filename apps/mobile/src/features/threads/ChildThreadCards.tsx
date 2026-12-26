import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { childThreadCardsAtom } from "../../state/threads";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";

/** The secrets and links a thread's hidden children wait for, answered above the composer. */
export function ChildThreadCards({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const cards = useAtomValue(childThreadCardsAtom(threadRef));
  const iconColor = useUniwindTheme()["--color-icon-subtle"];
  if (cards.length === 0) return null;
  return (
    <View className="mx-3.5 my-2 gap-2">
      {cards.map(({ thread, title, item }) => {
        const projectedItem = {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: thread.threadId,
          sourceItemId: item.id,
          item,
        };
        return (
          <View key={JSON.stringify([thread.environmentId, thread.threadId, item.id])}>
            <AppText className="mb-2 font-t3-bold text-sm text-foreground">{title}</AppText>
            {item.type === "secret_request" ? (
              <SecretRequestCard
                environmentId={thread.environmentId}
                projectedItem={projectedItem}
                iconColor={iconColor}
              />
            ) : (
              <LinkRequestCard
                environmentId={thread.environmentId}
                projectedItem={projectedItem}
                iconColor={iconColor}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}

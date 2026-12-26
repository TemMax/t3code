import { useAtomValue } from "@effect/atom-react";
import { teamFlowStepThreadName } from "@t3tools/client-runtime/team-flows";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { TeamFlow } from "@t3tools/contracts/teamFlow";
import { Text, View } from "nitro-ui-renderer";

import { childThreadCardsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { AgentRequestCard } from "./AgentRequestCards.tsx";

/**
 * apps/mobile's ChildThreadCards: the secrets and links a thread's hidden children wait for,
 * answered above the parent's composer.
 */
export function ChildThreadCards(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runs: ReadonlyArray<OrchestrationV2Run> | undefined;
  readonly graph: TeamFlow | null | undefined;
}) {
  const theme = useTheme();
  const cards = useAtomValue(childThreadCardsAtom(props.threadRef));
  if (cards.length === 0) return null;
  return (
    <View layout={{ gap: 6 }}>
      {cards.map(({ thread, title, item }) => (
        <View key={`${thread.environmentId}:${thread.threadId}:${item.id}`} layout={{ gap: 6 }}>
          <Text
            fontSize={13}
            fontWeight="bold"
            color={theme.foreground}
            layout={{ paddingLeft: 20 }}
          >
            {teamFlowStepThreadName(props.runs ?? [], thread.threadId, props.graph) ?? title}
          </Text>
          <AgentRequestCard
            environmentId={thread.environmentId}
            projectedItem={{
              position: 0,
              visibility: "local",
              sourceThreadId: thread.threadId,
              sourceItemId: item.id,
              item,
            }}
          />
        </View>
      ))}
    </View>
  );
}

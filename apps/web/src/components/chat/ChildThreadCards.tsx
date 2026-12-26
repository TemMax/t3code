import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadCard } from "@t3tools/client-runtime/state/thread-requests";
import { teamFlowStepThreadName } from "@t3tools/client-runtime/team-flows";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { TeamFlow } from "@t3tools/contracts/teamFlow";
import { childThreadCardsAtom } from "../../state/threads";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";

function ChildCard(props: { readonly entry: ChildThreadCard; readonly from: string }) {
  const { entry, from } = props;
  const { environmentId } = entry.thread;
  return (
    <div className="flex flex-col gap-1" data-child-thread-card>
      <p className="truncate px-1 text-xs font-medium text-muted-foreground">{from}</p>
      {entry.item.type === "secret_request" ? (
        <SecretRequestCard environmentId={environmentId} item={entry.item} visibility="local" />
      ) : (
        <LinkRequestCard environmentId={environmentId} item={entry.item} visibility="local" />
      )}
    </div>
  );
}

/** The secrets and links a thread's hidden children wait for, answered where the user is. */
export function ChildThreadCards(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly runs: ReadonlyArray<OrchestrationV2Run> | undefined;
  readonly graph: TeamFlow | null | undefined;
}) {
  const cards = useAtomValue(childThreadCardsAtom(props.threadRef));
  if (cards.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-96 flex-col gap-2 overflow-auto">
      {cards.map((entry) => (
        <ChildCard
          key={JSON.stringify([entry.thread.environmentId, entry.thread.threadId, entry.item.id])}
          entry={entry}
          from={
            teamFlowStepThreadName(props.runs ?? [], entry.thread.threadId, props.graph) ??
            entry.title
          }
        />
      ))}
    </div>
  );
}

import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { offersAgentTeams } from "../lib/agentTeams";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";
import { threadEnvironment } from "./threads";
import { releaseComposerDraftAgentTeam, updateComposerDraftSettings } from "./use-composer-drafts";
import { threadHasQueuedMessages } from "./use-thread-outbox";

interface ThreadRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/**
 * Each thread's pick from its command until the thread shows it. A reply or a wait that finds
 * another entry, or none, belongs to a pick the user has replaced.
 */
const picksInFlight = new Map<string, symbol>();

/**
 * Drops the draft's pick once the thread list includes the command that saved it, at `sequence`.
 * The reply can come first, and the control would flash the previous team in between.
 */
export function releaseAppliedThreadAgentTeam(
  ref: ThreadRef,
  agentTeamId: string,
  sequence: number,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const pick = Symbol(agentTeamId);
  picksInFlight.set(threadKey, pick);
  const snapshotAtom = threadEnvironment.snapshotAtom(ref.environmentId);
  const settle = () => {
    const replaced = picksInFlight.get(threadKey) !== pick;
    const snapshot = appAtomRegistry.get(snapshotAtom);
    if (!replaced && snapshot !== null && snapshot.snapshotSequence < sequence) return;
    unsubscribe();
    if (replaced) return;
    picksInFlight.delete(threadKey);
    releaseComposerDraftAgentTeam(threadKey, agentTeamId);
  };
  const unsubscribe = appAtomRegistry.subscribe(snapshotAtom, settle);
  settle();
}

/**
 * Sets one thread's team. It reaches the server at once, unless the thread is offline or still has
 * messages to send; then it waits in the draft and goes with the next message.
 */
export function selectThreadAgentTeam(ref: ThreadRef, agentTeamId: string): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  picksInFlight.delete(threadKey);
  updateComposerDraftSettings(threadKey, { agentTeamId });
  if (
    threadHasQueuedMessages(threadKey) ||
    !offersAgentTeams(appAtomRegistry.get(serverEnvironment.configValueAtom(ref.environmentId))) ||
    !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  ) {
    return;
  }
  const pick = Symbol(agentTeamId);
  picksInFlight.set(threadKey, pick);
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.updateMetadata,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, agentTeamId } },
    { label: "change agent team", reportFailure: true, reportDefect: true },
  ).then(async (result) => {
    if (picksInFlight.get(threadKey) !== pick) return;
    if (result._tag === "Success") {
      releaseAppliedThreadAgentTeam(ref, agentTeamId, result.value.sequence);
      return;
    }
    picksInFlight.delete(threadKey);
    const m = await getMessages();
    Dialog.alert(
      m(msg("Could not change the agent team")),
      [
        errorDisplayMessage(squashAtomCommandFailure(result), m),
        m(msg("Your choice will be sent with your next message.")),
      ]
        .filter(Boolean)
        .join(" "),
    );
  });
}

import { useGT } from "gt-react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { toastManager } from "../ui/toast";
import {
  discardTeamFlowDraft,
  getTeamFlowDraft,
  isDetachedTeamFlowDraft,
  isTeamFlowDraftDirty,
  setTeamFlowAgentChat,
} from "./teamFlowDrafts";

/**
 * Closes the editor of a draft: its close button, and the close button of its own window. Drafts
 * outlive the editor in memory, so closing says where an unpublished one waits.
 */
export function useTeamFlowStudioClose(
  draftKey: string,
  onClose: () => void,
): (options?: { readonly canPublish: boolean }) => void {
  const gt = useGT();
  return useStableCallback((options) => {
    const session = getTeamFlowDraft(draftKey);
    onClose();
    if (session === undefined) return;
    const dirty = isTeamFlowDraftDirty(session);
    if (dirty && options?.canPublish !== false)
      toastManager.add({
        type: "info",
        title: gt`Draft of ${{ team: session.draft.name }} kept`,
        description: gt`Reopen it from Saved teams to publish or discard it. It lasts until this window closes.`,
      });
    if (isDetachedTeamFlowDraft(session) && !dirty && !session.review && !session.proposal) {
      discardTeamFlowDraft(draftKey);
    }
    // Nothing is left to work on, so the chat about it ends too; a kept draft keeps its chat.
    else if (!dirty && !session.proposal) setTeamFlowAgentChat(draftKey, null);
  });
}

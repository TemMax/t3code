import { useEffect } from "react";

import { closeTeamEditorPopout, useTeamEditorPopout } from "../../threadPopoutStore";
import { PopoutFrame } from "../ThreadPopoutHost";
import { openTeamFlowStudio, useOpenTeamFlowStudio, useTeamFlowDraft } from "./teamFlowDrafts";

/** Draws the open team editor into its window, on any page of the main window. */
export function TeamEditorPopoutHost() {
  const popout = useTeamEditorPopout();
  const draftKey = useOpenTeamFlowStudio();
  const session = useTeamFlowDraft(draftKey);
  const hasEditor = session !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native window once no editor is open
  useEffect(() => {
    if (popout !== null && !hasEditor) closeTeamEditorPopout();
  }, [popout, hasEditor]);

  if (popout === null || draftKey === null || session === undefined) return null;
  const { TeamFlowStudio } = popout;
  return (
    <PopoutFrame popout={popout} title={session.draft.name}>
      <TeamFlowStudio
        key={draftKey}
        environmentId={session.environmentId}
        draftKey={draftKey}
        onClose={() => openTeamFlowStudio(null)}
        ownWindow="inside"
      />
    </PopoutFrame>
  );
}

import { type M, msg } from "gt-react";

import { openTeamEditorPopout } from "../../threadPopoutStore";
import { toastManager } from "../ui/toast";
import { openTeamFlowStudio } from "./teamFlowDrafts";

/**
 * Moves the open team editor to its own window, so the main window is free for other work. A
 * failure leaves the editor where it is and says so.
 */
export function popOutTeamEditor(m: M): void {
  const reportFailure = (error?: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the team editor window")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };
  void openTeamEditorPopout(
    () => import("./teamEditorPopoutContent"),
    // Closing the window closes the editor, as its own close button does; a changed draft stays.
    () => openTeamFlowStudio(null),
  ).then((opened) => {
    if (!opened) reportFailure();
  }, reportFailure);
}

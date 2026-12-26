import type { AgentTeam } from "@t3tools/contracts/agentTeam";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useAgentTeamDialog } from "../settings/AgentTeamDialog";
import type { AgentTeamTemplate } from "../settings/agentTeamTemplates";

/** The team editor of Settings, opened over the chat. Loaded with the first team made from here. */
export default function ComposerAgentTeamDialog({
  environmentId,
  template,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly template: AgentTeamTemplate | null;
  readonly onCreated: (team: AgentTeam) => void;
}) {
  const { create, createFromTemplate, dialog } = useAgentTeamDialog(environmentId, onCreated);
  const open = useStableCallback(() => {
    if (template === null) create();
    else createFromTemplate(template);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the menu click that asked for the form happens before this chunk has loaded
  useEffect(() => open(), [open]);
  return dialog;
}

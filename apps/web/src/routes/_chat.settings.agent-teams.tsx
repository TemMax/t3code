import { createFileRoute, Navigate } from "@tanstack/react-router";

import { AgentTeamsSettingsPanel } from "../components/settings/AgentTeamsSettingsPanel";
import { useHasAgentTeamsEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/agent-teams")({
  component: AgentTeamsSettingsRoute,
});

function AgentTeamsSettingsRoute() {
  const supported = useHasAgentTeamsEnvironment();
  // An environment still connecting may support teams, so leave only once all have reported.
  const { isReady, environments } = useEnvironments();
  const allReported =
    isReady && environments.every((environment) => environment.serverConfig !== null);
  if (!supported && allReported) return <Navigate to="/settings/general" replace />;
  return <AgentTeamsSettingsPanel />;
}

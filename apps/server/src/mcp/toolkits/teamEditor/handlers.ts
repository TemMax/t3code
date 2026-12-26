import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as TeamFlowEditor from "../../../agentTeams/TeamFlowEditor.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { TeamEditorToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(TeamEditorToolkit, {
  t3_team_draft: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, caller: shell } = yield* readCaller();
      if (shell?.lineage.teamEditor !== true) {
        return yield* invalid("Only the chat of the team editor has a team draft.");
      }
      const threadId = shell.id;
      const drafts = yield* TeamFlowEditor.TeamFlowEditorDrafts;
      const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
      // The agent wrote the change, so it is told what in it did not fit.
      const refused = (error: { readonly detail: string }) => invalid(error.detail);
      if (input.action === "read") {
        return { draft: yield* drafts.brief(threadId, providers).pipe(Effect.mapError(refused)) };
      }
      if (input.action === "simulate") {
        return {
          result: yield* drafts
            .simulate(threadId, { scenario: input.scenario, graph: input.graph })
            .pipe(Effect.mapError(refused)),
        };
      }
      if (input.summary === undefined || input.summary.trim() === "" || input.graph === undefined) {
        return yield* invalid("A proposal needs `summary` and `graph`.");
      }
      const proposal = yield* drafts
        .propose(
          threadId,
          { summary: input.summary, graph: input.graph },
          {
            modelSelection: shell.modelSelection,
            providers,
            maxRuntimeMode: scope.runtimeModeCeiling,
          },
        )
        .pipe(Effect.mapError(refused));
      return {
        result:
          proposal.graph === undefined
            ? "That is the graph the person already has, so nothing was proposed."
            : "Shown on the canvas. The person applies or rejects it; a later read says which.",
      };
    }),
  ),
});

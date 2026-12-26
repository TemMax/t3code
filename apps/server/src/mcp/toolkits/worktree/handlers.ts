import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Option from "effect/Option";
import * as Project from "../../../project/ProjectService.ts";
import * as StorageCleanup from "../../../storageCleanup.ts";
import { readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { WorktreeToolkit } from "./tools.ts";

const handlers = {
  t3_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* McpInvocationContext.McpInvocationContext;
      if (!context.capabilities.has("worktree"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot inspect worktrees.",
        });
      const { threadId, ...refs } = input;
      const {
        projection: { thread },
      } = yield* readThread(threadId);
      const projects = yield* Project.ProjectService;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service
        .listRefs({
          ...refs,
          worktreePath: thread.worktreePath,
          workspaceRoot: project.value.workspaceRoot,
        })
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_worktree_handoff: McpToolAccess.actsAsCaller((input, activeRunId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(scope, input, activeRunId);
    }),
  ),
  t3_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
  t3_worktree_remove: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (!scope.capabilities.has("worktree"))
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This credential cannot remove worktrees.",
          });
        const caller = yield* McpInvocationContext.requireThreadScope(
          scope,
          "Removing a worker's worktree",
        );
        const {
          projection: { thread: target },
        } = yield* readThread(input.threadId);
        // A thread a person made stays theirs when it is attached to a group; only a worker an
        // agent launched is the lead's to clean up.
        if (target.groupParentThreadId !== caller.thread.threadId || target.createdBy !== "agent")
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a group lead can remove the worktree of a worker an agent launched.",
          });
        const storageCleanup = yield* StorageCleanup.StorageCleanup;
        return yield* storageCleanup
          .removeThreadWorktree(target.id, caller.thread.threadId, {
            archive: input.archive === true,
          })
          .pipe(Effect.mapError(unavailable));
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);

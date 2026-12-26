import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../config.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const runId = RunId.make("run:wait-worker");

/** `t3_thread_wait` from the lead's own turn on a thread whose run stopped with a reply. */
const waitAsLead = (target: OrchestrationV2ThreadShell, lead: OrchestrationV2ThreadShell) =>
  Effect.gen(function* () {
    const run = {
      id: runId,
      status: "completed",
    } as unknown as OrchestrationV2ThreadProjection["runs"][number];
    const messageReads: Array<unknown> = [];
    const scope: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:wait-reply"),
      requestNamespace: "provider-session:wait-lead",
      thread: {
        threadId: lead.id,
        providerSessionId: "provider-session:wait-lead",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const layer = OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-wait-reply-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed([lead, target].find((shell) => shell.id === threadId) ?? null),
            getThreadRecords: (threadId, fields, options) => {
              if (threadId === lead.id) return Effect.succeed(idleThreadProjection(lead));
              messageReads.push({ threadId, fields, options });
              return Effect.succeed({
                ...idleThreadProjection(target),
                messages: [
                  { text: "Second draft.", createdAt: DateTime.makeUnsafe("2026-10-05T00:01:00Z") },
                  { text: "   ", createdAt: DateTime.makeUnsafe("2026-10-05T00:02:00Z") },
                  { text: "First draft.", createdAt: DateTime.makeUnsafe("2026-10-05T00:00:00Z") },
                ],
              } as unknown as OrchestrationV2ThreadProjection);
            },
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
            waitForThread: () => Effect.succeed({ threadId: target.id, run, timedOut: false }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );
    const result = yield* Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* mcp.waitForThread(scope, { threadId: target.id });
    }).pipe(Effect.provide(layer));
    return { result, messageReads };
  });

describe("OrchestratorMcpService t3_thread_wait reply", () => {
  it.effect("a lead's wait on its worker returns the worker's reply", () =>
    Effect.gen(function* () {
      const lead = liveThreadShell(ThreadId.make("thread:wait-lead"));
      const worker = {
        ...liveThreadShell(ThreadId.make("thread:wait-worker")),
        groupParentThreadId: lead.id,
      };
      const { result, messageReads } = yield* waitAsLead(worker, lead);
      assert.deepEqual(result, {
        threadId: worker.id,
        runId,
        status: "completed",
        timedOut: false,
        reply: "Second draft.",
      });
      assert.deepEqual(messageReads, [
        {
          threadId: worker.id,
          fields: ["messages"],
          options: { messageRoles: ["assistant"], messageRunIds: [runId] },
        },
      ]);
    }),
  );

  it.effect("a wait on a thread outside the caller's group returns no reply", () =>
    Effect.gen(function* () {
      const lead = liveThreadShell(ThreadId.make("thread:wait-lead"));
      const stranger = {
        ...liveThreadShell(ThreadId.make("thread:wait-stranger")),
        groupParentThreadId: ThreadId.make("thread:wait-other-lead"),
      };
      const { result, messageReads } = yield* waitAsLead(stranger, lead);
      assert.notProperty(result, "reply");
      assert.equal(result.status, "completed");
      assert.lengthOf(messageReads, 0);
    }),
  );
});

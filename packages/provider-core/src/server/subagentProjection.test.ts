import { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeSubagentChildThread, subagentThreadTitle } from "./subagentProjection.ts";

describe("subagentThreadTitle", () => {
  it("clips a long prompt without splitting a surrogate pair", () => {
    const title = (prompt: string) =>
      subagentThreadTitle({ parentTitle: "Parent", prompt, ordinal: 1 });

    expect(title(`${"a".repeat(68)}😀 and more work.`)).toBe(`${"a".repeat(68)}...`);
    expect(title(`${"a".repeat(67)}😀 and more work.`)).toBe(`${"a".repeat(67)}😀...`);
  });
});

describe("makeSubagentChildThread", () => {
  it("a subagent child does not join its parent's group or take its team", () => {
    const now = DateTime.makeUnsafe("2026-12-01T09:00:00.000Z");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const workerId = ThreadId.make("thread:worker");
    const worker: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: workerId,
      projectId: ProjectId.make("project:group"),
      title: "Worker",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: workerId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      groupParentThreadId: ThreadId.make("thread:lead"),
      groupOrderKey: "a0",
      groupLaunchedByThreadId: ThreadId.make("thread:lead"),
      leadQuestionAskedAt: "2026-12-01T09:01:00.000Z",
      agentTeamId: "team-web",
    };

    const child = makeSubagentChildThread({
      parentThread: worker,
      childThreadId: ThreadId.make("thread:worker-child"),
      parentNodeId: NodeId.make("node:worker-child"),
      activeProviderThreadId: null,
      providerInstanceId,
      modelSelection: worker.modelSelection,
      title: "Child",
      now,
      createdBy: "agent",
      creationSource: "provider",
    });

    expect(child).toMatchObject({
      groupParentThreadId: null,
      groupOrderKey: null,
      groupLaunchedByThreadId: null,
    });
    expect(child.leadQuestionAskedAt).toBeUndefined();
    expect(child.agentTeamId).toBeUndefined();
  });
});

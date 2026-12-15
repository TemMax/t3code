import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { RuntimeRequestId, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import type { TeamFlowProgress } from "./teamFlow.ts";
import {
  TEAM_FLOW_PROPOSAL_LIMITS,
  TeamFlowProposalInput,
  TeamFlowRunEvidence,
  teamFlowRunEvidence,
} from "./teamFlowProposal.ts";

const decodeInput = Schema.decodeUnknownExit(TeamFlowProposalInput);
const decodeEvidence = Schema.decodeUnknownSync(TeamFlowRunEvidence);

describe("teamFlowRunEvidence", () => {
  it("keeps what a review needs and leaves thread and request ids behind", () => {
    const progress: TeamFlowProgress = {
      flowId: "flow",
      version: 2,
      status: "failed",
      steps: [
        {
          key: "review#2",
          nodeId: "review",
          attempt: 2,
          status: "exhausted",
          threadId: ThreadId.make("child-thread"),
          runtimeRequestId: RuntimeRequestId.make("request-1"),
          startedAt: "2026-12-15T10:00:00.000Z",
          completedAt: "2026-12-15T10:00:30.000Z",
          summary: "Still no test.",
        },
      ],
      edges: [{ from: "review", to: "build", kind: "return", used: 2 }],
      startedAt: "2026-12-15T10:00:00.000Z",
      updatedAt: "2026-12-15T10:00:30.000Z",
    };
    const evidence = teamFlowRunEvidence(progress, "  It looped.  ");
    expect(evidence).toEqual({
      version: 2,
      status: "failed",
      steps: [
        {
          nodeId: "review",
          attempt: 2,
          status: "exhausted",
          durationMs: 30_000,
          summary: "Still no test.",
        },
      ],
      edges: [{ from: "review", to: "build", kind: "return", used: 2 }],
      note: "It looped.",
    });
    expect(JSON.stringify(evidence)).not.toContain("child-thread");
    expect(decodeEvidence(evidence)).toEqual(evidence);
  });
});

describe("TeamFlowProposalInput", () => {
  const base = {
    request: "Add a reviewer.",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
  };

  it("bounds the request and the conversation it carries", () => {
    expect(decodeInput(base)._tag).toBe("Success");
    expect(decodeInput({ ...base, request: "   " })._tag).toBe("Failure");
    expect(
      decodeInput({ ...base, request: "x".repeat(TEAM_FLOW_PROPOSAL_LIMITS.requestChars + 1) })
        ._tag,
    ).toBe("Failure");
    const turns = Array.from({ length: TEAM_FLOW_PROPOSAL_LIMITS.historyTurns + 1 }, () => ({
      role: "user",
      text: "again",
    }));
    expect(decodeInput({ ...base, history: turns })._tag).toBe("Failure");
  });
});

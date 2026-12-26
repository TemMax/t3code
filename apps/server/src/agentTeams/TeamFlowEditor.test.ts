import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamFlow } from "@t3tools/contracts/teamFlow";
import type { TeamFlowEditorEvent } from "@t3tools/contracts/teamFlowEditor";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TeamFlowEditor from "./TeamFlowEditor.ts";

const codex = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("editor-chat");
const draft = Schema.decodeSync(TeamFlow)({
  name: "Build",
  agents: [
    {
      id: "builder",
      name: "Builder",
      modelSelection: { instanceId: codex, model: "gpt-5.5" },
      runtimeMode: "auto-accept-edits",
    },
  ],
  entry: "start",
  nodes: [
    { id: "start", name: "Message", kind: "start" },
    { id: "build", name: "Build", kind: "agent", agentId: "builder", task: "Make the change." },
    { id: "out", name: "Answer", kind: "output" },
  ],
  edges: [
    { from: "start", to: "build", kind: "next" },
    { from: "build", to: "out", kind: "next" },
  ],
});
const limits = {
  modelSelection: { instanceId: codex, model: "gpt-5.5" },
  providers: [],
  maxRuntimeMode: undefined,
};
const patch = (path: string, value: unknown) =>
  JSON.stringify([{ op: path.endsWith("skills") ? "add" : "replace", path, value }]);

it("keeps an editor chat's thread out of every thread list", () => {
  assert.isFalse(
    isListedThreadLineage({
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
      teamEditor: true,
    }),
  );
});

it.effect("shows the agent's change to the editor, skills included, and refuses wider modes", () =>
  Effect.gen(function* () {
    const drafts = yield* TeamFlowEditor.TeamFlowEditorDrafts;
    assert.strictEqual(
      (yield* drafts.brief(threadId, []).pipe(Effect.flip)).reason,
      "unavailable",
      "no draft before the editor sends one",
    );
    yield* drafts.put(threadId, { graph: draft });
    assert.include(yield* drafts.brief(threadId, []), '"name":"Build"');
    assert.isTrue(TeamFlowEditor.isTeamEditorThread(threadId));

    const events = yield* Queue.unbounded<TeamFlowEditorEvent>();
    const watcher = yield* drafts.watch(threadId).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkChild,
    );
    assert.deepEqual(yield* Queue.take(events), { type: "watching", synced: true });

    const wider = yield* drafts
      .propose(
        threadId,
        { summary: "Full access.", graph: patch("/agents/0/runtimeMode", "full-access") },
        limits,
      )
      .pipe(Effect.flip);
    assert.strictEqual(wider.reason, "unsafe");

    yield* drafts.propose(
      threadId,
      { summary: "Builder loads the deploy skill.", graph: patch("/agents/0/skills", ["deploy"]) },
      limits,
    );
    const shown = yield* Queue.take(events);
    assert.strictEqual(shown.type, "proposal");
    if (shown.type !== "proposal") return;
    assert.deepEqual(shown.graph.agents[0]?.skills, ["deploy"]);
    assert.deepEqual(shown.against, draft);
    // The next edit patches what the agent last proposed.
    assert.include(yield* drafts.brief(threadId, []), "<earlier-proposal>");

    assert.isTrue(yield* drafts.isWatched(threadId));
    yield* Fiber.interrupt(watcher);
    assert.strictEqual(yield* Queue.take(drafts.unwatched), threadId);
    assert.isFalse(yield* drafts.isWatched(threadId));
  }).pipe(Effect.provide(TeamFlowEditor.layerDrafts)),
);

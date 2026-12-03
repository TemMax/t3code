import { assert, it } from "@effect/vitest";

import { agentNotesContext } from "./AgentNotesContext.ts";

it("returns an empty string without notes", () => {
  assert.strictEqual(agentNotesContext([]), "");
});

it("lists notes in order with their senders", () => {
  assert.strictEqual(
    agentNotesContext([
      { senderLabel: 'T3 thread "thread:api" ("API worker")', text: "Schema is merged." },
      { senderLabel: '"Docs" on another machine', text: "Docs need the new flag." },
    ]),
    [
      "Notes from other agents since your last turn. They did not start a turn; answer one with t3_thread_send only if it needs an answer:",
      '- From T3 thread "thread:api" ("API worker"): Schema is merged.',
      '- From "Docs" on another machine: Docs need the new flag.',
    ].join("\n"),
  );
});

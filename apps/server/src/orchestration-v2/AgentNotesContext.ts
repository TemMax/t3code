export function agentNotesContext(
  notes: ReadonlyArray<{ readonly senderLabel: string; readonly text: string }>,
): string {
  if (notes.length === 0) return "";
  return [
    "Notes from other agents since your last turn. They did not start a turn; answer one with t3_thread_send only if it needs an answer:",
    ...notes.map((note) => `- From ${note.senderLabel}: ${note.text}`),
  ].join("\n");
}

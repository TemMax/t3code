import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// `thread_id` is the receiver; a note is pending while `delivered_run_id` is null.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_thread_notes (
      note_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      delivered_run_id TEXT,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_thread_notes_pending_idx
    ON orchestration_v2_projection_thread_notes(thread_id, delivered_run_id, created_at)
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep the expression and predicate identical to ProjectionStore.listGroupMemberThreadIds. The
  // json_valid guard keeps one malformed row from failing this migration and every later write.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_group_parent_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.groupParentThreadId'))
    WHERE deleted_at IS NULL AND json_valid(payload_json)
  `;
});

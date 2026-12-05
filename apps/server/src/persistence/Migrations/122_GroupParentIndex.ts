import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep the expression and predicate identical to ProjectionStore.listGroupMemberThreadIds. It is
  // unguarded by json_valid because that read is: live rows it indexes are rows the read parses.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_group_parent_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.groupParentThreadId'))
    WHERE deleted_at IS NULL
  `;
});

import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const at = "2026-12-05T10:00:00.000Z";

layer("136_GroupParentIndex", (it) => {
  it.effect("the group member read searches the group parent index instead of scanning", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The text of ProjectionStore.listGroupMemberThreadIds.
      const members = (parentThreadId: string) => sql`
          SELECT thread_id
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.groupParentThreadId') = ${parentThreadId}
        `;
      const plan = (parentThreadId: string) =>
        Effect.map(
          sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT thread_id
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND json_valid(payload_json)
              AND json_extract(payload_json, '$.groupParentThreadId') = ${parentThreadId}
          `,
          (rows) => rows.map((row) => row.detail),
        );

      yield* runMigrations({ toMigrationInclusive: 135 });
      // A malformed live row must not fail the migration or later writes.
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          'malformed', 'project-1', 'malformed', 'codex', 'full-access', 'default',
          ${at}, ${at}, NULL, '{not json'
        )
      `;
      assert.deepStrictEqual(yield* plan("lead"), ["SCAN orchestration_v2_projection_threads"]);

      yield* runMigrations({ toMigrationInclusive: 136 });
      assert.deepStrictEqual(yield* plan("lead"), [
        "SEARCH orchestration_v2_projection_threads USING INDEX orchestration_v2_projection_threads_group_parent_idx (<expr>=?)",
      ]);

      const insertThread = (threadId: string, deletedAt: string | null, payload: object) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          ${threadId}, 'project-1', ${threadId}, 'codex', 'full-access', 'default',
          ${at}, ${at}, ${deletedAt}, ${JSON.stringify(payload)}
        )
      `;
      yield* insertThread("lead", null, {});
      yield* insertThread("worker-1", null, { groupParentThreadId: "lead" });
      yield* insertThread("worker-2", at, { groupParentThreadId: "lead" });
      yield* insertThread("other", null, { groupParentThreadId: "other-lead" });
      assert.deepStrictEqual(yield* members("lead"), [{ thread_id: "worker-1" }]);
    }),
  );
});

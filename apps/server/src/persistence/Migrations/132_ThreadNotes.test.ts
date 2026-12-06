import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const createdAt = "2026-12-03T10:00:00.000Z";

layer("132_ThreadNotes", (it) => {
  it.effect("creates the notes table with an index for each receiver's pending notes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const tables = sql`
        SELECT name FROM sqlite_master
        WHERE tbl_name = 'orchestration_v2_projection_thread_notes'
        ORDER BY name
      `;
      assert.deepStrictEqual(yield* tables, []);

      yield* runMigrations({ toMigrationInclusive: 132 });
      assert.deepStrictEqual(
        (yield* tables).map((row) => row.name),
        [
          "orchestration_v2_projection_thread_notes",
          "orchestration_v2_projection_thread_notes_pending_idx",
          "sqlite_autoindex_orchestration_v2_projection_thread_notes_1",
        ],
      );

      const insertNote = (noteId: string, threadId: string, deliveredRunId: string | null) =>
        sql`
          INSERT INTO orchestration_v2_projection_thread_notes (
            note_id, thread_id, created_at, delivered_run_id, payload_json
          ) VALUES (${noteId}, ${threadId}, ${createdAt}, ${deliveredRunId}, '{}')
        `;
      yield* insertNote("note-1", "thread-1", null);
      yield* insertNote("note-2", "thread-1", "run-1");
      assert.ok(Exit.isFailure(yield* Effect.exit(insertNote("note-1", "thread-2", null))));
      assert.deepStrictEqual(
        yield* sql`
          SELECT note_id FROM orchestration_v2_projection_thread_notes
          WHERE thread_id = 'thread-1' AND delivered_run_id IS NULL
        `,
        [{ note_id: "note-1" }],
      );
    }),
  );
});

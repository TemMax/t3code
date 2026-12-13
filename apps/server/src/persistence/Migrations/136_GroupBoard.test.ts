import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "../Migrations.ts";
import { reconciledForkHistory } from "../reconcileForkMigrations.ts";
import GroupBoard from "./136_GroupBoard.ts";
import ThreadNotes from "./137_ThreadNotes.ts";
import GroupParentIndex from "./138_GroupParentIndex.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const updatedAt = "2026-11-18T10:00:00.000Z";

layer("136_GroupBoard", (it) => {
  it.effect("creates the board table with one topic per title on each lead's board", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      const tables = sql`
        SELECT name FROM sqlite_master
        WHERE tbl_name = 'orchestration_v2_projection_board_topics'
        ORDER BY name
      `;
      assert.deepStrictEqual(yield* tables, []);

      yield* runMigrations({ toMigrationInclusive: 136 });
      assert.deepStrictEqual(
        (yield* tables).map((row) => row.name),
        [
          "orchestration_v2_projection_board_topics",
          "orchestration_v2_projection_board_topics_lead_idx",
          "orchestration_v2_projection_board_topics_title_idx",
          "sqlite_autoindex_orchestration_v2_projection_board_topics_1",
        ],
      );

      const insertTopic = (topicId: string, leadThreadId: string, titleKey: string) =>
        sql`
          INSERT INTO orchestration_v2_projection_board_topics (
            topic_id, lead_thread_id, title_key, order_key, updated_at, payload_json
          ) VALUES (${topicId}, ${leadThreadId}, ${titleKey}, ${updatedAt}, ${updatedAt}, '{}')
        `;
      yield* insertTopic("topic-1", "lead-1", "api shape");
      yield* insertTopic("topic-2", "lead-2", "api shape");
      yield* insertTopic("topic-3", "lead-1", "schema");
      assert.ok(Exit.isFailure(yield* Effect.exit(insertTopic("topic-4", "lead-1", "api shape"))));
    }),
  );
});

it.effect.each([
  { recordedId: 97, firstUpstream: "97_IssueTrackerBindings" },
  { recordedId: 103, firstUpstream: "103_IssueTrackerAdditionalScopes" },
  { recordedId: 116, firstUpstream: "116_ForkHistoryMembership" },
  { recordedId: 118, firstUpstream: "118_WorkflowPools" },
  { recordedId: 120, firstUpstream: "120_PeerLinkReachabilityErrors" },
  { recordedId: 131, firstUpstream: "131_WorkflowRunResultPreviews" },
  { recordedId: 134, firstUpstream: "134_RefreshLinkLabelSearchText" },
])(
  "upgrades a fork database that recorded GroupBoard as migration $recordedId",
  ({ recordedId, firstUpstream }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: recordedId - 1 });
      yield* GroupBoard;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${recordedId}, 'GroupBoard')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_board_topics (
          topic_id, lead_thread_id, title_key, order_key, updated_at, payload_json
        ) VALUES ('topic-1', 'lead-1', 'schema', ${updatedAt}, ${updatedAt}, '{}')
      `;

      const executed = (yield* runMigrations({ toMigrationInclusive: 136 })).map(
        ([id, name]) => `${id}_${name}`,
      );
      assert.equal(executed[0], firstUpstream);
      assert.equal(executed.at(-1), "136_GroupBoard");
      assert.equal(executed.length, 136 - recordedId + 1);
      assert.deepStrictEqual(
        yield* sql`SELECT topic_id FROM orchestration_v2_projection_board_topics`,
        [{ topic_id: "topic-1" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

// Every id set a published fork build recorded all three under, up to the current one.
it.effect.each([
  { ids: [120, 121, 122], firstUpstream: "120_PeerLinkReachabilityErrors" },
  { ids: [131, 132, 133], firstUpstream: "131_WorkflowRunResultPreviews" },
  { ids: [134, 135, 136], firstUpstream: "134_RefreshLinkLabelSearchText" },
])(
  "upgrades a fork database that recorded the fork's migrations as $ids",
  ({ ids, firstUpstream }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [boardId, notesId, indexId] = ids as [number, number, number];
      yield* runMigrations({ toMigrationInclusive: boardId - 1 });
      yield* GroupBoard;
      yield* ThreadNotes;
      yield* GroupParentIndex;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${boardId}, 'GroupBoard'), (${notesId}, 'ThreadNotes'), (${indexId}, 'GroupParentIndex')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_board_topics (
          topic_id, lead_thread_id, title_key, order_key, updated_at, payload_json
        ) VALUES ('topic-1', 'lead-1', 'schema', ${updatedAt}, ${updatedAt}, '{"body":"kept"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_thread_notes (
          note_id, thread_id, created_at, delivered_run_id, payload_json
        ) VALUES ('note-1', 'thread-1', ${updatedAt}, NULL, '{"text":"kept"}')
      `;
      const board = yield* sql`SELECT * FROM orchestration_v2_projection_board_topics`;
      const notes = yield* sql`SELECT * FROM orchestration_v2_projection_thread_notes`;

      const executed = (yield* runMigrations()).map(([id, name]) => `${id}_${name}`);
      assert.equal(executed[0], firstUpstream);
      assert.deepStrictEqual(executed.slice(-5), [
        "134_RefreshLinkLabelSearchText",
        "135_ScheduledTaskGateScript",
        "136_GroupBoard",
        "137_ThreadNotes",
        "138_GroupParentIndex",
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_v2_projection_board_topics`,
        board,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_v2_projection_thread_notes`,
        notes,
      );
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
      assert.ok(columns.some((column) => column.name === "gate_script"));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("adds the fork's migrations to a database upstream left at 135", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 135 });
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_status, run_count, gate_script
      ) VALUES (
        'task-1', 'task', 'prompt', 1, '{}', 'project-1', '{}', '{}', 'full-access', 'default',
        'user', 'web', ${updatedAt}, ${updatedAt}, 'never', 0, 'exit 0'
      )
    `;

    assert.deepStrictEqual(yield* runMigrations(), [
      [136, "GroupBoard"],
      [137, "ThreadNotes"],
      [138, "GroupParentIndex"],
    ]);
    assert.deepStrictEqual(yield* sql`SELECT gate_script FROM scheduled_tasks`, [
      { gate_script: "exit 0" },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("runs every migration once on a fresh database", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
    assert.deepStrictEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("drops the fork rows under every id they had, and only those", () => {
  assert.deepStrictEqual(
    reconciledForkHistory([
      { id: 130, name: "CleanMessageSearchIndex" },
      { id: 131, name: "GroupBoard" },
      { id: 132, name: "ThreadNotes" },
      { id: 133, name: "GroupParentIndex" },
      { id: 134, name: "GroupBoard" },
      { id: 135, name: "ThreadNotes" },
      { id: 136, name: "GroupParentIndex" },
    ]),
    [{ id: 130, name: "CleanMessageSearchIndex" }],
  );
});

it("keeps the current history", () => {
  const history = migrationManifest.map(([id, name]) => ({ id, name }));
  assert.deepStrictEqual(reconciledForkHistory(history), history);
});

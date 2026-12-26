import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrationHistory, migrationManifest, runMigrations } from "../Migrations.ts";
import { reconciledForkHistory, reconcileForkMigrations } from "../reconcileForkMigrations.ts";
import GroupBoard from "./186_GroupBoard.ts";
import ThreadNotes from "./187_ThreadNotes.ts";
import GroupParentIndex from "./188_GroupParentIndex.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const updatedAt = "2026-11-18T10:00:00.000Z";

layer("186_GroupBoard", (it) => {
  it.effect("creates the board table with one topic per title on each lead's board", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 185 });
      const tables = sql`
        SELECT name FROM sqlite_master
        WHERE tbl_name = 'orchestration_v2_projection_board_topics'
        ORDER BY name
      `;
      assert.deepStrictEqual(yield* tables, []);

      yield* runMigrations({ toMigrationInclusive: 186 });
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

// A published fork build that recorded the fork's three migrations under these ids, with a
// board topic and a note to keep.
const seedForkDatabase = (ids: readonly [board: number, notes: number, index: number]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [boardId, notesId, indexId] = ids;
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
    return {
      board: yield* sql`SELECT * FROM orchestration_v2_projection_board_topics`,
      notes: yield* sql`SELECT * FROM orchestration_v2_projection_thread_notes`,
    };
  });

const recordedHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
});

const assertCurrent = (kept: {
  readonly board: ReadonlyArray<unknown>;
  readonly notes: ReadonlyArray<unknown>;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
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
      kept.board,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM orchestration_v2_projection_thread_notes`,
      kept.notes,
    );
    // Upstream 135 and 144 ran even where a fork build had recorded its own migrations.
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
    assert.ok(columns.some((column) => column.name === "gate_script"));
    assert.ok(columns.some((column) => column.name === "send_mode"));
  });

it.effect.each([
  { recordedId: 97, firstUpstream: "97_IssueTrackerBindings" },
  { recordedId: 103, firstUpstream: "103_IssueTrackerAdditionalScopes" },
  { recordedId: 116, firstUpstream: "116_ForkHistoryMembership" },
  { recordedId: 118, firstUpstream: "118_WorkflowPools" },
  { recordedId: 120, firstUpstream: "120_PeerLinkReachabilityErrors" },
  { recordedId: 131, firstUpstream: "131_WorkflowRunResultPreviews" },
  { recordedId: 134, firstUpstream: "134_RefreshLinkLabelSearchText" },
  { recordedId: 136, firstUpstream: "136_DropUnusedNodeAndTurnItemIndexes" },
  { recordedId: 165, firstUpstream: "165_ProviderTurnUsageIndex" },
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

      const executed = (yield* runMigrations({ toMigrationInclusive: 186 })).map(
        ([id, name]) => `${id}_${name}`,
      );
      assert.equal(executed[0], firstUpstream);
      assert.equal(executed.at(-1), "186_GroupBoard");
      assert.equal(executed.length, 186 - recordedId + 1);
      assert.deepStrictEqual(
        yield* sql`SELECT topic_id FROM orchestration_v2_projection_board_topics`,
        [{ topic_id: "topic-1" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

// Every id set a published fork build recorded all three under, up to v0.1.17.
it.effect.each([
  { ids: [120, 121, 122] as const, firstUpstream: "120_PeerLinkReachabilityErrors" },
  { ids: [131, 132, 133] as const, firstUpstream: "131_WorkflowRunResultPreviews" },
  { ids: [134, 135, 136] as const, firstUpstream: "134_RefreshLinkLabelSearchText" },
  { ids: [136, 137, 138] as const, firstUpstream: "136_DropUnusedNodeAndTurnItemIndexes" },
  { ids: [165, 166, 167] as const, firstUpstream: "165_ProviderTurnUsageIndex" },
])(
  "upgrades a fork database that recorded the fork's migrations as $ids",
  ({ ids, firstUpstream }) =>
    Effect.gen(function* () {
      const kept = yield* seedForkDatabase(ids);

      const executed = (yield* runMigrations()).map(([id, name]) => `${id}_${name}`);
      assert.equal(executed[0], firstUpstream);
      assert.deepStrictEqual(executed.slice(-4), [
        "185_FewerEventIndexWrites",
        "186_GroupBoard",
        "187_ThreadNotes",
        "188_GroupParentIndex",
      ]);
      yield* assertCurrent(kept);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("resumes a fork upgrade stopped after the cleanup or partway through upstream", () =>
  Effect.gen(function* () {
    const kept = yield* seedForkDatabase([136, 137, 138]);

    // Stopped right after the stale rows went: the history ends at 135 and the tables stay.
    yield* reconcileForkMigrations();
    assert.equal(checkMigrationHistory(yield* recordedHistory).latest, 135);

    // Stopped after upstream 150: the next start continues from there.
    const first = yield* runMigrations({ toMigrationInclusive: 150 });
    assert.deepStrictEqual(first[0], [136, "DropUnusedNodeAndTurnItemIndexes"]);
    assert.deepStrictEqual(first.at(-1), [150, "ActiveThreadGroupIndex"]);

    const rest = yield* runMigrations();
    assert.deepStrictEqual(rest[0], [151, "WebhookTaskDueIndex"]);
    assert.deepStrictEqual(rest.at(-1), [188, "GroupParentIndex"]);
    yield* assertCurrent(kept);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("adds the fork's migrations to a database upstream left at 185", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 185 });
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
      [186, "GroupBoard"],
      [187, "ThreadNotes"],
      [188, "GroupParentIndex"],
    ]);
    assert.deepStrictEqual(yield* runMigrations(), []);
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

it("drops the fork rows under every id and name pair they had, and only those", () => {
  assert.deepStrictEqual(
    reconciledForkHistory([
      { id: 130, name: "CleanMessageSearchIndex" },
      { id: 131, name: "GroupBoard" },
      { id: 132, name: "ThreadNotes" },
      { id: 133, name: "GroupParentIndex" },
      { id: 134, name: "GroupBoard" },
      { id: 135, name: "ThreadNotes" },
      { id: 136, name: "GroupBoard" },
      { id: 137, name: "ThreadNotes" },
      { id: 138, name: "GroupParentIndex" },
      { id: 165, name: "GroupBoard" },
      { id: 166, name: "ThreadNotes" },
      { id: 167, name: "GroupParentIndex" },
    ]),
    [{ id: 130, name: "CleanMessageSearchIndex" }],
  );
  const unknownPairs = [
    { id: 136, name: "DropUnusedNodeAndTurnItemIndexes" },
    { id: 139, name: "GroupBoard" },
    { id: 137, name: "GroupBoard" },
  ];
  assert.deepStrictEqual(reconciledForkHistory(unknownPairs), unknownPairs);
});

it("keeps the current history", () => {
  const history = migrationManifest.map(([id, name]) => ({ id, name }));
  assert.strictEqual(reconciledForkHistory(history), history);
  assert.deepStrictEqual(checkMigrationHistory(history), {
    history,
    latest: 188,
    preview: false,
    fork: false,
  });
});

it("checks a fork history without its stale rows and without writing", () => {
  const upstream = migrationManifest
    .filter(([id]) => id <= 135)
    .map(([id, name]) => ({ id, name }));
  const recorded = [
    ...upstream,
    { id: 136, name: "GroupBoard" },
    { id: 137, name: "ThreadNotes" },
    { id: 138, name: "GroupParentIndex" },
  ];
  const snapshot = structuredClone(recorded);
  assert.deepStrictEqual(checkMigrationHistory(recorded), {
    history: upstream,
    latest: 135,
    preview: false,
    fork: true,
  });
  assert.deepStrictEqual(recorded, snapshot);
});

it("rejects names it does not know under ids it does", () => {
  const upstream = migrationManifest
    .filter(([id]) => id <= 135)
    .map(([id, name]) => ({ id, name }));
  assert.match(
    checkMigrationHistory([...upstream, { id: 136, name: "SomethingElse" }]).reason ?? "",
    /would skip 136_DropUnusedNodeAndTurnItemIndexes \(recorded: SomethingElse\)/,
  );
  assert.match(
    checkMigrationHistory([...upstream, { id: 139, name: "GroupBoard" }]).reason ?? "",
    /would skip 136_DropUnusedNodeAndTurnItemIndexes \(recorded: nothing\)/,
  );
  assert.match(
    checkMigrationHistory([...upstream, { id: 189, name: "FutureMigration" }]).reason ?? "",
    /does not support database migration 189_FutureMigration/,
  );
});

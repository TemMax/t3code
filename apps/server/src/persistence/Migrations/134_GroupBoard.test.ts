import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { reconciledForkHistory } from "../reconcileForkMigrations.ts";
import GroupBoard from "./134_GroupBoard.ts";
import ThreadNotes from "./135_ThreadNotes.ts";
import GroupParentIndex from "./136_GroupParentIndex.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const updatedAt = "2026-11-18T10:00:00.000Z";

layer("134_GroupBoard", (it) => {
  it.effect("creates the board table with one topic per title on each lead's board", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      const tables = sql`
        SELECT name FROM sqlite_master
        WHERE tbl_name = 'orchestration_v2_projection_board_topics'
        ORDER BY name
      `;
      assert.deepStrictEqual(yield* tables, []);

      yield* runMigrations({ toMigrationInclusive: 134 });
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

      const executed = (yield* runMigrations({ toMigrationInclusive: 134 })).map(
        ([id, name]) => `${id}_${name}`,
      );
      assert.equal(executed[0], firstUpstream);
      assert.equal(executed.at(-1), "134_GroupBoard");
      assert.equal(executed.length, 134 - recordedId + 1);
      assert.deepStrictEqual(
        yield* sql`SELECT topic_id FROM orchestration_v2_projection_board_topics`,
        [{ topic_id: "topic-1" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades a fork database that recorded the fork's migrations as 120, 121 and 122", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 119 });
    yield* GroupBoard;
    yield* ThreadNotes;
    yield* GroupParentIndex;
    yield* sql`
      INSERT INTO effect_sql_migrations (migration_id, name)
      VALUES (120, 'GroupBoard'), (121, 'ThreadNotes'), (122, 'GroupParentIndex')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_thread_notes (
        note_id, thread_id, created_at, delivered_run_id, payload_json
      ) VALUES ('note-1', 'thread-1', ${updatedAt}, NULL, '{}')
    `;

    const executed = (yield* runMigrations()).map(([id, name]) => `${id}_${name}`);
    assert.equal(executed[0], "120_PeerLinkReachabilityErrors");
    assert.deepStrictEqual(executed.slice(-3), [
      "134_GroupBoard",
      "135_ThreadNotes",
      "136_GroupParentIndex",
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id IN (120, 121, 122) ORDER BY migration_id`,
      [
        { migration_id: 120, name: "PeerLinkReachabilityErrors" },
        { migration_id: 121, name: "AgentFeedbackErrorCode" },
        { migration_id: 122, name: "WorkflowOpenedRunReceipts" },
      ],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT note_id FROM orchestration_v2_projection_thread_notes`,
      [{ note_id: "note-1" }],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("drops fork rows recorded as 131 to 133", () => {
  assert.deepStrictEqual(
    reconciledForkHistory([
      { id: 130, name: "CleanMessageSearchIndex" },
      { id: 131, name: "GroupBoard" },
      { id: 132, name: "ThreadNotes" },
      { id: 133, name: "GroupParentIndex" },
    ]),
    [{ id: 130, name: "CleanMessageSearchIndex" }],
  );
});

it("keeps upstream rows recorded as 131 to 133", () => {
  const history = [
    { id: 131, name: "WorkflowRunResultPreviews" },
    { id: 132, name: "DropCommandReceiptSequenceIndex" },
    { id: 133, name: "StripStoredToolOutputImageBytes" },
  ];
  assert.deepStrictEqual(reconciledForkHistory(history), history);
});

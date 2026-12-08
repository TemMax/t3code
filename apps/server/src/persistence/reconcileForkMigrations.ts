import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Earlier fork builds recorded the fork's migrations under ids upstream took later: GroupBoard as
// 97, 103, 116, 118, 120, then 131, ThreadNotes as 121, then 132, and GroupParentIndex as 122, then
// 133. Dropping those rows lets upstream's migrations run; the fork's are idempotent and rerun as
// 134, 135 and 136.
const FORK_MIGRATION_IDS: Record<string, ReadonlyArray<number>> = {
  GroupBoard: [97, 103, 116, 118, 120, 131],
  ThreadNotes: [121, 132],
  GroupParentIndex: [122, 133],
};

const isSupersededForkRow = (row: MigrationRow) =>
  FORK_MIGRATION_IDS[row.name]?.includes(row.id) === true;

export function reconciledForkHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  return history.filter((row) => !isSupersededForkRow(row));
}

export const reconcileForkMigrations = Effect.fn("reconcileForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  yield* sql`
    DELETE FROM effect_sql_migrations
    WHERE (migration_id IN (97, 103, 116, 118, 120, 131) AND name = 'GroupBoard')
       OR (migration_id IN (121, 132) AND name = 'ThreadNotes')
       OR (migration_id IN (122, 133) AND name = 'GroupParentIndex')
  `;
});

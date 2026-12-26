import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Earlier fork builds recorded the fork's migrations under ids upstream took later: GroupBoard as
// 97, 103, 116, 118, 120, 131, 134, 136, then 165, ThreadNotes as 121, 132, 135, 137, then 166, and
// GroupParentIndex as 122, 133, 136, 138, then 167. Dropping those exact pairs lets upstream's
// migrations run; the fork's are idempotent and rerun as 186, 187 and 188.
const SUPERSEDED_FORK_MIGRATIONS: ReadonlyArray<
  readonly [name: string, ids: ReadonlyArray<number>]
> = [
  ["GroupBoard", [97, 103, 116, 118, 120, 131, 134, 136, 165]],
  ["ThreadNotes", [121, 132, 135, 137, 166]],
  ["GroupParentIndex", [122, 133, 136, 138, 167]],
];

const SUPERSEDED_FORK_MIGRATION_IDS: ReadonlyMap<string, ReadonlySet<number>> = new Map(
  SUPERSEDED_FORK_MIGRATIONS.map(([name, ids]) => [name, new Set(ids)]),
);

const isSupersededForkRow = (row: MigrationRow) =>
  SUPERSEDED_FORK_MIGRATION_IDS.get(row.name)?.has(row.id) === true;

export function reconciledForkHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  if (!history.some(isSupersededForkRow)) return history;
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
    WHERE ${sql.or(
      SUPERSEDED_FORK_MIGRATIONS.map(
        ([name, ids]) => sql`(migration_id IN ${sql.in(ids)} AND name = ${name})`,
      ),
    )}
  `;
});

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem has no statfs.
import * as NodeFSP from "node:fs/promises";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import * as Migrator from "effect/sql/Migrator";

import * as ServerConfig from "../config.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "./Migrations.ts";
import { reconciledForkHistory } from "./reconcileForkMigrations.ts";

// This database's newest backup and the one before: a retry that cannot reuse the first keeps it.
const KEPT_BACKUPS = 2;
const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const GIB = 1024 ** 3;

type MigrationRow = { readonly id: number; readonly name: string };

interface DatabaseFacts {
  readonly history: ReadonlyArray<MigrationRow>;
  /** The last event of each log; events are only appended, so a changed head means new data. */
  readonly heads: string;
  readonly pageCount: number;
  readonly pageSize: number;
  readonly freelistCount: number;
}

const EVENT_LOGS = ["orchestration_v2_events", "orchestration_events"] as const;

const readFacts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('effect_sql_migrations', 'orchestration_v2_events', 'orchestration_events')
    `).map((row) => row.name),
  );
  const history = tables.has("effect_sql_migrations")
    ? (yield* sql<MigrationRow>`
        SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
      `).map(({ id, name }) => ({ id: Number(id), name: String(name) }))
    : [];
  const heads: Array<string> = [];
  for (const table of EVENT_LOGS) {
    if (!tables.has(table)) continue;
    const [last] = yield* sql.unsafe<{ readonly sequence: number; readonly event_id: string }>(
      `SELECT sequence, event_id FROM ${table} ORDER BY sequence DESC LIMIT 1`,
    );
    heads.push(`${table}:${last === undefined ? "" : `${last.sequence}:${last.event_id}`}`);
  }
  const [pages] = yield* sql<{
    readonly page_count: number;
    readonly page_size: number;
    readonly freelist_count: number;
  }>`SELECT page_count, page_size, freelist_count FROM pragma_page_count, pragma_page_size, pragma_freelist_count`;
  return {
    history,
    heads: heads.join(","),
    pageCount: Number(pages?.page_count ?? 0),
    pageSize: Number(pages?.page_size ?? 0),
    freelistCount: Number(pages?.freelist_count ?? 0),
  } satisfies DatabaseFacts;
});

// On a worker, so a slow disk does not stall the event loop.
const readFileFacts = (filename: string) =>
  readFacts.pipe(
    Effect.provide(NodeSqliteClient.layer({ filename, readonly: true, writerWorker: true })),
  );

const sameRows = (left: ReadonlyArray<MigrationRow>, right: ReadonlyArray<MigrationRow>) =>
  left.length === right.length &&
  left.every((row, index) => row.id === right[index]?.id && row.name === right[index]?.name);

const manifestNames = new Map<number, string>(migrationManifest);
const latestId = (history: ReadonlyArray<MigrationRow>) =>
  Math.max(0, ...history.map(({ id }) => id));

/**
 * The live history is a run of this build's migrations from the backup's that stopped partway.
 * An identical history proves nothing: tables outside the event logs may have changed since.
 */
function resumesFrom(backup: ReadonlyArray<MigrationRow>, live: ReadonlyArray<MigrationRow>) {
  if (sameRows(backup, live)) return false;
  const base = reconciledForkHistory(backup);
  if (!sameRows(base, live.slice(0, base.length))) return false;
  const latest = latestId(base);
  return live
    .slice(base.length)
    .every(({ id, name }) => id > latest && manifestNames.get(id) === name);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Only this database's own backups and copies in progress: the folder may hold other files. */
const backupNames = (base: string) => {
  const backup = `${escapeRegExp(base)}-before-(\\d+)-from-(\\d+)-(\\d{8}T\\d{9}Z)(?:-(\\d+))?\\.sqlite`;
  return {
    backup: new RegExp(`^${backup}$`),
    staging: new RegExp(`^\\.${backup}\\.(\\d+)\\.partial$`),
  };
};

const sqliteCode = (cause: unknown): number | undefined => {
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (Predicate.isObject(current) && !seen.has(current)) {
    seen.add(current);
    if (typeof current.errcode === "number") return current.errcode & 0xff;
    current = current.cause;
  }
  return undefined;
};

const describeFailure = (cause: unknown): string => {
  // SQLITE_FULL
  if (sqliteCode(cause) === 13) return "the disk is full.";
  if (Predicate.isObject(cause) && typeof cause.message === "string") return cause.message;
  return String(cause);
};

/**
 * Save a consistent copy of the database, WAL included, before this build first changes its schema
 * or migration history, so the release that wrote it can still open it. Runs on the migrating
 * connection under the server ownership lock, before any write.
 */
export const backupBeforeMigrations = Effect.fn("backupBeforeMigrations")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const directory = path.join(path.dirname(dbPath), ServerConfig.MIGRATION_BACKUP_DIRECTORY);
  const failed = (
    reason: string,
    hint = "Check that T3 Code can write there and that the disk has space, then start T3 Code again.",
  ) =>
    new Migrator.MigrationError({
      kind: "Failed",
      message: `T3 Code did not upgrade the database at ${dbPath}, because it could not first save a backup to ${directory}: ${reason} The database was not changed. ${hint} The upgrade runs once the backup succeeds.`,
    });

  return yield* Effect.gen(function* () {
    const live = yield* readFacts;
    if (live.history.length === 0) return;
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    // A link could send the copy elsewhere, and a folder made earlier may be open to others.
    const info = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(directory),
      catch: (cause) => failed(describeFailure(cause)),
    });
    if (!info.isDirectory()) {
      return yield* failed(
        "it is a link or a file, not a folder.",
        "Move it aside, then start T3 Code again.",
      );
    }
    if ((info.mode & 0o077) !== 0) {
      yield* fs.chmod(directory, 0o700);
    }

    const base = path.basename(dbPath, path.extname(dbPath));
    const names = backupNames(base);
    const entries = yield* fs.readDirectory(directory);
    for (const entry of entries) {
      const staging = names.staging.exec(entry);
      if (staging === null) continue;
      const pid = Number(staging[5]);
      // Server ownership keeps other processes out; a live PID here was reused.
      if (pid !== process.pid && isProcessAlive(pid)) continue;
      yield* fs.remove(path.join(directory, entry), { force: true }).pipe(Effect.ignore);
    }
    const backups = entries
      .flatMap((entry) => {
        const match = names.backup.exec(entry);
        if (match === null) return [];
        const [, target = "", from = "", stamp = "", copy = "0"] = match;
        return [{ entry, target: Number(target), from: Number(from), stamp, copy: Number(copy) }];
      })
      .toSorted((left, right) => right.stamp.localeCompare(left.stamp) || right.copy - left.copy);

    // A stopped upgrade to this build resumes here; its first backup holds the data from before it.
    for (const backup of backups
      .filter(({ target }) => target === BUILD_MIGRATION_HEAD)
      .slice(0, KEPT_BACKUPS)) {
      const file = path.join(directory, backup.entry);
      const facts = yield* readFileFacts(file).pipe(Effect.option);
      if (facts._tag === "None") continue;
      const size = yield* fs.stat(file).pipe(
        Effect.map((info) => Number(info.size)),
        Effect.orElseSucceed(() => -1),
      );
      if (
        size === facts.value.pageCount * facts.value.pageSize &&
        backup.from === latestId(facts.value.history) &&
        facts.value.heads === live.heads &&
        resumesFrom(facts.value.history, live.history)
      ) {
        yield* Effect.log("Database backup from before this upgrade is already saved").pipe(
          Effect.annotateLogs({ backup: file }),
        );
        return;
      }
    }

    const needed =
      (live.pageCount - live.freelistCount) * live.pageSize * 1.05 + SPACE_MARGIN_BYTES;
    const free = yield* Effect.promise(() =>
      NodeFSP.statfs(directory).then(
        (stats) => stats.bavail * stats.bsize,
        () => undefined,
      ),
    );
    if (free !== undefined && free < needed) {
      return yield* failed(
        `${(needed / GIB).toFixed(1)} GB is needed and ${(free / GIB).toFixed(1)} GB is free.`,
        "Free up disk space there, then start T3 Code again.",
      );
    }

    const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[-:.]/g, "");
    const prefix = `${base}-before-${BUILD_MIGRATION_HEAD}-from-${latestId(live.history)}-${stamp}`;
    let name = `${prefix}.sqlite`;
    // Two upgrades in the same millisecond, or a clock set back, must not replace a backup.
    for (let copy = 1; entries.includes(name); copy++) name = `${prefix}-${copy}.sqlite`;
    const target = path.join(directory, name);
    const staging = path.join(directory, `.${name}.${process.pid}.partial`);
    yield* Effect.gen(function* () {
      // Private from the start, and never through a link: SQLite copies into an empty file.
      yield* fs.writeFile(staging, new Uint8Array(), { flag: "wx", mode: 0o600 });
      // A transactional copy through the migrating connection: it reads committed WAL frames
      // without a checkpoint, and nothing else can write meanwhile.
      yield* sql`VACUUM INTO ${staging}`;
      const copy = yield* readFileFacts(staging);
      const size = Number((yield* fs.stat(staging)).size);
      if (
        size !== copy.pageCount * copy.pageSize ||
        copy.heads !== live.heads ||
        !sameRows(copy.history, live.history)
      ) {
        return yield* failed("the copy does not match the database.");
      }
      yield* Effect.scoped(Effect.flatMap(fs.open(staging, { flag: "r+" }), (file) => file.sync));
      yield* fs.rename(staging, target);
      // Makes the rename durable; Windows cannot open a directory for this.
      yield* Effect.scoped(
        Effect.flatMap(fs.open(directory, { flag: "r" }), (file) => file.sync),
      ).pipe(Effect.ignore);
    }).pipe(Effect.onError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)));
    yield* Effect.log("Saved a database backup before upgrading the schema").pipe(
      Effect.annotateLogs({ backup: target }),
    );
    for (const { entry } of backups.slice(KEPT_BACKUPS - 1)) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        yield* fs
          .remove(path.join(directory, `${entry}${suffix}`), { force: true })
          .pipe(Effect.ignore);
      }
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof Migrator.MigrationError ? cause : failed(describeFailure(cause)),
    ),
  );
});

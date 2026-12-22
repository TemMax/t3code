// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem has no lstat.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite } from "../noCopyOnWrite.ts";
import { filesystemBackupSpaceProbe, runCp, type BackupSpaceProbe } from "../serviceLauncher.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "./Migrations.ts";
import { reconciledForkHistory } from "./reconcileForkMigrations.ts";

// After an upgrade that stopped partway: a retry that cannot reuse the first backup keeps it too.
const KEPT_BACKUPS = 2;
const BACKUP_LIFETIME = Duration.days(7);
// Cloning takes well under a second, except for a badly fragmented file on btrfs.
const BACKUP_TIMEOUT = Duration.seconds(30);
const GIB = 1024 ** 3;

export const BackupFiles = Context.Reference<
  BackupSpaceProbe & {
    /** False when the file could not be cloned. */
    readonly clone: (source: string, target: string, signal: AbortSignal) => Promise<boolean>;
  }
>("t3/persistence/migrationBackup/BackupFiles", {
  defaultValue: () => ({
    ...filesystemBackupSpaceProbe,
    // A child process: closing any descriptor this process opens on the database drops its
    // POSIX locks.
    clone: (source, target, signal) =>
      runCp(
        [
          HostProcess.Platform.defaultValue() === "darwin" ? "-c" : "--reflink=always",
          source,
          target,
        ],
        signal,
      ),
  }),
});

type MigrationRow = { readonly id: number; readonly name: string };

interface DatabaseFacts {
  readonly history: ReadonlyArray<MigrationRow>;
  /** The last event of each log; events are only appended, so a changed head means new data. */
  readonly heads: string;
  readonly pageCount: number;
  readonly pageSize: number;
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
  }>`SELECT page_count, page_size FROM pragma_page_count, pragma_page_size`;
  return {
    history,
    heads: heads.join(","),
    pageCount: Number(pages?.page_count ?? 0),
    pageSize: Number(pages?.page_size ?? 0),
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
    staging: new RegExp(`^\\.${backup}\\.(\\d+)\\.partial(?:-wal|-shm|-journal)?$`),
  };
};

/** Newest first. */
const ownBackups = (base: string, entries: ReadonlyArray<string>) => {
  const names = backupNames(base);
  return entries
    .flatMap((entry) => {
      const match = names.backup.exec(entry);
      if (match === null) return [];
      const [, target = "", from = "", stamp = "", copy = "0"] = match;
      return [{ entry, target: Number(target), from: Number(from), stamp, copy: Number(copy) }];
    })
    .toSorted((left, right) => right.stamp.localeCompare(left.stamp) || right.copy - left.copy);
};

const formatStamp = (time: DateTime.DateTime) => DateTime.formatIso(time).replace(/[-:.]/g, "");

const removeDatabase = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    yield* fs.remove(`${file}${suffix}`, { force: true }).pipe(Effect.ignore);
  }
});

/** For a running server: its database is upgraded, and going back would lose the days since. */
export const removeExpiredBackups = Effect.fn("removeExpiredBackups")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(path.dirname(dbPath), ServerConfig.MIGRATION_BACKUP_DIRECTORY);
  const entries = yield* fs
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const oldest = formatStamp(DateTime.subtractDuration(yield* DateTime.now, BACKUP_LIFETIME));
  for (const { entry, stamp } of ownBackups(path.basename(dbPath, path.extname(dbPath)), entries)) {
    if (stamp < oldest) yield* removeDatabase(path.join(directory, entry));
  }
});

/** Undefined when there is nothing to save or the disk cannot clone it. */
const saveBackup = Effect.fnUntraced(function* (dbPath: string, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const files = yield* BackupFiles;
  const live = yield* readFacts;
  if (live.history.length === 0) return;
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  // A link could send the copy elsewhere, and a folder made earlier may be open to others.
  const info = yield* Effect.promise(() => NodeFSP.lstat(directory));
  if (!info.isDirectory()) return;
  if ((info.mode & 0o077) !== 0) {
    yield* fs.chmod(directory, 0o700);
  }

  const base = path.basename(dbPath, path.extname(dbPath));
  const names = backupNames(base);
  const entries = yield* fs.readDirectory(directory);
  for (const entry of entries) {
    // Server ownership keeps other processes out, so nothing is still writing these.
    if (!names.staging.test(entry)) continue;
    yield* fs.remove(path.join(directory, entry), { force: true }).pipe(Effect.ignore);
  }
  const backups = ownBackups(base, entries);

  // A clone keeps every page the upgrade rewrites: a sixth of a 12 GB database when measured.
  const headroom = Math.max(GIB, live.pageCount * live.pageSize * 0.25);
  if ((yield* Effect.promise(() => files.readFreeBytes(directory))) <= headroom) {
    // The space matters more, also after an upgrade that a full disk stopped.
    for (const { entry } of backups) yield* removeDatabase(path.join(directory, entry));
    return;
  }

  // A stopped upgrade to this build resumes here; its first backup holds the data from before it.
  for (const backup of backups
    .filter(({ target }) => target === BUILD_MIGRATION_HEAD)
    .slice(0, KEPT_BACKUPS)) {
    const file = path.join(directory, backup.entry);
    const facts = yield* readFileFacts(file).pipe(Effect.option);
    if (
      facts._tag === "Some" &&
      backup.from === latestId(facts.value.history) &&
      facts.value.heads === live.heads &&
      resumesFrom(facts.value.history, live.history)
    ) {
      return file;
    }
  }

  // SQLite keeps -wal beside the resolved file, not beside a symlink to it.
  const source = yield* fs.realPath(dbPath);
  const canClone = yield* Effect.promise(async () => {
    // Btrfs refuses reflinks between No_COW and copy-on-write files.
    if (await isNoCopyOnWrite(source)) await markNoCopyOnWrite(directory);
    if (!(await files.canClone(source, directory))) return false;
    const metadata = await files.readCloneMetadataSpace(source, directory);
    return metadata === undefined || metadata.free >= metadata.needed;
  });
  if (!canClone) return;

  const stamp = formatStamp(yield* DateTime.now);
  const prefix = `${base}-before-${BUILD_MIGRATION_HEAD}-from-${latestId(live.history)}-${stamp}`;
  let name = `${prefix}.sqlite`;
  // Two upgrades in the same millisecond, or a clock set back, must not replace a backup.
  for (let copy = 1; entries.includes(name); copy++) name = `${prefix}-${copy}.sqlite`;
  const target = path.join(directory, name);
  const staging = path.join(directory, `.${name}.${process.pid}.partial`);
  const saved = yield* Effect.gen(function* () {
    // A write transaction keeps other processes from resetting the WAL between the two files.
    const cloned = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT count(*) FROM sqlite_schema`;
        for (const suffix of ["", "-wal"]) {
          if (suffix !== "" && !(yield* fs.exists(`${source}${suffix}`))) continue;
          const done = yield* Effect.promise((signal) =>
            files.clone(`${source}${suffix}`, `${staging}${suffix}`, signal),
          );
          if (!done) return false;
          yield* fs.chmod(`${staging}${suffix}`, 0o600);
        }
        return true;
      }),
    );
    if (!cloned) return false;
    // Folds the WAL in, so the backup is one file.
    yield* Effect.flatMap(SqlClient.SqlClient, (copy) => copy`PRAGMA journal_mode = DELETE`).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: staging, writerWorker: true })),
    );
    const copy = yield* readFileFacts(staging);
    if (
      (yield* fs.exists(`${staging}-wal`)) ||
      Number((yield* fs.stat(staging)).size) !== copy.pageCount * copy.pageSize ||
      copy.heads !== live.heads ||
      !sameRows(copy.history, live.history)
    ) {
      return false;
    }
    yield* Effect.scoped(Effect.flatMap(fs.open(staging, { flag: "r+" }), (file) => file.sync));
    yield* fs.rename(staging, target);
    return true;
  }).pipe(Effect.ensuring(removeDatabase(staging)));
  if (!saved) return;

  // Backups of upgrades that finished are replaced by this one. Of the others, the earliest
  // schema is the one an older release can open.
  const interrupted = backups
    .filter(({ target }) => target > latestId(live.history))
    .toSorted((left, right) => left.from - right.from);
  const kept = new Set(interrupted.slice(0, KEPT_BACKUPS - 1));
  for (const backup of backups) {
    if (!kept.has(backup)) yield* removeDatabase(path.join(directory, backup.entry));
  }
  return target;
});

/**
 * Keep a clone of the database from before this build first changes its schema or migration
 * history, so the release that wrote it can still open it. It is an extra: the upgrade never waits
 * for a full copy and goes on without one. Runs on the migrating connection under the server
 * ownership lock, before any write.
 */
export const backupBeforeMigrations = Effect.fn("backupBeforeMigrations")(function* (
  dbPath: string,
) {
  const path = yield* Path.Path;
  const directory = path.join(path.dirname(dbPath), ServerConfig.MIGRATION_BACKUP_DIRECTORY);
  yield* saveBackup(dbPath, directory).pipe(
    Effect.timeout(BACKUP_TIMEOUT),
    Effect.flatMap((backup) =>
      Effect.log(
        backup === undefined
          ? "Upgrading the database without a backup"
          : "A backup from before this database upgrade is saved",
      ).pipe(Effect.annotateLogs(backup === undefined ? { directory } : { backup })),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.logWarning("Upgrading the database without a backup", { cause }),
    ),
  );
});

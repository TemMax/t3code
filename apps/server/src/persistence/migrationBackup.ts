// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem has no lstat.
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import * as Migrator from "effect/sql/Migrator";

import {
  decodeServiceLauncherContext,
  SERVICE_LAUNCHER_CONTEXT_ENV,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite } from "../noCopyOnWrite.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import {
  databaseBackupDir,
  filesystemBackupSpaceProbe,
  runCp,
  type BackupSpaceProbe,
} from "../serviceLauncher.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "./Migrations.ts";
import { reconciledForkHistory } from "./reconcileForkMigrations.ts";

// After an upgrade that stopped partway: a retry that cannot reuse the first backup keeps it too.
const KEPT_BACKUPS = 2;
const BACKUP_LIFETIME = Duration.days(7);
const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const GIB = 1024 ** 3;

export const BackupProbe = Context.Reference<Pick<BackupSpaceProbe, "canClone" | "readFreeBytes">>(
  "t3/persistence/migrationBackup/BackupProbe",
  { defaultValue: () => filesystemBackupSpaceProbe },
);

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

/**
 * Clones the files where the filesystem can: that takes no time, and space only for pages that
 * change later. `cp` runs as a child process, because closing any descriptor this process opens
 * on the database drops its POSIX locks.
 */
const cloneDatabase = Effect.fnUntraced(function* (dbPath: string, staging: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const probe = yield* BackupProbe;
  const directory = path.dirname(staging);
  // SQLite keeps -wal beside the resolved file, not beside a symlink to it.
  const source = yield* fs.realPath(dbPath);
  const canClone = yield* Effect.promise(async () => {
    // Btrfs refuses reflinks between No_COW and copy-on-write files.
    if (await isNoCopyOnWrite(source)) await markNoCopyOnWrite(directory);
    return probe.canClone(source, directory).catch(() => false);
  });
  if (!canClone) return false;
  const flag = (yield* HostProcess.Platform) === "darwin" ? "-c" : "--reflink=always";
  // A write transaction keeps other processes from resetting the WAL between the two files.
  const cloned = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT count(*) FROM sqlite_schema`;
      for (const suffix of ["", "-wal"]) {
        if (suffix !== "" && !(yield* fs.exists(`${source}${suffix}`))) continue;
        const copied = yield* Effect.promise((signal) =>
          runCp([flag, `${source}${suffix}`, `${staging}${suffix}`], signal),
        );
        if (!copied) return false;
        yield* fs.chmod(`${staging}${suffix}`, 0o600);
      }
      return true;
    }),
  );
  if (!cloned) return false;
  // Folds the WAL in, so the backup is one file.
  const [mode] = yield* Effect.flatMap(
    SqlClient.SqlClient,
    (copy) => copy<{ readonly journal_mode: string }>`PRAGMA journal_mode = DELETE`,
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: staging, writerWorker: true })));
  return mode?.journal_mode === "delete";
});

/** The service launcher restores its own copy when an update's first start fails. */
const launcherHoldsCopy = Effect.fnUntraced(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const context = environment[SERVICE_LAUNCHER_CONTEXT_ENV];
  const baseDir = environment["T3CODE_HOME"];
  if (context === undefined || baseDir === undefined) return false;
  const update = decodeServiceLauncherContext(context)?.update;
  if (update?.status !== "pending") return false;
  const [own, copied] = yield* Effect.all([fs.realPath(dbPath), fs.realPath(update.dbPath)]);
  return own === copied && (yield* fs.exists(databaseBackupDir(baseDir, update.id)));
});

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
  const probe = yield* BackupProbe;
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
    const backups = ownBackups(base, entries);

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

    // The upgrades these were saved for finished, so the new backup replaces them.
    const superseded = backups.filter(({ target }) => target <= latestId(live.history));
    const interrupted = backups.filter(({ target }) => target > latestId(live.history));
    const removeBackups = (removed: typeof backups) =>
      Effect.forEach(removed, ({ entry }) => removeDatabase(path.join(directory, entry)), {
        discard: true,
      });

    const stamp = formatStamp(yield* DateTime.now);
    const prefix = `${base}-before-${BUILD_MIGRATION_HEAD}-from-${latestId(live.history)}-${stamp}`;
    let name = `${prefix}.sqlite`;
    // Two upgrades in the same millisecond, or a clock set back, must not replace a backup.
    for (let copy = 1; entries.includes(name); copy++) name = `${prefix}-${copy}.sqlite`;
    const target = path.join(directory, name);
    const staging = path.join(directory, `.${name}.${process.pid}.partial`);
    const matchesLive = Effect.gen(function* () {
      const copy = yield* readFileFacts(staging);
      const size = Number((yield* fs.stat(staging)).size);
      return (
        size === copy.pageCount * copy.pageSize &&
        copy.heads === live.heads &&
        sameRows(copy.history, live.history)
      );
    });

    /** False when the service launcher's copy has to do. */
    const copyInFull = Effect.gen(function* () {
      const bytes = (live.pageCount - live.freelistCount) * live.pageSize;
      const extra = yield* launcherHoldsCopy(dbPath).pipe(Effect.orElseSucceed(() => false));
      // An extra copy must not take the space the update itself still needs.
      const headroom = extra ? Math.max(GIB, bytes * 0.1) : 0;
      const needed = bytes * 1.05 + SPACE_MARGIN_BYTES + headroom;
      const readFree = Effect.promise(() => probe.readFreeBytes(directory).catch(() => undefined));
      let free = yield* readFree;
      if (free !== undefined && free < needed && superseded.length > 0) {
        // At most this much: a cloned backup shares pages with the database.
        const sizes = yield* Effect.forEach(superseded, ({ entry }) =>
          fs.stat(path.join(directory, entry)).pipe(
            Effect.map((info) => Number(info.size)),
            Effect.orElseSucceed(() => 0),
          ),
        );
        if (free + sizes.reduce((total, size) => total + size, 0) >= needed) {
          yield* removeBackups(superseded);
          free = yield* readFree;
        }
      }
      if (free !== undefined && free < needed) {
        if (extra) return false;
        return yield* failed(
          `${(needed / GIB).toFixed(1)} GB is needed and ${(free / GIB).toFixed(1)} GB is free.`,
          "Free up disk space there, then start T3 Code again.",
        );
      }
      // Private from the start, and never through a link: SQLite copies into an empty file.
      yield* fs.writeFile(staging, new Uint8Array(), { flag: "wx", mode: 0o600 });
      // A transactional copy through the migrating connection: it reads committed WAL frames
      // without a checkpoint, and nothing else can write meanwhile.
      yield* sql`VACUUM INTO ${staging}`;
      if (!(yield* matchesLive)) return yield* failed("the copy does not match the database.");
      return true;
    });

    yield* Effect.gen(function* () {
      const cloned = yield* cloneDatabase(dbPath, staging).pipe(
        Effect.flatMap((done) => (done ? matchesLive : Effect.succeed(false))),
        Effect.catch((cause) =>
          Effect.logWarning("Could not clone the database, copying it in full", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (!cloned) {
        yield* removeDatabase(staging);
        if (!(yield* copyInFull)) {
          yield* Effect.logWarning(
            "No space for a database backup; the service launcher holds one until this update succeeds",
          );
          return;
        }
      }
      yield* Effect.scoped(Effect.flatMap(fs.open(staging, { flag: "r+" }), (file) => file.sync));
      yield* fs.rename(staging, target);
      // Makes the rename durable; Windows cannot open a directory for this.
      yield* Effect.scoped(
        Effect.flatMap(fs.open(directory, { flag: "r" }), (file) => file.sync),
      ).pipe(Effect.ignore);
      yield* Effect.log("Saved a database backup before upgrading the schema").pipe(
        Effect.annotateLogs({ backup: target, cloned }),
      );
      yield* removeBackups([...superseded, ...interrupted.slice(KEPT_BACKUPS - 1)]);
    }).pipe(Effect.onError(() => removeDatabase(staging)));
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof Migrator.MigrationError ? cause : failed(describeFailure(cause)),
    ),
  );
});

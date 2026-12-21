import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkDatabaseFile,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import GroupBoard from "./Migrations/165_GroupBoard.ts";
import ThreadNotes from "./Migrations/166_ThreadNotes.ts";
import GroupParentIndex from "./Migrations/167_GroupParentIndex.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import { databaseBackupDir } from "../serviceLauncher.ts";
import { databaseMigrationHead } from "./databaseMigrationHead.ts";
import { BackupProbe, removeExpiredBackups } from "./migrationBackup.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const makeRecordingSqliteClientLayer = () => {
  const opened: Array<NodeSqliteClient.SqliteClientConfig> = [];
  const layer = Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) => {
    opened.push(config);
    return NodeSqliteClient.layer(config);
  });
  return { opened, layer };
};

it.effect("upgrades an existing database on a read-write worker connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-upgrade-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const recorded = makeRecordingSqliteClientLayer();

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, recorded.layer)),
        ),
      ),
    );
    expect(recorded.opened).toContainEqual(
      expect.objectContaining({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
      }),
    );
    expect(
      recorded.opened.some(
        (config) => config.filename === dbPath && config.writerWorker === true && !config.readonly,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const recorded = makeRecordingSqliteClientLayer();
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig.pipe(Layer.provide(recorded.layer))),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(recorded.opened).toContainEqual(
        expect.objectContaining({ filename: dbPath, readonly: true }),
      );
      expect(recorded.opened.some((config) => !config.readonly)).toBe(false);
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});

const updatedAt = "2026-11-18T10:00:00.000Z";

// fork.11 recorded upstream through 135, then the fork's three migrations as 136 to 138.
const fork11History: ReadonlyArray<readonly [number, string]> = [
  ...migrationManifest.filter(([id]) => id <= 135),
  [136, "GroupBoard"],
  [137, "ThreadNotes"],
  [138, "GroupParentIndex"],
];

const insertTopic = (topicId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_board_topics (
        topic_id, lead_thread_id, title_key, order_key, updated_at, payload_json
      ) VALUES (${topicId}, 'lead-1', ${topicId}, ${updatedAt}, ${updatedAt}, '{"body":"kept"}')
    `;
  });

// A fork.11 database with a board topic, a note and an event, and one more topic committed
// only to the WAL, as a running fork.11 leaves it.
const seedFork11Database = (
  setup: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> = Effect.void,
) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      yield* GroupBoard;
      yield* ThreadNotes;
      yield* GroupParentIndex;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (136, 'GroupBoard'), (137, 'ThreadNotes'), (138, 'GroupParentIndex')
      `;
      yield* insertTopic("topic-1");
      yield* sql`
        INSERT INTO orchestration_v2_projection_thread_notes (
          note_id, thread_id, created_at, delivered_run_id, payload_json
        ) VALUES ('note-1', 'thread-1', ${updatedAt}, NULL, '{"text":"kept"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
        VALUES ('event-1', 'thread-1', 'thread.created', ${updatedAt}, '{}')
      `;
      yield* setup;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    // Closing the last connection checkpoints the WAL, so save the files before that.
    const { main, wal } = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      const main = yield* fs.readFile(dbPath);
      yield* insertTopic("topic-wal");
      return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    yield* fs.writeFile(dbPath, main);
    yield* fs.writeFile(`${dbPath}-wal`, wal);
  });

const readDatabase = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
    `;
    const topics = yield* sql<{ readonly topic_id: string }>`
      SELECT topic_id FROM orchestration_v2_projection_board_topics ORDER BY topic_id
    `;
    const notes = yield* sql<{ readonly note_id: string }>`
      SELECT note_id FROM orchestration_v2_projection_thread_notes
    `;
    return {
      history: history.map((row) => [row.migration_id, row.name] as const) as ReadonlyArray<
        readonly [number, string]
      >,
      topics: topics.map((row) => row.topic_id),
      notes: notes.map((row) => row.note_id),
    };
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));

const listBackups = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(path.dirname(dbPath), ServerConfig.MIGRATION_BACKUP_DIRECTORY);
  if (!(yield* fs.exists(directory))) return [];
  return (yield* fs.readDirectory(directory)).toSorted().map((name) => path.join(directory, name));
});

const backupDirectory = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(path.dirname(dbPath), ServerConfig.MIGRATION_BACKUP_DIRECTORY);
});

const ownBackupName = (target: number, from: number, stamp: string) =>
  `statev2-before-${target}-from-${from}-${stamp}.sqlite`;

const copyDatabase = (source: string, destination: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`VACUUM INTO ${destination}`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));

const startServerDatabase = Effect.void.pipe(Effect.provide(SqlitePersistence.layerConfig));

/** Each reading of the free space takes the next value and stays on the last. */
const withoutCloning = (...freeBytes: ReadonlyArray<number>) => {
  let reads = 0;
  return Effect.provideService(BackupProbe, {
    canClone: () => Promise.resolve(false),
    readFreeBytes: () => Promise.resolve(freeBytes[Math.min(reads++, freeBytes.length - 1)]!),
  });
};

const layerBackupHome = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-backup-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("backup before migrations", (it) => {
  // "cloned" copies in full where the test's filesystem cannot clone.
  it.effect.each(["cloned", "in full"])("backs up a fork.11 database and its WAL (%s)", (copied) =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      yield* seedFork11Database();

      // The read-only preflight and the open check change nothing and save nothing.
      assert.equal(databaseMigrationHead(dbPath), BUILD_MIGRATION_HEAD);
      yield* checkDatabaseFile(dbPath);
      assert.deepStrictEqual(yield* listBackups, []);

      yield* startServerDatabase;
      const live = yield* readDatabase(dbPath);
      assert.deepStrictEqual(live.history, migrationManifest);
      assert.deepStrictEqual(live.topics, ["topic-1", "topic-wal"]);
      assert.deepStrictEqual(live.notes, ["note-1"]);

      const backups = yield* listBackups;
      assert.equal(backups.length, 1);
      const backup = backups[0]!;
      assert.match(
        path.basename(backup),
        new RegExp(`^statev2-before-${BUILD_MIGRATION_HEAD}-from-138-\\d{8}T\\d{9}Z\\.sqlite$`),
      );
      // The file fork.11 wrote, WAL frames included, so fork.11 opens it as its own.
      const saved = yield* readDatabase(backup);
      assert.deepStrictEqual(saved.history, fork11History);
      assert.deepStrictEqual(saved.topics, ["topic-1", "topic-wal"]);
      assert.deepStrictEqual(saved.notes, ["note-1"]);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
        assert.deepStrictEqual(yield* sql`PRAGMA journal_mode`, [{ journal_mode: "delete" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: backup, readonly: true })));

      // A restart on the current schema neither copies nor prunes.
      yield* startServerDatabase;
      assert.deepStrictEqual(yield* listBackups, backups);
    }).pipe(
      copied === "cloned" ? (effect) => effect : withoutCloning(Number.MAX_SAFE_INTEGER),
      Effect.provide(layerBackupHome),
    ),
  );

  it.effect("removes a finished upgrade's backup early only when the new one then fits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedFork11Database();
      const directory = yield* backupDirectory;
      yield* fs.makeDirectory(directory);
      const finished = path.join(directory, ownBackupName(138, 135, "20261201T000000000Z"));
      yield* fs.writeFileString(finished, "saved before the upgrade to 138");
      yield* startServerDatabase.pipe(withoutCloning(0), Effect.flip);
      assert.deepStrictEqual(yield* listBackups, [finished]);

      yield* fs.truncate(finished, 512 * 1024 * 1024);
      yield* startServerDatabase.pipe(withoutCloning(0, Number.MAX_SAFE_INTEGER));
      const [backup, ...others] = yield* listBackups;
      assert.deepStrictEqual(others, []);
      assert.deepStrictEqual((yield* readDatabase(backup!)).history, fork11History);
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("needs space for a full copy unless the service launcher holds one", () =>
    Effect.gen(function* () {
      const { dbPath, baseDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* seedFork11Database();

      const refused = yield* startServerDatabase.pipe(withoutCloning(0), Effect.flip);
      assert.include(refused.message, "0.0 GB is free.");
      assert.deepStrictEqual((yield* readDatabase(dbPath)).history, fork11History);
      assert.deepStrictEqual(yield* listBackups, []);

      // The launcher's copy covers an update's first start, so that start does not need its own.
      const update = {
        id: "update-1",
        fromVersion: "0.1.16",
        targetVersion: "0.1.17",
        dbPath,
        status: "pending",
      };
      yield* fs.makeDirectory(databaseBackupDir(baseDir, update.id), { recursive: true });
      yield* startServerDatabase.pipe(
        withoutCloning(0),
        Effect.provideService(HostProcess.Environment, {
          T3CODE_HOME: baseDir,
          [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
            protocol: 4,
            childVersion: update.targetVersion,
            update,
          }),
        }),
      );
      assert.deepStrictEqual((yield* readDatabase(dbPath)).history, migrationManifest);
      assert.deepStrictEqual(yield* listBackups, []);
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("removes a backup a week after its upgrade", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* seedFork11Database();
      yield* startServerDatabase;
      const backups = yield* listBackups;
      assert.equal(backups.length, 1);
      yield* TestClock.adjust("7 days");
      yield* removeExpiredBackups(dbPath);
      assert.deepStrictEqual(yield* listBackups, backups);
      yield* TestClock.adjust("1 second");
      yield* removeExpiredBackups(dbPath);
      assert.deepStrictEqual(yield* listBackups, []);
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("keeps the first backup when a stopped upgrade resumes from the CLI", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      // Migration 150 creates an index under this name, so the upgrade stops after 149.
      yield* seedFork11Database(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads_active_group_idx (id TEXT)`;
        }),
      );
      const stopped = yield* startServerDatabase.pipe(Effect.flip);
      assert.include(stopped.message, "150_ActiveThreadGroupIndex");
      assert.equal(yield* latestRecordedMigrationId, 149);
      const backups = yield* listBackups;
      assert.equal(backups.length, 1);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE orchestration_v2_projection_threads_active_group_idx`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));

      const live = yield* readDatabase(dbPath);
      assert.deepStrictEqual(live.history, migrationManifest);
      assert.deepStrictEqual(live.topics, ["topic-1", "topic-wal"]);
      assert.deepStrictEqual(yield* listBackups, backups);
      assert.deepStrictEqual((yield* readDatabase(backups[0]!)).history, fork11History);
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect.skipIf(process.getuid?.() === 0)("does not migrate until the backup is written", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedFork11Database();
      const directory = path.join(path.dirname(dbPath), ServerConfig.MIGRATION_BACKUP_DIRECTORY);
      yield* fs.makeDirectory(directory, { mode: 0o500 });

      const refused = yield* startServerDatabase.pipe(Effect.flip);
      assert.include(refused.message, "could not first save a backup");
      assert.include(refused.message, "The database was not changed.");
      yield* fs.chmod(directory, 0o700);
      assert.deepStrictEqual(yield* listBackups, []);
      const unchanged = yield* readDatabase(dbPath);
      assert.deepStrictEqual(unchanged.history, fork11History);
      assert.deepStrictEqual(unchanged.topics, ["topic-1", "topic-wal"]);

      yield* startServerDatabase;
      assert.deepStrictEqual((yield* readDatabase(dbPath)).history, migrationManifest);
      assert.equal((yield* listBackups).length, 1);
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("saves a new backup past stale or damaged ones and touches only its own files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedFork11Database();
      const directory = yield* backupDirectory;
      yield* fs.makeDirectory(directory, { mode: 0o755 });
      const named = (stamp: string) =>
        path.join(directory, ownBackupName(BUILD_MIGRATION_HEAD, 138, stamp));
      yield* fs.writeFileString(named("20250101T000000000Z"), "not a database");
      yield* fs.writeFileString(named("20260101T000000000Z"), "not a database");
      // Left by a process that stopped mid-copy; no process has this PID.
      yield* fs.writeFileString(
        path.join(directory, `.${path.basename(named("20260103T000000000Z"))}.4194303.partial`),
        "partial copy",
      );
      // The same history, but another database: its event log does not end where this one's does.
      const stale = named("20260102T000000000Z");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)`;
        for (const [id, name] of fork11History) {
          yield* sql`INSERT INTO effect_sql_migrations VALUES (${id}, ${name})`;
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: stale })));
      // Another database's backup and copies in progress, and files that only look like ours.
      const foreign = [
        `other-before-${BUILD_MIGRATION_HEAD}-from-138-20240101T000000000Z.sqlite`,
        `.other-before-${BUILD_MIGRATION_HEAD}-from-138-20240101T000000000Z.sqlite.4194303.partial`,
        ".notes.txt.4194303.partial",
        `${path.basename(named("20240101T000000000Z"))}.bak`,
      ];
      for (const entry of foreign) {
        yield* fs.writeFileString(path.join(directory, entry), "not ours");
      }

      yield* TestClock.setTime(Date.parse("2026-12-21T10:00:00.000Z"));
      yield* startServerDatabase;
      const backups = (yield* listBackups).filter((file) =>
        /^statev2-.*\.sqlite$/.test(path.basename(file)),
      );
      assert.equal(backups.length, 2);
      assert.equal(backups[0], stale);
      const saved = yield* readDatabase(backups[1]!);
      assert.deepStrictEqual(saved.history, fork11History);
      assert.deepStrictEqual(saved.topics, ["topic-1", "topic-wal"]);
      for (const entry of foreign) {
        assert.isTrue(yield* fs.exists(path.join(directory, entry)), entry);
      }
      assert.equal((yield* listBackups).length, backups.length + foreign.length);
      if (HostProcess.Platform.defaultValue() !== "win32") {
        assert.equal((yield* fs.stat(directory)).mode & 0o777, 0o700);
        assert.equal((yield* fs.stat(backups[1]!)).mode & 0o777, 0o600);
      }
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("saves a new backup of a restored database whose events did not change", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* seedFork11Database();
      yield* startServerDatabase;
      const [first] = yield* listBackups;

      // Going back: the backup restored in place, then a board topic edited outside the event log.
      for (const suffix of ["-wal", "-shm"])
        yield* fs.remove(`${dbPath}${suffix}`, { force: true });
      yield* fs.copyFile(first!, dbPath);
      yield* insertTopic("topic-after-restore").pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );

      // The clock has not moved, so the new backup has the first one's timestamp.
      yield* startServerDatabase;
      const second = first!.replace(/\.sqlite$/, "-1.sqlite");
      assert.deepStrictEqual(yield* listBackups, [second, first]);
      assert.deepStrictEqual((yield* readDatabase(first!)).topics, ["topic-1", "topic-wal"]);
      const saved = yield* readDatabase(second);
      assert.deepStrictEqual(saved.history, fork11History);
      assert.deepStrictEqual(saved.topics, ["topic-1", "topic-after-restore", "topic-wal"]);
      assert.deepStrictEqual((yield* readDatabase(dbPath)).topics, saved.topics);
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("replaces the backup of a finished upgrade to an earlier build", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const earlierHead = 160;
      yield* seedFork11Database();
      const directory = yield* backupDirectory;
      yield* fs.makeDirectory(directory);
      const earlier = path.join(directory, ownBackupName(earlierHead, 138, "20261201T000000000Z"));
      yield* copyDatabase(dbPath, earlier);
      // The earlier build's upgrade finished, and no event was added since.
      yield* runMigrations({ toMigrationInclusive: earlierHead }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );

      yield* TestClock.setTime(Date.parse("2026-12-21T10:00:00.000Z"));
      yield* startServerDatabase;
      const backups = yield* listBackups;
      assert.equal(backups.length, 1);
      assert.match(
        path.basename(backups[0]!),
        new RegExp(`^statev2-before-${BUILD_MIGRATION_HEAD}-from-${earlierHead}-20261221T`),
      );
      assert.deepStrictEqual(
        (yield* readDatabase(backups[0]!)).history,
        migrationManifest.filter(([id]) => id <= earlierHead),
      );
    }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a backup folder that is a link",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* seedFork11Database();
        const elsewhere = path.join(path.dirname(dbPath), "elsewhere");
        yield* fs.makeDirectory(elsewhere);
        yield* fs.symlink(elsewhere, yield* backupDirectory);

        const refused = yield* startServerDatabase.pipe(Effect.flip);
        assert.include(refused.message, "not a folder");
        assert.include(refused.message, "The database was not changed.");
        assert.deepStrictEqual(yield* fs.readDirectory(elsewhere), []);
        assert.deepStrictEqual((yield* readDatabase(dbPath)).history, fork11History);
      }).pipe(Effect.provide(layerBackupHome)),
  );

  it.effect("saves no backup for a new database", () =>
    Effect.gen(function* () {
      yield* startServerDatabase;
      yield* startServerDatabase;
      assert.deepStrictEqual(yield* listBackups, []);
    }).pipe(Effect.provide(layerBackupHome)),
  );
});

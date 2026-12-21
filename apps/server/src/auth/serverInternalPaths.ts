// oxlint-disable effecttsgo/node-builtin-import -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  // Native realpath returns the on-disk letter case.
  const realPath = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => path.resolve(value)));
  return Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
    const backupDir = path.join(
      path.dirname(config.dbPath),
      ServerConfig.MIGRATION_BACKUP_DIRECTORY,
    );
    const [file, stateDir, secretsDir, backupDirTarget, databaseDir] = yield* Effect.all(
      [
        realPath(filePath),
        realPath(config.stateDir),
        realPath(config.secretsDir),
        realPath(backupDir),
        realPath(path.dirname(config.dbPath)),
      ],
      { concurrency: "unbounded" },
    );
    return (
      isWithinRoot(path, file, secretsDir) ||
      // Both spellings: the folder may be a link, or not exist yet under a linked state folder.
      isWithinRoot(path, file, backupDirTarget) ||
      isWithinRoot(path, file, path.join(databaseDir, ServerConfig.MIGRATION_BACKUP_DIRECTORY)) ||
      (path.dirname(file) === stateDir && path.basename(file).includes(".sqlite")) ||
      // macOS does not resolve `/dev/fd/N` to the open file's path.
      isWithinRoot(path, file, "/dev/fd")
    );
  });
});

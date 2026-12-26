// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside a pure path helper.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Path from "effect/Path";

/** Where every thread's temp folder lives. Under the state folder: servers sharing a T3 home must not sweep each other's. */
export const threadTempRoot = (stateDir: string, path: Path.Path) => path.resolve(stateDir, "tmp");

/**
 * The temp folder a thread's provider session works in, removed with the thread's worktree.
 * Hashed and short: a thread id can hold a colon, and socket paths under it must stay within
 * the 104 bytes macOS allows.
 */
export const threadTempDirectory = (stateDir: string, path: Path.Path, threadId: ThreadId) =>
  path.join(
    threadTempRoot(stateDir, path),
    NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16),
  );

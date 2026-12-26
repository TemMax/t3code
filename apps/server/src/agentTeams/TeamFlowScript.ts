import { TEAM_FLOW_TEXT_MAX_CHARS } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeBuffer from "node:buffer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a one-shot sha256 of bytes already read
import * as NodeCrypto from "node:crypto";

export const TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS = TEAM_FLOW_TEXT_MAX_CHARS;
// Room for the request and every result a step may name, each at its own limit.
const TEAM_FLOW_SCRIPT_MAX_STDIN_BYTES = 2 * 1024 * 1024;
const TEAM_FLOW_SCRIPT_MAX_ARGS = 64;
const TEAM_FLOW_SCRIPT_MAX_ARG_CHARS = 4096;
const TEAM_FLOW_SCRIPT_MAX_PATH_CHARS = 1024;
const TEAM_FLOW_SCRIPT_DEFAULT_TIMEOUT_MS = 60_000;
const TEAM_FLOW_SCRIPT_MAX_TIMEOUT_MS = 30 * 60_000;
// A UTF-8 character is at most 4 bytes, so a larger stdout cannot fit the result limit.
const MAX_STDOUT_BYTES = TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS * 4;
const MAX_STDERR_BYTES = 64 * 1024;
const STDERR_TAIL_CHARS = 400;
const MAX_PINNED_BYTES = 16 * 1024 * 1024;
const FORCE_KILL_AFTER = "1 second";

// The child gets these and nothing else: no tokens, no T3 variables, no HOME-scoped config.
const POSIX_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ"];
const WINDOWS_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "SYSTEMDRIVE",
];

export const TeamFlowScriptErrorKind = Schema.Literals([
  "invalid-request",
  "refused-path",
  "spawn-failed",
  "exit-code",
  "timeout",
  "output-too-large",
  "invalid-output",
  "io",
  "changed",
]);
export type TeamFlowScriptErrorKind = typeof TeamFlowScriptErrorKind.Type;

export class TeamFlowScriptError extends Schema.TaggedError<TeamFlowScriptError>()(
  "TeamFlowScriptError",
  {
    kind: TeamFlowScriptErrorKind,
    /** Sanitized and safe to show the person who approved the run. */
    reason: Schema.String,
    /** For server logs only; never show or send it. */
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Script failed: ${this.reason}`;
  }
}

export interface TeamFlowScriptInput {
  /** Absolute project or worktree root; the script must resolve inside it. */
  readonly cwd: string;
  readonly script: {
    /** Project-relative executable path with `/` separators, never a command line. */
    readonly path: string;
    readonly args?: readonly string[] | undefined;
  };
  /** JSON text, written to the child's stdin. */
  readonly stdin: string;
  readonly timeoutMs?: number | undefined;
  /** The file's pinned SHA-256: the script runs only while its file still matches it. */
  readonly sha256?: string | undefined;
}

const fail = (kind: TeamFlowScriptErrorKind, reason: string) =>
  Effect.fail(new TeamFlowScriptError({ kind, reason }));

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SHOWN_CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

const shown = (text: string, max = 200) => {
  const clean = text.replace(SHOWN_CONTROL, "");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

const pathProblem = (path: string): string | undefined => {
  if (path.length === 0) return "is empty";
  if (path.length > TEAM_FLOW_SCRIPT_MAX_PATH_CHARS) {
    return `is longer than ${TEAM_FLOW_SCRIPT_MAX_PATH_CHARS} characters`;
  }
  if (CONTROL.test(path)) return "contains control characters";
  if (path.includes("\\")) return "must use / separators";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "must be relative to the project";
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must not contain empty, . or .. segments";
  }
  return undefined;
};

const validateRequest = (input: TeamFlowScriptInput) => {
  const { path, args = [] } = input.script;
  if (typeof path !== "string") return "The script path must be text.";
  const problem = pathProblem(path);
  if (problem !== undefined) return `The script path ${problem}.`;
  if (!Array.isArray(args) || args.length > TEAM_FLOW_SCRIPT_MAX_ARGS) {
    return `A script takes at most ${TEAM_FLOW_SCRIPT_MAX_ARGS} arguments.`;
  }
  for (const [index, arg] of args.entries()) {
    if (typeof arg !== "string") return `Argument ${index + 1} must be text.`;
    if (arg.length > TEAM_FLOW_SCRIPT_MAX_ARG_CHARS) {
      return `Argument ${index + 1} is longer than ${TEAM_FLOW_SCRIPT_MAX_ARG_CHARS} characters.`;
    }
    if (arg.includes("\u0000")) return `Argument ${index + 1} contains a NUL character.`;
  }
  if (typeof input.stdin !== "string") return "The script input must be JSON text.";
  if (NodeBuffer.Buffer.byteLength(input.stdin) > TEAM_FLOW_SCRIPT_MAX_STDIN_BYTES) {
    return `The script input is larger than ${TEAM_FLOW_SCRIPT_MAX_STDIN_BYTES} bytes.`;
  }
  try {
    JSON.parse(input.stdin);
  } catch {
    return "The script input is not valid JSON.";
  }
  const timeoutMs = input.timeoutMs ?? TEAM_FLOW_SCRIPT_DEFAULT_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > TEAM_FLOW_SCRIPT_MAX_TIMEOUT_MS
  ) {
    return `The script time limit must be 1 to ${TEAM_FLOW_SCRIPT_MAX_TIMEOUT_MS} milliseconds.`;
  }
  return undefined;
};

const minimalEnv = (host: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
  const keys = platform === "win32" ? WINDOWS_ENV_KEYS : POSIX_ENV_KEYS;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(host)) {
    if (value === undefined) continue;
    const key = platform === "win32" ? name.toUpperCase() : name;
    if (keys.includes(key)) env[platform === "win32" ? name : key] = value;
  }
  return env;
};

const collectBytes = (
  stream: Stream.Stream<Uint8Array, unknown>,
  maxBytes: number,
  onOverflow: () => TeamFlowScriptError | undefined,
) =>
  stream.pipe(
    Stream.mapError(
      (cause) => new TeamFlowScriptError({ kind: "io", reason: "Could not read output.", cause }),
    ),
    Stream.runFoldEffect(
      () => ({ chunks: [] as Uint8Array[], bytes: 0, overflow: false }),
      (state, chunk) => {
        if (state.overflow) return Effect.succeed(state);
        if (state.bytes + chunk.byteLength > maxBytes) {
          const error = onOverflow();
          if (error !== undefined) return Effect.fail(error);
          state.chunks.push(chunk.subarray(0, maxBytes - state.bytes));
          return Effect.succeed({ ...state, bytes: maxBytes, overflow: true });
        }
        state.chunks.push(chunk);
        return Effect.succeed({ ...state, bytes: state.bytes + chunk.byteLength });
      },
    ),
    Effect.map((state) => NodeBuffer.Buffer.concat(state.chunks, state.bytes)),
  );

const refusedPath = (relative: string, why: string) =>
  fail("refused-path", `The script '${shown(relative)}' ${why}.`);

/** The project folder and the regular file inside it that `relative` names, both resolved. */
const resolveScriptFile = Effect.fn("TeamFlowScript.resolve")(function* (
  cwd: string,
  relative: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  if (!pathService.isAbsolute(cwd)) {
    return yield* fail("invalid-request", "The project folder must be an absolute path.");
  }
  const root = yield* fs.realPath(cwd).pipe(Effect.option);
  if (Option.isNone(root)) {
    return yield* fail("invalid-request", "The project folder does not exist.");
  }
  const rootInfo = yield* fs.stat(root.value).pipe(Effect.option);
  if (Option.isNone(rootInfo) || rootInfo.value.type !== "Directory") {
    return yield* fail("invalid-request", "The project folder is not a folder.");
  }

  const target = yield* fs
    .realPath(pathService.join(root.value, ...relative.split("/")))
    .pipe(Effect.option);
  if (Option.isNone(target)) return yield* refusedPath(relative, "does not exist in the project");
  const inside = pathService.relative(root.value, target.value);
  if (
    inside === "" ||
    inside === ".." ||
    inside.startsWith(`..${pathService.sep}`) ||
    pathService.isAbsolute(inside)
  ) {
    return yield* refusedPath(relative, "resolves outside the project");
  }
  const info = yield* fs.stat(target.value).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File") {
    return yield* refusedPath(relative, "is not a regular file");
  }
  return { root: root.value, target: target.value, info: info.value };
});

/** The SHA-256 of a resolved script file, read whole and bounded; its bytes go nowhere else. */
const fileSha256 = Effect.fn("TeamFlowScript.fileSha256")(function* (
  target: string,
  relative: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const tooLarge = refusedPath(relative, `is larger than ${MAX_PINNED_BYTES} bytes`);
  const info = yield* fs.stat(target).pipe(Effect.option);
  if (Option.isSome(info) && info.value.size > BigInt(MAX_PINNED_BYTES)) return yield* tooLarge;
  const bytes = yield* fs.readFile(target).pipe(
    Effect.mapError(
      (cause) =>
        new TeamFlowScriptError({
          kind: "io",
          reason: `Could not read '${shown(relative)}'.`,
          cause,
        }),
    ),
  );
  if (bytes.byteLength > MAX_PINNED_BYTES) return yield* tooLarge;
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
});

/**
 * The SHA-256 a run pins for a project script before any of its steps works. It reads the file
 * where it would run, through the same path checks, and never runs or keeps it.
 */
export const digestTeamFlowScript = Effect.fn("TeamFlowScript.digest")(function* (input: {
  readonly cwd: string;
  readonly path: string;
}) {
  const problem = typeof input.path === "string" ? pathProblem(input.path) : "must be text";
  if (problem !== undefined) return yield* fail("invalid-request", `The script path ${problem}.`);
  const { target } = yield* resolveScriptFile(input.cwd, input.path);
  return yield* fileSha256(target, input.path);
});

/**
 * Runs one project executable after a person approved it: the path and arguments come only
 * from trusted static graph data, run data reaches the child only as JSON on stdin. Its stdout
 * is the result. Interruption, a timeout or any failure stops the child's whole process group.
 */
export const runTeamFlowScript = Effect.fn("TeamFlowScript.run")(function* (
  input: TeamFlowScriptInput,
) {
  const invalid = validateRequest(input);
  if (invalid !== undefined) return yield* fail("invalid-request", invalid);

  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const relative = input.script.path;
  const { root, target, info } = yield* resolveScriptFile(input.cwd, relative);
  if (platform !== "win32" && (info.mode & 0o111) === 0) {
    return yield* refusedPath(relative, "is not executable; mark it executable (chmod +x)");
  }
  // The last check before spawn: a file changed since the run pinned it is not what was approved.
  if (input.sha256 !== undefined && (yield* fileSha256(target, relative)) !== input.sha256) {
    return yield* fail(
      "changed",
      `The script '${shown(relative)}' changed after this run began, so its approval does not cover it. Send the message again to approve the new version.`,
    );
  }

  const timeoutMs = input.timeoutMs ?? TEAM_FLOW_SCRIPT_DEFAULT_TIMEOUT_MS;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawnFailed = (cause: unknown) =>
    new TeamFlowScriptError({
      cause,
      kind: "spawn-failed",
      reason: `Could not start '${shown(relative)}'. Check its first line (#!) and permissions.`,
    });

  const run = Effect.gen(function* () {
    const processScope = yield* Scope.fork(yield* Effect.scope);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(target, [...(input.script.args ?? [])], {
          cwd: root,
          env: minimalEnv(hostEnv, platform),
          extendEnv: false,
          shell: false,
          // On POSIX, cleanup can signal descendants in the same process group.
          detached: platform !== "win32",
          forceKillAfter: FORCE_KILL_AFTER,
        }),
      )
      .pipe(
        Scope.provide(processScope),
        Effect.mapError(spawnFailed),
        // Synchronous spawn throws arrive as defects.
        Effect.catchDefect((cause) => Effect.fail(spawnFailed(cause))),
      );
    const writeStdin = Stream.run(Stream.encodeText(Stream.make(input.stdin)), child.stdin).pipe(
      // A script may exit without reading its input; that is its choice, not a failure.
      Effect.ignore,
    );
    const [stdout, stderr, status] = yield* Effect.all(
      [
        collectBytes(
          child.stdout,
          MAX_STDOUT_BYTES,
          () =>
            new TeamFlowScriptError({
              kind: "output-too-large",
              reason: `The script printed more than ${TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS} characters.`,
            }),
        ),
        collectBytes(child.stderr, MAX_STDERR_BYTES, () => undefined),
        child.exitStatus.pipe(
          Effect.mapError(
            (cause) =>
              new TeamFlowScriptError({
                kind: "io",
                reason: "Could not read the exit status.",
                cause,
              }),
          ),
          // A background child can keep both pipes open. Reap the group when its leader exits,
          // while the readers finish draining the data the script already wrote.
          Effect.ensuring(Scope.close(processScope, Exit.void)),
        ),
        writeStdin,
      ],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, status };
  });

  const result = yield* run.pipe(Effect.scoped, Effect.timeoutOption(timeoutMs));
  if (Option.isNone(result)) {
    return yield* fail(
      "timeout",
      `The script did not finish within ${timeoutMs} ms and was stopped.`,
    );
  }
  const { stdout, stderr, status } = result.value;
  if (status._tag === "Signaled" || status.code !== 0) {
    const failure =
      status._tag === "Signaled"
        ? `The script was stopped by ${status.signal}`
        : `The script exited with code ${status.code}`;
    const tail = shown(stderr.toString("utf8").trimEnd(), Number.POSITIVE_INFINITY).slice(
      -STDERR_TAIL_CHARS,
    );
    return yield* fail("exit-code", `${failure}${tail.length > 0 ? `: ${tail}` : "."}`);
  }
  if (!NodeBuffer.isUtf8(stdout)) {
    return yield* fail("invalid-output", "The script printed text that is not valid UTF-8.");
  }
  const text = stdout.toString("utf8").replace(/\r?\n$/, "");
  if (text.length > TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS) {
    return yield* fail(
      "output-too-large",
      `The script printed ${text.length} characters, more than the ${TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS} allowed.`,
    );
  }
  return text;
});

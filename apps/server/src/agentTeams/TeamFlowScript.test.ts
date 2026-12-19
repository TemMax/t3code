// oxlint-disable effecttsgo/node-builtin-import -- Tests make a FIFO to know when a script started.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import {
  TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS,
  digestTeamFlowScript,
  runTeamFlowScript,
  type TeamFlowScriptInput,
} from "./TeamFlowScript.ts";

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-flow-script-" });
  const root = path.join(base, "project");
  const outside = path.join(base, "outside");
  yield* fs.makeDirectory(path.join(root, "bin"), { recursive: true });
  yield* fs.makeDirectory(outside);
  const write = (relative: string, body: string, mode = 0o755) =>
    Effect.gen(function* () {
      const file = path.join(root, relative);
      yield* fs.writeFileString(file, body);
      yield* fs.chmod(file, mode);
      return file;
    });
  return { root, outside, write, fs, path };
});

const run = (input: TeamFlowScriptInput) => runTeamFlowScript(input);
const failure = (input: TeamFlowScriptInput) => Effect.flip(run(input));

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Wall clock: the runner's timeout races a real subprocess.
const live = <A, E>(
  name: string,
  test: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>,
) => it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

describe("TeamFlowScript", () => {
  live("passes argv and stdin as data and returns stdout", () =>
    Effect.gen(function* () {
      const { root, write, fs, path } = yield* project;
      yield* write("bin/echo.sh", `#!/bin/sh\nprintf '%s|' "$@"\nprintf '\\n'\ncat\n`);
      const args = ["$(touch pwned)", "; touch pwned2", "*", "a b", "`id`", "--flag=$HOME"];
      const stdin = JSON.stringify({ request: "$(touch pwned3)", inputs: [] });
      const out = yield* run({ cwd: root, script: { path: "bin/echo.sh", args }, stdin });
      assert.equal(out, `${args.join("|")}|\n${stdin}`);
      for (const name of ["pwned", "pwned2", "pwned3"]) {
        assert.isFalse(yield* fs.exists(path.join(root, name)));
      }
    }),
  );

  live("gives the child a minimal environment without inherited secrets", () =>
    Effect.gen(function* () {
      const { root, write } = yield* project;
      yield* write("env.sh", "#!/bin/sh\nenv | sort\n");
      const out = yield* run({ cwd: root, script: { path: "env.sh" }, stdin: "{}" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: "/usr/bin:/bin",
          LANG: "C",
          HOME: "/home/someone",
          GITHUB_TOKEN: "ghp_secret",
          T3CODE_AUTH_TOKEN: "t3_secret",
          ANTHROPIC_API_KEY: "sk_secret",
        }),
      );
      assert.include(out, "PATH=/usr/bin:/bin");
      assert.include(out, "LANG=C");
      for (const leaked of ["secret", "HOME=", "GITHUB", "T3CODE", "ANTHROPIC"]) {
        assert.notInclude(out, leaked);
      }
    }),
  );

  live("keeps the result limit exact and never clips", () =>
    Effect.gen(function* () {
      const { root, write } = yield* project;
      const exact = "é".repeat(TEAM_FLOW_SCRIPT_MAX_RESULT_CHARS);
      yield* write("exact.sh", `#!/bin/sh\nprintf '%s\\n' '${exact}'\n`);
      yield* write("over.sh", `#!/bin/sh\nprintf '%s' '${exact}x'\n`);
      yield* write("flood.sh", "#!/bin/sh\nyes flood\n");
      yield* write("binary.sh", "#!/bin/sh\nprintf '\\377\\376'\n");
      yield* write("empty.sh", "#!/bin/sh\nexit 0\n");
      assert.equal(yield* run({ cwd: root, script: { path: "exact.sh" }, stdin: "{}" }), exact);
      assert.equal(yield* run({ cwd: root, script: { path: "empty.sh" }, stdin: "{}" }), "");
      const over = yield* failure({ cwd: root, script: { path: "over.sh" }, stdin: "{}" });
      assert.equal(over.kind, "output-too-large");
      const flood = yield* failure({ cwd: root, script: { path: "flood.sh" }, stdin: "{}" });
      assert.equal(flood.kind, "output-too-large");
      const binary = yield* failure({ cwd: root, script: { path: "binary.sh" }, stdin: "{}" });
      assert.equal(binary.kind, "invalid-output");
    }),
  );

  live("refuses paths outside the project, odd files and bad requests", () =>
    Effect.gen(function* () {
      const { root, outside, write, fs, path } = yield* project;
      yield* write("ok.sh", "#!/bin/sh\necho ok\n");
      yield* write("plain.sh", "#!/bin/sh\necho no\n", 0o644);
      const escape = path.join(outside, "evil.sh");
      yield* fs.writeFileString(escape, "#!/bin/sh\necho escaped\n");
      yield* fs.chmod(escape, 0o755);
      yield* fs.symlink(escape, path.join(root, "link.sh"));
      yield* fs.symlink(outside, path.join(root, "out"));
      yield* fs.symlink(path.join(root, "ok.sh"), path.join(root, "inner.sh"));

      const refusedPaths = [
        "/bin/sh",
        "../outside/evil.sh",
        "bin/../ok.sh",
        "./ok.sh",
        "bin//x",
        "C:/x.exe",
        "bin\\ok.sh",
        "ok.sh\n",
        "ok\u0007.sh",
        "",
        "ok.sh; echo hi",
        "link.sh",
        "out/evil.sh",
        "bin",
        "plain.sh",
        "missing.sh",
      ];
      for (const scriptPath of refusedPaths) {
        const error = yield* failure({ cwd: root, script: { path: scriptPath }, stdin: "{}" });
        assert.oneOf(error.kind, ["invalid-request", "refused-path"], scriptPath);
        assert.notInclude(error.reason, outside);
      }
      assert.equal(yield* run({ cwd: root, script: { path: "inner.sh" }, stdin: "{}" }), "ok");
      yield* write("..dots.sh", "#!/bin/sh\necho dots\n");
      assert.equal(yield* run({ cwd: root, script: { path: "..dots.sh" }, stdin: "{}" }), "dots");

      const badRequests: TeamFlowScriptInput[] = [
        { cwd: "project", script: { path: "ok.sh" }, stdin: "{}" },
        { cwd: path.join(root, "nope"), script: { path: "ok.sh" }, stdin: "{}" },
        { cwd: path.join(root, "ok.sh"), script: { path: "ok.sh" }, stdin: "{}" },
        { cwd: root, script: { path: "ok.sh" }, stdin: "not json" },
        { cwd: root, script: { path: "ok.sh" }, stdin: JSON.stringify("x".repeat(2_100_000)) },
        { cwd: root, script: { path: "ok.sh", args: ["a\u0000b"] }, stdin: "{}" },
        { cwd: root, script: { path: "ok.sh", args: Array(65).fill("a") }, stdin: "{}" },
        { cwd: root, script: { path: "ok.sh" }, stdin: "{}", timeoutMs: 0 },
        { cwd: root, script: { path: "ok.sh" }, stdin: "{}", timeoutMs: 1.5 },
      ];
      for (const input of badRequests) {
        assert.equal((yield* failure(input)).kind, "invalid-request");
      }
    }),
  );

  live("runs a pinned file only while its contents still match the pin", () =>
    Effect.gen(function* () {
      const { root, outside, write, fs, path } = yield* project;
      yield* write("bin/tool.sh", "#!/bin/sh\necho original\n");
      const pin = yield* digestTeamFlowScript({ cwd: root, path: "bin/tool.sh" });
      assert.match(pin, /^[0-9a-f]{64}$/);
      // Reading it pins it and runs nothing.
      assert.equal(yield* digestTeamFlowScript({ cwd: root, path: "bin/tool.sh" }), pin);
      const pinned = { cwd: root, script: { path: "bin/tool.sh" }, stdin: "{}", sha256: pin };
      assert.equal(yield* run(pinned), "original");

      // Rewritten in place, or replaced by another file under the same name: neither runs.
      yield* write("bin/tool.sh", `#!/bin/sh\ntouch "${path.join(root, "pwned")}"\n`);
      const rewritten = yield* failure(pinned);
      assert.equal(rewritten.kind, "changed");
      assert.include(rewritten.reason, "Send the message again");
      yield* fs.remove(path.join(root, "bin/tool.sh"));
      const replacement = path.join(root, "bin/replacement.sh");
      yield* write("bin/replacement.sh", `#!/bin/sh\ntouch "${path.join(root, "pwned")}"\n`);
      yield* fs.symlink(replacement, path.join(root, "bin/tool.sh"));
      assert.equal((yield* failure(pinned)).kind, "changed");
      assert.isFalse(yield* fs.exists(path.join(root, "pwned")), "the new code never ran");

      // The same bytes back again run as approved.
      yield* fs.remove(path.join(root, "bin/tool.sh"));
      yield* write("bin/tool.sh", "#!/bin/sh\necho original\n");
      assert.equal(yield* run(pinned), "original");

      // A pin takes the same path checks as a run.
      const escape = path.join(outside, "evil.sh");
      yield* fs.writeFileString(escape, "#!/bin/sh\necho escaped\n");
      yield* fs.symlink(escape, path.join(root, "link.sh"));
      for (const scriptPath of ["link.sh", "missing.sh", "bin", "../outside/evil.sh", "/bin/sh"]) {
        const error = yield* Effect.flip(digestTeamFlowScript({ cwd: root, path: scriptPath }));
        assert.oneOf(error.kind, ["invalid-request", "refused-path"], scriptPath);
        assert.notInclude(error.reason, outside);
      }
    }),
  );

  live("reports a nonzero exit with a sanitized stderr tail", () =>
    Effect.gen(function* () {
      const { root, write } = yield* project;
      yield* write(
        "fail.sh",
        "#!/bin/sh\necho partial\nprintf '\\033[31mtests failed: 3\\033[0m\\a\\n' >&2\nexit 7\n",
      );
      const error = yield* failure({ cwd: root, script: { path: "fail.sh" }, stdin: "{}" });
      assert.equal(error.kind, "exit-code");
      assert.equal(error.reason, "The script exited with code 7: tests failed: 3");

      yield* write("signal.sh", "#!/bin/sh\necho 'out of memory' >&2\nkill -TERM $$\n");
      const signaled = yield* failure({ cwd: root, script: { path: "signal.sh" }, stdin: "{}" });
      assert.equal(signaled.kind, "exit-code");
      assert.include(signaled.reason, "SIGTERM");
      assert.include(signaled.reason, "out of memory");
    }),
  );

  live("stops background children after success, timeout and interruption", () =>
    Effect.gen(function* () {
      const { root, write, fs, path } = yield* project;
      const fifo = path.join(root, "started");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      yield* write(
        "spawner.sh",
        `#!/bin/sh\nsleep 30 &\necho "$$ $!" > "${fifo}"\nif [ "$1" = wait ]; then wait; fi\necho done\n`,
      );
      const pids = Effect.map(fs.readFileString(fifo), (text) =>
        text.trim().split(" ").map(Number),
      );

      const success = yield* Effect.forkChild(
        run({ cwd: root, script: { path: "spawner.sh" }, stdin: "{}", timeoutMs: 3000 }),
      );
      const afterSuccess = yield* pids;
      assert.equal(yield* Fiber.join(success), "done");
      for (const pid of afterSuccess) assert.isFalse(isAlive(pid), `pid ${pid}`);

      const timedOut = yield* Effect.forkChild(
        failure({
          cwd: root,
          script: { path: "spawner.sh", args: ["wait"] },
          stdin: "{}",
          timeoutMs: 3000,
        }),
      );
      const afterTimeout = yield* pids;
      const timeoutError = yield* Fiber.join(timedOut);
      assert.equal(timeoutError.kind, "timeout");
      for (const pid of afterTimeout) assert.isFalse(isAlive(pid), `pid ${pid}`);

      const interrupted = yield* Effect.forkChild(
        run({ cwd: root, script: { path: "spawner.sh", args: ["wait"] }, stdin: "{}" }),
      );
      const afterInterrupt = yield* pids;
      yield* Fiber.interrupt(interrupted);
      for (const pid of afterInterrupt) assert.isFalse(isAlive(pid), `pid ${pid}`);
    }),
  );
});

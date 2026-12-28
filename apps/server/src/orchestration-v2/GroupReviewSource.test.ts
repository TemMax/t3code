import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as ServerConfig from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GroupReviewSource from "./GroupReviewSource.ts";

const gitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-group-review-config-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live(
  "pins the comparison to the pushed head and its merge base even if the checkout and target move",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-group-review-" });
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const git = (...args: string[]) =>
        driver
          .execute({ cwd, operation: "test.git", args, timeoutMs: 10000 })
          .pipe(Effect.map((value) => value.stdout.trim()));
      const commit = (label: string) =>
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          label,
        ).pipe(Effect.andThen(git("rev-parse", "HEAD")));
      yield* git("init", "--quiet", "--initial-branch=main");
      const mergeBase = yield* commit("common base");
      yield* git("checkout", "--quiet", "--detach");
      const headSha = yield* commit("submitted change");
      yield* git("checkout", "--quiet", "main");
      const current = yield* commit("target moved");
      yield* git("remote", "add", "origin", cwd);
      const reference = { host: "github.com", repository: "acme/app", number: 7 };
      const url = "https://github.com/acme/app/pull/7";
      const updatedAt = "2026-07-01T00:00:00.000Z";
      const { thread } = idleThreadProjection(liveThreadShell(ThreadId.make("worker")));
      const worker = {
        ...thread,
        pullRequests: [
          {
            ...reference,
            url,
            source: "agent" as const,
            linkedAt: updatedAt,
            snapshot: null,
            stack: null,
          },
        ],
      };
      const provider = SourceControlProviderKind.make("github");
      let checksState: "passing" | "failing" = "passing";
      let answer: { readonly headSha?: string; readonly isDraft?: boolean } = {};
      const pr = yield* makePullRequestServiceHarness({
        projects: [
          {
            id: thread.projectId,
            title: "App",
            workspaceRoot: cwd,
            defaultModelSelection: null,
            scripts: [],
            createdAt: updatedAt,
            updatedAt,
            repositoryIdentity: {
              provider,
              canonicalKey: "github.com/acme/app",
              displayName: "acme/app",
              owner: "acme",
              name: "app",
              locator: { source: "git-remote", remoteName: "origin", remoteUrl: cwd },
            },
          },
        ],
        providers: [
          fakePullRequestProvider(provider, {
            getChangeRequestSummary: () =>
              Effect.succeed({
                number: 7,
                url,
                title: "Test",
                state: "open",
                headBranch: "feature",
                baseBranch: "main",
                updatedAt,
                headSha,
                checksState,
                ...answer,
              }),
          }),
        ],
      });
      const read = Effect.gen(function* () {
        const source = yield* GroupReviewSource.GroupReviewSource;
        return yield* source.read(worker, reference);
      }).pipe(Effect.provide(GroupReviewSource.layer.pipe(Layer.provide(pr.layer))));
      assert.deepEqual(yield* read, {
        ...reference,
        url,
        headSha,
        baseBranch: "main",
        mergeBase,
        checks: "passing",
      });
      checksState = "failing";
      assert.equal((yield* read).checks, "failing");
      // An alias in the user's git config names the same repository.
      yield* git("remote", "set-url", "origin", "acme:app");
      yield* git("config", `url.${cwd}.insteadOf`, "acme:app");
      assert.equal((yield* read).mergeBase, mergeBase);
      answer = { isDraft: true };
      assert.deepInclude(yield* Effect.flip(read), { reason: "draft", headSha });
      answer = { headSha: "c".repeat(40) };
      assert.deepInclude(yield* Effect.flip(read), { reason: "missing", headSha: "c".repeat(40) });
      const version = {
        ...reference,
        url,
        headSha,
        baseBranch: "main",
        mergeBase,
        checks: "passing" as const,
      };
      yield* git("checkout", "--quiet", headSha);
      const push = (text: string) =>
        fs
          .writeFileString(`${cwd}/filter.txt`, text)
          .pipe(Effect.andThen(git("add", "filter.txt")), Effect.andThen(commit("fix")));
      const reviewed = { ...version, headSha: yield* push("first\n") };
      const fixed = { ...version, headSha: yield* push("first\nsecond\n") };
      const large = { ...version, headSha: yield* push("x".repeat(30_000)) };
      const diff = (next: typeof version, previous?: typeof version) =>
        Effect.gen(function* () {
          return yield* (yield* GroupReviewSource.GroupReviewSource).diff(worker, next, previous);
        }).pipe(Effect.provide(GroupReviewSource.layer.pipe(Layer.provide(pr.layer))));
      const whole = yield* diff(fixed);
      assert.include(whole?.text, "+first\n+second");
      assert.isUndefined(whole?.since);
      const since = yield* diff(fixed, reviewed);
      assert.equal(since?.since, reviewed.headSha);
      assert.include(since?.text, " first\n+second");
      // A rebased branch would show the target's own changes as the worker's.
      assert.deepEqual(yield* diff(fixed, { ...reviewed, mergeBase: current }), whole);
      assert.deepEqual(yield* diff(fixed, { ...reviewed, headSha: "c".repeat(40) }), whole);
      assert.deepEqual(yield* diff(fixed, fixed), whole);
      assert.isUndefined(yield* diff(large));
      assert.deepEqual(yield* diff(large, reviewed), { since: reviewed.headSha, text: undefined });
      yield* git("checkout", "--quiet", "main");
      assert.equal(yield* git("rev-parse", "HEAD"), current);
      assert.equal(yield* git("for-each-ref", "refs/t3/fetch-ref"), "");
    }).pipe(Effect.provide(gitLayer)),
);

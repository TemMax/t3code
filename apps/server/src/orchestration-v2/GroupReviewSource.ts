import type {
  GroupReview,
  OrchestrationV2AppThread,
  GroupReviewVersion,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { ownPullRequestRepositories } from "../pullRequest/pullRequestSyncKey.ts";
import { type ReviewDiff, refreshedReview, refusedReview } from "./GroupReview.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

export class ReviewVersionUnavailable extends Schema.TaggedError<ReviewVersionUnavailable>()(
  "ReviewVersionUnavailable",
  {
    reason: Schema.Literals([
      "unlinked",
      "merged",
      "closed",
      "draft",
      "unavailable",
      "repository",
      "revision",
      "missing",
    ]),
    /** The head the host named, when it answered. */
    headSha: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "unlinked":
        return "This PR is not linked to the worker. Link it first.";
      case "merged":
      case "closed":
        return `The PR is ${this.reason}, so it takes no review.`;
      case "draft":
        return "The PR is a draft. Mark it ready for review first.";
      case "repository":
        return "The PR belongs to a repository that none of this project's remotes name.";
      case "revision":
        return "The host did not name a commit and base branch to review.";
      case "missing":
        return "The PR's head commit is not in this repository. Fetch it with git, then try again.";
      case "unavailable":
        return "The host or the git remote could not be read. Try again.";
    }
  }
}

export class GroupReviewSource extends Context.Service<
  GroupReviewSource,
  {
    readonly read: (
      worker: OrchestrationV2AppThread,
      key: ThreadPullRequestKey,
    ) => Effect.Effect<GroupReviewVersion, ReviewVersionUnavailable>;
    /** What a reviewer starts from, or undefined to leave it to the command in its task. */
    readonly diff: (
      worker: OrchestrationV2AppThread,
      version: GroupReviewVersion,
      reviewed: GroupReviewVersion | undefined,
    ) => Effect.Effect<ReviewDiff | undefined>;
  }
>()("t3/orchestration-v2/GroupReviewSource") {}

/**
 * Reads the review's version from the host again. `unavailable` says why that gave no answer; the
 * review is then the one passed in.
 */
export const recheckReview = Effect.fn("GroupReviewSource.recheckReview")(function* (
  source: GroupReviewSource["Service"],
  worker: OrchestrationV2AppThread,
  review: GroupReview,
): Effect.fn.Return<{ readonly review: GroupReview; readonly unavailable?: string }> {
  if (!review.version) return { review };
  return yield* source.read(worker, review.version).pipe(
    Effect.map((current) => ({ review: refreshedReview(review, current) })),
    Effect.catch((error) => {
      const refused = refusedReview(review, error);
      return Effect.succeed(refused ? { review: refused } : { review, unavailable: error.message });
    }),
  );
});

/** A larger diff is read in parts by the reviewer, which picks what matters. */
const REVIEW_DIFF_MAX_BYTES = 24_000;

const isVersionUnavailable = Schema.is(ReviewVersionUnavailable);

const make = Effect.gen(function* () {
  const pr = yield* PullRequestService.PullRequestService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const read: GroupReviewSource["Service"]["read"] = Effect.fn("GroupReviewSource.read")(
    function* (worker, key) {
      const link = threadPullRequestsOf(worker).find(
        (item) => item.source !== "stack-dismissed" && threadPullRequestKeysEqual(item, key),
      );
      if (!link) return yield* new ReviewVersionUnavailable({ reason: "unlinked" });
      const { host, repository, number } = normalizeThreadPullRequestKey(link);
      const project = yield* pr.addressedProject(worker.projectId);
      const remote = ownPullRequestRepositories(project?.repositoryIdentity).find(
        (candidate) => candidate.key.host === host && candidate.key.repository === repository,
      )?.locator;
      if (!project || !remote) return yield* new ReviewVersionUnavailable({ reason: "repository" });
      const cwd = project.workspaceRoot;
      // Git may rewrite the configured URL (`insteadOf`), and either one can be the identity's.
      const urls = yield* git.execute({
        cwd,
        operation: "GroupReviewSource.remote",
        args: ["remote", "get-url", "--", remote.remoteName],
      });
      const configured = yield* git.execute({
        cwd,
        operation: "GroupReviewSource.configuredRemote",
        args: ["config", "--get-all", `remote.${remote.remoteName}.url`],
      });
      const expected = normalizeGitRemoteUrl(remote.remoteUrl);
      if (
        !`${urls.stdout}\n${configured.stdout}`
          .split("\n")
          .some((url) => url.trim() !== "" && normalizeGitRemoteUrl(url.trim()) === expected)
      )
        return yield* new ReviewVersionUnavailable({ reason: "repository" });
      const summary = yield* pr.summary(
        { projectId: worker.projectId, host, repository, number, allowStale: false },
        { recoverTransientFailure: false, bypassCache: true },
      );
      const { headSha, baseBranch } = summary;
      if (summary.state !== "open" || summary.isDraft)
        return yield* new ReviewVersionUnavailable({
          reason: summary.state === "open" ? "draft" : summary.state,
          ...(headSha ? { headSha } : {}),
        });
      if (!headSha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha) || baseBranch.includes(":"))
        return yield* new ReviewVersionUnavailable({ reason: "revision" });
      // A commit made on the host, such as an updated branch, is not here until someone fetches it.
      const head = yield* git
        .resolveCommit({ cwd, revision: headSha })
        .pipe(
          Effect.mapError(
            (cause) => new ReviewVersionUnavailable({ reason: "missing", headSha, cause }),
          ),
        );
      if (head.commitSha !== headSha)
        return yield* new ReviewVersionUnavailable({ reason: "revision" });
      const ref = `refs/heads/${baseBranch}`;
      yield* git.execute({
        cwd,
        operation: "GroupReviewSource.checkBase",
        args: ["check-ref-format", ref],
      });
      const base = yield* git.fetchRefCommit({ cwd, remoteName: remote.remoteName, ref });
      const comparison = yield* git.execute({
        cwd,
        operation: "GroupReviewSource.mergeBase",
        args: ["merge-base", base.commitSha, headSha],
      });
      const mergeBase = comparison.stdout.trim();
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(mergeBase))
        return yield* new ReviewVersionUnavailable({ reason: "revision" });
      return {
        host,
        repository,
        number,
        url: summary.url,
        headSha,
        baseBranch,
        mergeBase,
        checks: summary.checksState ?? null,
      };
    },
    Effect.mapError((cause) =>
      isVersionUnavailable(cause)
        ? cause
        : new ReviewVersionUnavailable({ reason: "unavailable", cause }),
    ),
  );
  const diff: GroupReviewSource["Service"]["diff"] = Effect.fn("GroupReviewSource.diff")(
    function* (worker, version, reviewed) {
      const project = yield* pr.addressedProject(worker.projectId);
      if (!project) return undefined;
      const patch = (from: string) =>
        git
          .execute({
            cwd: project.workspaceRoot,
            operation: "GroupReviewSource.diff",
            args: [
              "-c",
              "diff.relative=false",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              from,
              version.headSha,
            ],
            maxOutputBytes: REVIEW_DIFF_MAX_BYTES,
          })
          .pipe(
            Effect.map(({ stdout }) => stdout),
            // Too large to embed: the reviewer runs git itself.
            Effect.orElseSucceed(() => undefined),
          );
      // On another merge base the difference would also show what the target branch changed.
      if (reviewed && reviewed.mergeBase === version.mergeBase) {
        const since = reviewed.headSha;
        const kept = yield* git
          .resolveCommit({ cwd: project.workspaceRoot, revision: since })
          .pipe(Effect.option);
        if (Option.isSome(kept)) {
          const text = yield* patch(since);
          if (text !== "") return { since, text };
        }
      }
      const text = yield* patch(version.mergeBase);
      return text ? { text } : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );
  return GroupReviewSource.of({ read, diff });
});
export const layer = Layer.effect(GroupReviewSource, make);

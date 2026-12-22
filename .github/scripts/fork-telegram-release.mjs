import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const runs = "https://github.com/TemMax/t3code/actions/runs/";
const context = (release) => "Fork Telegram/" + release.tag_name;

export function gitHub(token) {
  return async (path, data) => {
    const response = await fetch("https://api.github.com/repos/TemMax/t3code/" + path, {
      method: data ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(20000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("GitHub " + path + " returned " + response.status);
    return response.json();
  };
}

export function androidFor(latest, releases) {
  return releases.find(
    (r) =>
      /^android-\d+$/.test(r.tag_name) &&
      r.published_at &&
      !r.draft &&
      /^[a-f0-9]{40}$/.test(r.target_commitish) &&
      r.target_commitish === latest.target_commitish,
  );
}

// GitHub returns newest first. An in-flight or finished send supersedes the original request.
async function statuses(api, release) {
  const list = await api("commits/" + release.target_commitish + "/statuses?per_page=100");
  return {
    request: list.find((s) => s.context === context(release)),
    upload: list.find((s) => s.context === "Fork TestFlight upload"),
  };
}

export async function planRelease(api, { event, tag, previewBuild, withoutIos }) {
  const latest = await api("releases/latest");
  const manual = event === "workflow_dispatch";
  if (manual) {
    if (tag !== latest.tag_name)
      throw new Error("Only the latest desktop release can be previewed or posted.");
    if (previewBuild && !/^\d{12}$/.test(previewBuild))
      throw new Error("Invalid iOS build number.");
    if (!withoutIos) {
      return { latest, releases: await api("releases?per_page=30"), iosBuild: previewBuild };
    }
  }
  if (
    (!manual && !["workflow_run", "schedule"].includes(event)) ||
    !/^[a-f0-9]{40}$/.test(latest.target_commitish)
  ) {
    return { wait: "No eligible release." };
  }
  const { request, upload } = await statuses(api, latest);
  const scope = /^Waiting for (none|ios|android|android\+ios)$/.exec(request?.description)?.[1];
  if (!scope || request.state !== "pending" || request.creator?.login !== "github-actions[bot]") {
    return { wait: "No new announcement queued for the latest desktop release." };
  }
  const runId = request.target_url?.startsWith(runs) && request.target_url.slice(runs.length);
  if (!/^\d+$/.test(runId)) throw new Error("Missing desktop release run.");
  const run = await api("actions/runs/" + runId);
  if (
    run.head_branch !== "main" ||
    run.head_sha !== latest.target_commitish ||
    run.path !== ".github/workflows/fork-release.yml" ||
    run.conclusion !== "success"
  ) {
    return { wait: "Waiting for a successful main release from the same commit." };
  }
  const releases = await api("releases?per_page=30");
  if (scope.includes("android") && !androidFor(latest, releases)) {
    return { wait: "Waiting for the Android APK from the release commit." };
  }
  let iosBuild;
  if (scope.includes("ios") && !(manual && withoutIos)) {
    if (upload?.state === "success") iosBuild = /^Build (\d{12})$/.exec(upload.description)?.[1];
    if (!iosBuild) return { wait: "Waiting for the iOS upload from the release commit." };
  }
  return { latest, releases, iosBuild, requestId: request.id };
}

export function delivery(api, { latest, requestId }, runId) {
  const record = (state, description) =>
    api("statuses/" + latest.target_commitish, {
      context: context(latest),
      state,
      description,
      target_url: runs + runId,
    });
  return async (send) => {
    // All publishers share one Actions concurrency group. Reserve before the Telegram request
    // so a timeout or interrupted job cannot cause a second post on the next scheduled check.
    const current = await api("releases/latest");
    if (
      !requestId ||
      current.id !== latest.id ||
      current.tag_name !== latest.tag_name ||
      current.target_commitish !== latest.target_commitish ||
      (await statuses(api, latest)).request?.id !== requestId
    ) {
      throw new Error("The release or announcement request changed. Skipping delivery.");
    }
    await record("pending", "Sending to Telegram");
    try {
      await send();
    } catch (error) {
      await record("error", "Check Telegram before retrying");
      throw error;
    }
    await record("success", "Posted to Telegram");
  };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const plan = await planRelease(gitHub(env.GH_TOKEN), {
    event: env.GITHUB_EVENT_NAME,
    tag: env.TAG,
    previewBuild: env.PREVIEW_IOS_BUILD,
    withoutIos: env.POST_WITHOUT_IOS === "true",
  });
  if (plan.wait) {
    console.log(plan.wait);
  } else {
    NodeFS.writeFileSync(env.RUNNER_TEMP + "/announcement.json", JSON.stringify(plan));
    NodeFS.appendFileSync(
      env.GITHUB_OUTPUT,
      "ready=true\nios_build=" + (plan.iosBuild ?? "") + "\n",
    );
  }
}

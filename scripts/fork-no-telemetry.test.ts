// oxlint-disable effecttsgo/node-builtin-import -- a synchronous scan of the tracked sources
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";

// This fork sends no usage data. An upstream merge can bring a sender back without a conflict,
// so every way T3 Code reports home has a marker here. See docs/internals/08_product-analytics.md.
const MARKERS = [
  "ingest\\.t3\\.",
  "api\\.axiom\\.co",
  "expo-observe",
  "AnalyticsService",
  "AnalyticsDevice",
  "[rR]elayTracing",
  "[tT]elemetryTier",
  "clientErrorReporting",
  "toolkits/feedback",
  "FeedbackService",
];

const SCANNED = [
  "apps/server",
  "apps/web",
  "apps/desktop",
  "apps/mobile",
  "apps/mobile-nitro",
  "packages",
  // The relay's own API, which only upstream's hosted relay serves.
  ":!packages/contracts/src/relay.ts",
];

it("no client or server code can send usage data", () => {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["grep", "--untracked", "-nIE", MARKERS.join("|"), "--", ...SCANNED],
    { cwd: NodeURL.fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" },
  );
  assert.strictEqual(result.stdout, "");
  // 1 means "no match"; anything else means git could not search.
  assert.strictEqual(result.status, 1, result.stderr);
});

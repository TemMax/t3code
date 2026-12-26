import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { type AcpRegistrySettings, isKimiCode } from "../settings.ts";
import type { AcpRegistryCatalog } from "./AcpRegistrySupport.ts";
import { openKimiApi } from "./kimiApi.ts";
import { kimiCodeHome } from "./kimiUsage.ts";

const Entry = Schema.Struct({ usedRatio: Schema.Finite, resetAt: Schema.optional(Schema.String) });
const UsageResponse = Schema.Struct({
  data: Schema.Struct({
    kind: Schema.Literal("ok"),
    quota: Schema.Struct({
      usages: Schema.Struct({
        limit5h: Schema.optional(Entry),
        limit7d: Schema.optional(Entry),
        monthTotal: Schema.optional(Entry),
        monthCode: Schema.optional(Schema.Struct({ usedRatio: Schema.optional(Schema.Finite) })),
      }),
    }),
  }),
});

export function kimiUsageWindows(usages: (typeof UsageResponse.Type)["data"]["quota"]["usages"]) {
  const windows: ServerProviderUsageWindow[] = [];
  // Kimi documents a 30-day renewal cycle for monthly subscriptions. KAP omits
  // the cycle start, so this is an estimate on annual plans.
  for (const [id, kind, label, duration] of [
    ["limit5h", "session", "5h", 300],
    ["limit7d", "weekly", "7d", 10080],
    ["monthTotal", "monthly", "Monthly", 30 * 24 * 60],
  ] as const) {
    const entry = usages[id];
    if (!entry) continue;
    const reset = entry.resetAt ? Date.parse(entry.resetAt) : NaN;
    const usedPercent = clampPercent(entry.usedRatio * 100);
    // monthCode is Kimi Code's share of monthTotal, not a second allowance.
    const codeRatio = id === "monthTotal" ? usages.monthCode?.usedRatio : undefined;
    windows.push({
      id: `kimi_${id}`,
      kind,
      label,
      usedPercent,
      windowDurationMins: duration,
      ...(codeRatio === undefined
        ? {}
        : { kimiCodeUsedPercent: Math.min(usedPercent, clampPercent(codeRatio * 100)) }),
      ...(Number.isFinite(reset)
        ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset)) }
        : {}),
    });
  }
  return windows;
}

const readKimiUsageLimits = Effect.fn("KimiUsage.limits")(function* (
  settings: AcpRegistrySettings,
  environment: NodeJS.ProcessEnv,
  catalog: AcpRegistryCatalog["Service"],
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const failed = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  return yield* Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const home = yield* kimiCodeHome(environment);
    if (!path.isAbsolute(home)) return unsupported;
    const credentials = path.join(home, "credentials");
    if (!(yield* fs.exists(credentials))) return unsupported;
    const files = yield* fs.readDirectory(credentials);
    if (!files.some((name) => /^kimi-code(?:-env-[a-f0-9]{16})?\.json$/u.test(name)))
      return unsupported;

    const request = yield* openKimiApi(settings, environment, catalog, home).pipe(
      Effect.catchTags({
        AcpRegistryOperationError: (error) =>
          error.reason === "providers_unsupported" ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (!request) return unsupported;
    const result = yield* request("oauth/usage").pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(UsageResponse)),
    );
    const windows = kimiUsageWindows(result.data.quota.usages);
    return windows.length ? makeUsageLimits({ checkedAt, windows }) : unsupported;
  }).pipe(
    Effect.timeout("12 seconds"),
    Effect.scoped,
    Effect.orElseSucceed(() => failed),
  );
});

/** The usage lookup for an enabled Kimi Code instance, gated by the user's usage access. */
export const makeKimiUsageLimitsCheck = Effect.fnUntraced(function* (input: {
  readonly settings: AcpRegistrySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly catalog: AcpRegistryCatalog["Service"];
  readonly usageAccess: Effect.Effect<boolean> | undefined;
}) {
  if (!input.settings.enabled || !isKimiCode(input.settings)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const check: Effect.Effect<ServerProviderUsageLimits> = withUsageAccess(
    input.usageAccess ?? Effect.succeed(false),
    readKimiUsageLimits(input.settings, input.environment, input.catalog),
  ).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provide(FetchHttpClient.layer),
  );
  return check;
});

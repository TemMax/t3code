import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { AcpRegistrySettings } from "../settings.ts";
import type { AcpRegistryCatalog } from "./AcpRegistrySupport.ts";
import { kimiCodeHome } from "./kimiUsage.ts";

const decodeReady = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      origin: Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u)),
      token: Schema.NonEmptyString,
    }),
  ),
);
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

export const readKimiUsageLimits = Effect.fn("KimiUsage.limits")(function* (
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

    // KAP owns OAuth refresh and region selection. Its ephemeral server only reads
    // account usage and never opens or takes over an ACP session.
    const { spawn } = yield* catalog.resolve(settings, home, environment);
    if (spawn.args.at(-1) !== "acp") return unsupported;
    const args = [
      ...spawn.args.slice(0, -1),
      "web",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--json",
    ];
    const env = spawn.env ?? environment;
    const launch = yield* resolveSpawnCommand(spawn.command, args, { env });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(launch.command, launch.args, {
        cwd: home,
        env,
        shell: launch.shell,
        stdin: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const first = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
    const ready = Option.flatMap(first, decodeReady);
    if (Option.isNone(ready)) return failed;
    const { origin, token } = ready.value;
    const client = yield* HttpClient.HttpClient;
    const result = yield* client
      .execute(
        HttpClientRequest.get(`${origin}/api/v1/oauth/usage`).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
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

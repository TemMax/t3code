import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { AcpRegistrySettings } from "../settings.ts";
import type { AcpRegistryCatalog } from "./AcpRegistrySupport.ts";

const decodeReady = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      origin: Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u)),
      token: Schema.NonEmptyString,
    }),
  ),
);

/** A short-lived loopback KAP process. No session is opened or taken over. */
export const openKimiApi = Effect.fn("KimiApi.open")(function* (
  settings: AcpRegistrySettings,
  environment: NodeJS.ProcessEnv,
  catalog: AcpRegistryCatalog["Service"],
  home: string,
) {
  const { spawn } = yield* catalog.resolve(settings, home, environment);
  if (spawn.args.at(-1) !== "acp")
    return yield* new AcpRegistryOperationError({
      reason: "providers_unsupported",
      message: "Kimi requires an ACP command ending in acp.",
    });
  const args = [...spawn.args.slice(0, -1), "web", "--host", "127.0.0.1", "--port", "0", "--json"];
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
  if (Option.isNone(ready))
    return yield* new AcpRegistryOperationError({
      reason: "runner_unavailable",
      message: "Kimi did not report a loopback address.",
    });
  const { origin, token } = ready.value;
  const client = yield* HttpClient.HttpClient;

  return (route: "oauth/usage" | "models" | "config", body?: unknown) => {
    const url = `${origin}/api/v1/${route}`;
    const request =
      body === undefined
        ? HttpClientRequest.get(url)
        : HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body));
    return client
      .execute(request.pipe(HttpClientRequest.bearerToken(token)))
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );
  };
});

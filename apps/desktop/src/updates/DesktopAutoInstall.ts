import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

export const AUTO_INSTALL_MIN_SYSTEM_IDLE_SECONDS = 5 * 60;
/** Windows report on change and every minute; a closed window's report expires after this. */
export const AGENT_ACTIVITY_REPORT_TTL_MS = 3 * 60 * 1000;

export interface AgentActivityReport {
  readonly busy: boolean;
  readonly reportedAtMs: number;
}

export interface AutoInstallInput {
  readonly enabled: boolean;
  readonly state: DesktopUpdateState;
  readonly reports: ReadonlyArray<AgentActivityReport>;
  readonly nowMs: number;
  readonly systemIdleSeconds: number;
  readonly attemptedVersions: ReadonlySet<string>;
}

// DesktopUpdates owns the download, so the broken-update retry budget applies to it too.
export type AutoInstallStep =
  | { readonly action: "install"; readonly version: string }
  | { readonly action: "wait" };

const WAIT: AutoInstallStep = { action: "wait" };

export function nextAutoInstallStep(input: AutoInstallInput): AutoInstallStep {
  const { state } = input;
  if (!input.enabled || !state.enabled) return WAIT;
  if (state.status !== "downloaded" || state.downloadedVersion === null) return WAIT;
  // A failed install retries only when the user asks; repeating it would restart backends in a loop.
  if (
    state.downloadedVersion === state.notAppliedVersion ||
    input.attemptedVersions.has(state.downloadedVersion)
  ) {
    return WAIT;
  }

  const fresh = input.reports.filter(
    (report) => input.nowMs - report.reportedAtMs <= AGENT_ACTIVITY_REPORT_TTL_MS,
  );
  if (fresh.length === 0 || fresh.some((report) => report.busy)) return WAIT;
  if (input.systemIdleSeconds < AUTO_INSTALL_MIN_SYSTEM_IDLE_SECONDS) return WAIT;
  return { action: "install", version: state.downloadedVersion };
}

const AUTO_INSTALL_TICK = "1 minute";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-auto-install");

export class DesktopAutoInstall extends Context.Service<
  DesktopAutoInstall,
  {
    readonly reportAgentActivity: (windowId: number, busy: boolean) => Effect.Effect<void>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/updates/DesktopAutoInstall") {}

/** @public */
export const make = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const desktopState = yield* DesktopState.DesktopState;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const reportsRef = yield* Ref.make<ReadonlyMap<number, AgentActivityReport>>(new Map());
  const attemptedRef = yield* Ref.make<ReadonlySet<string>>(new Set());

  const enabled = DesktopClientSettings.autoInstallDesktopUpdates(clientSettings);

  const tick = Effect.gen(function* () {
    const step = nextAutoInstallStep({
      enabled: yield* enabled,
      state: yield* updates.getState,
      reports: [...(yield* Ref.get(reportsRef)).values()],
      nowMs: yield* Clock.currentTimeMillis,
      systemIdleSeconds: yield* powerMonitor.getSystemIdleTime,
      attemptedVersions: yield* Ref.get(attemptedRef),
    });
    if (step.action !== "install") return;
    if (!DesktopState.canDiscardTeamDrafts(desktopState, "unattended")) return;
    yield* Ref.update(attemptedRef, (versions) => new Set([...versions, step.version]));
    yield* logInfo("installing update automatically", { version: step.version });
    yield* updates.installPrepared(step.version, "unattended");
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("automatic update tick failed", {
        cause: DesktopUpdates.describeUpdateErrorCause(cause),
      }),
    ),
    Effect.withSpan("desktop.autoInstall.tick"),
  );

  return DesktopAutoInstall.of({
    reportAgentActivity: Effect.fn("desktop.autoInstall.reportAgentActivity")(function* (
      windowId: number,
      busy: boolean,
    ) {
      const reportedAtMs = yield* Clock.currentTimeMillis;
      yield* Ref.update(reportsRef, (reports) => {
        const next = new Map(
          [...reports].filter(
            ([, report]) => reportedAtMs - report.reportedAtMs <= AGENT_ACTIVITY_REPORT_TTL_MS,
          ),
        );
        next.set(windowId, { busy, reportedAtMs });
        return next;
      });
    }),
    start: tick.pipe(
      Effect.repeat(Schedule.spaced(AUTO_INSTALL_TICK)),
      Effect.forkScoped,
      Effect.asVoid,
    ),
  });
});

export const layer = Layer.effect(DesktopAutoInstall, make);

# Product analytics

This fork has none. Upstream's usage events, error reports, relay traces, mobile crash reports (`expo-observe`) and agent feedback are removed rather than switched off, so no setting, environment variable or bug can turn them back on. The [user doc](../user/telemetry.md) says what still leaves the machine.

- **Do not resolve an upstream merge by taking the telemetry side.** Files deleted here come back as modify/delete conflicts; keep them deleted and drop new call sites. [`fork-no-telemetry.test.ts`](../../scripts/fork-no-telemetry.test.ts) fails when a known sender returns. A new kind of sender needs a new marker there.
- **Some names stay on purpose.** `resourceTelemetry` is the local process monitor. `telemetryChannel` is the build channel, used in the user's own OTLP export and by managed policy. OTLP export goes only to endpoints the user sets.
- **Stored data keeps its schemas.** `feedback_request` turn items and the feedback migrations stay, so threads and databases written by an older or official build still open. The item renders as a plain work row.
- **Managed policies written for upstream must load.** A policy this build cannot read stops the server, so `limits.telemetry` and the `agentFeedback` setting are accepted and have no effect.
- **A host learns only `clientSurface` and `connectionMethod` from the socket URL.** Do not add device, version or account fields back: an official host would put them in its own events.

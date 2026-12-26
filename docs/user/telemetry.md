# Usage data and diagnostics

This build of T3 Code sends no usage data. There is no telemetry to turn off: the code that sent usage events, error reports, connection traces, mobile crash reports and agent feedback has been removed.

It is a fork. The official T3 Code apps do send usage data. A computer that runs an official build, or a build of this fork from before v0.1.18, keeps sending until you update it, also while you use it from a newer app. On such a computer, choose **Off** in **Settings → General → Privacy & telemetry**, or set `T3CODE_TELEMETRY_ENABLED=false`.

## What still leaves your computer

- **Requests to your providers.** Each provider's CLI can have telemetry of its own, which T3 Code does not control. T3 Code passes `DO_NOT_TRACK` from your shell on to it. Codex's `/feedback` command sends a report to OpenAI.
- **Features you use**, such as update checks, Git hosting, MCP servers and [T3 Connect](./remote-access.md). A computer you pair with learns the kind of device and app you use, for its list of paired devices.
- **Agent activity.** With T3 Connect, **Settings → Sharing & access → Publish agent activity** sends project and thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). Turn it off on the host if you don't want it.

## What stays on your computer

- Logs and local traces, which `t3 trace` and **Settings → Maintenance → Diagnostics** read.
- Startup crash details on the phone. **Copy crash report** in **Settings → About T3 Code → Diagnostics** copies them for you to share. Read the report before you share it.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is off until you set an endpoint.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.

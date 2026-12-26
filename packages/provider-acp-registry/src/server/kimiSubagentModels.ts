import {
  AcpRegistryOperationError,
  type AcpSubagentModelsInput,
  AcpSubagentModelsResult,
  type AcpSubagentPool,
} from "@t3tools/contracts/acpRegistry";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { AcpRegistrySettings } from "../settings.ts";
import type { AcpRegistryCatalog } from "./AcpRegistrySupport.ts";
import { openKimiApi } from "./kimiApi.ts";
import { kimiCodeHome } from "./kimiUsage.ts";

const decodeResult = Schema.decodeEffect(AcpSubagentModelsResult);
const isOperationError = Schema.is(AcpRegistryOperationError);
const Catalog = Schema.Struct({
  data: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        model: Schema.NonEmptyString,
        display_name: Schema.optional(Schema.String),
        support_efforts: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  }),
});
const Section = Schema.Struct({
  defaultModel: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  models: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  defaultEffort: Schema.optional(Schema.String),
});
type Section = typeof Section.Type;
// Kimi reads the patch in snake case and answers in camel case.
const Config = Schema.Struct({
  data: Schema.Struct({
    secondary_model: Schema.optional(Section),
    loop_control: Schema.optional(
      Schema.Struct({ compactionTriggerRatio: Schema.optional(Schema.Number) }),
    ),
  }),
});
// Kimi Code 2.10.1 compacts at 85% of the context window unless its config says otherwise.
const DEFAULT_AUTO_COMPACT_PERCENT = 85;
const autoCompactPercentOf = (config: typeof Config.Type) =>
  Math.round(
    (config.data.loop_control?.compactionTriggerRatio ?? DEFAULT_AUTO_COMPACT_PERCENT / 100) * 100,
  );

const failure = (message: string) =>
  new AcpRegistryOperationError({ reason: "provider_configuration_failed", message });

function poolFromSection(section?: Section): AcpSubagentPool {
  const defaultModel = section?.defaultModel ?? section?.model;
  if (!defaultModel) return null;
  return {
    defaultModel,
    models: section?.models ? Object.keys(section.models) : [defaultModel],
    effort: section?.defaultEffort ?? null,
  };
}

function samePool(a: AcpSubagentPool, b: AcpSubagentPool) {
  return a === null || b === null
    ? a === b
    : a.defaultModel === b.defaultModel &&
        a.effort === b.effort &&
        a.models.length === b.models.length &&
        a.models.every((id) => b.models.includes(id));
}

export function validSubagentPool(
  models: AcpSubagentModelsResult["models"],
  pool: AcpSubagentPool,
) {
  if (!pool) return true;
  return (
    pool.models.includes(pool.defaultModel) &&
    new Set(pool.models).size === pool.models.length &&
    pool.models.every((id) =>
      models.some((m) => m.id === id && (pool.effort === null || m.efforts.includes(pool.effort))),
    )
  );
}

export const configureKimiSubagents = Effect.fn("KimiApi.subagentModels")(function* (
  settings: AcpRegistrySettings,
  environment: NodeJS.ProcessEnv,
  catalog: AcpRegistryCatalog["Service"],
  change: AcpSubagentModelsInput["change"],
) {
  return yield* Effect.gen(function* () {
    const home = yield* kimiCodeHome(environment);
    const path = yield* Path.Path;
    if (!path.isAbsolute(home)) return yield* failure("Set KIMI_CODE_HOME to an absolute path.");
    const request = yield* openKimiApi(settings, environment, catalog, home);
    const patch = (body?: unknown) =>
      request("config", body).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Config)),
        Effect.timeout("5 seconds"),
      );
    const config = (section?: Section | null) =>
      patch(section === undefined ? undefined : { secondary_model: section }).pipe(
        Effect.map((response) => response.data.secondary_model),
      );
    const loaded = yield* patch();
    const section = loaded.data.secondary_model;
    const available = yield* request("models").pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Catalog)),
    );
    const models = available.data.items.map((item) => ({
      id: item.model,
      name: item.display_name || item.model,
      efforts: item.support_efforts ?? [],
    }));
    const pool = poolFromSection(section);
    if (section?.models && !pool)
      return yield* failure("The Kimi subagent model pool has no default. Check config.toml.");
    // An out-of-range value in config.toml is Kimi's to report, so the setting stays hidden.
    const percent = (config: typeof Config.Type) => {
      const value = autoCompactPercentOf(config);
      return value >= 50 && value <= 99 ? { autoCompactPercent: value } : {};
    };
    if (!change) return yield* decodeResult({ models, pool, ...percent(loaded) });
    if (!samePool(change.expected, pool))
      return yield* failure("Kimi settings changed. Reload the model list and try again.");
    const next = change.pool;
    if (!validSubagentPool(models, next))
      return yield* failure(
        "Choose configured Kimi models and a reasoning effort supported by all of them.",
      );
    const compacted =
      change.autoCompactPercent === undefined ||
      change.autoCompactPercent === autoCompactPercentOf(loaded)
        ? loaded
        : yield* patch({
            loop_control: { compaction_trigger_ratio: change.autoCompactPercent / 100 },
          });
    if (
      change.autoCompactPercent !== undefined &&
      autoCompactPercentOf(compacted) !== change.autoCompactPercent
    )
      return yield* failure("Kimi returned a different auto-compact setting. Reload to review it.");
    if (samePool(next, pool)) return yield* decodeResult({ models, pool, ...percent(compacted) });
    const updated =
      next === null
        ? null
        : {
            defaultModel: next.defaultModel,
            models: Object.fromEntries(
              next.models.map((id) => [
                id,
                section?.models && Object.hasOwn(section.models, id)
                  ? (section.models[id] ?? "")
                  : "",
              ]),
            ),
            ...(next.effort ? { defaultEffort: next.effort } : {}),
          };
    // KAP merges nested maps. Dropping aliases or effort requires clearing just
    // this section first. Finish both writes even if the client disconnects.
    const clearFirst =
      next !== null &&
      section !== undefined &&
      (section.model !== undefined ||
        (section.defaultEffort !== undefined && next.effort === null) ||
        Object.keys(section.models ?? {}).some((id) => !next.models.includes(id)));
    const saved = yield* Effect.gen(function* () {
      if (clearFirst) yield* config(null);
      return yield* config(updated).pipe(
        Effect.catch((error) =>
          clearFirst && section
            ? config(section).pipe(Effect.andThen(Effect.fail(error)))
            : Effect.fail(error),
        ),
      );
    }).pipe(Effect.uninterruptible);
    const applied = poolFromSection(saved);
    if (!samePool(applied, next))
      return yield* failure("Kimi returned different subagent settings. Reload to review them.");
    return yield* decodeResult({ models, pool: applied, ...percent(compacted) });
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.scoped,
    Effect.mapError((error) =>
      isOperationError(error)
        ? error
        : failure(
            "Could not access Kimi subagent settings. Check the CLI version and configuration.",
          ),
    ),
  );
});

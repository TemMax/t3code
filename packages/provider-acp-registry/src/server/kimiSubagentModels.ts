import {
  AcpRegistryOperationError,
  type AcpSubagentModelsInput,
  AcpSubagentModelsResult,
  type AcpSubagentPool,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClientResponse } from "effect/http";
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
const Config = Schema.Struct({
  data: Schema.Struct({ secondary_model: Schema.optional(Section) }),
});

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
    const config = (section?: Section | null) =>
      request("config", section === undefined ? undefined : { secondary_model: section }).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Config)),
        Effect.map((response) => response.data.secondary_model),
        Effect.timeout("5 seconds"),
      );
    const section = yield* config();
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
    const current = yield* decodeResult({ models, pool });
    if (!change) return current;
    if (!samePool(change.expected, pool))
      return yield* failure("Kimi settings changed. Reload the model list and try again.");
    const next = change.pool;
    if (!validSubagentPool(models, next))
      return yield* failure(
        "Choose configured Kimi models and a reasoning effort supported by all of them.",
      );
    if (samePool(next, pool)) return current;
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
    return { models, pool: applied };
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

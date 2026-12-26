import type { AcpSubagentModelsResult, AcpSubagentPool } from "@t3tools/contracts/acpRegistry";
import { msg, type M } from "gt-i18n";

export function subagentModelLabels(m: M) {
  return {
    settings: m(msg("Kimi Code settings")),
    title: m(msg("Subagent models")),
    autoCompact: m(msg("Auto-compact at")),
    autoCompactHint: m(
      msg(
        "Kimi Code compacts the conversation on its own once the context window is this full. Its default is 85%.",
      ),
    ),
    configure: m(msg("Configure")),
    inherit: m(msg("Use the main model")),
    warning: m(
      msg(
        "Without a model pool, subagents use the main model. A costly model can drain your quota quickly.",
      ),
    ),
    scope: m(
      msg(
        "Saving changes Kimi Code settings for all clients using this configuration. Start a new thread to use the changes.",
      ),
    ),
    defaultModel: m(msg("Default model")),
    additional: m(msg("Other models the agent can choose")),
    reasoning: m(msg("Reasoning effort")),
    auto: m(msg("Model default")),
    save: m(msg("Save")),
    cancel: m(msg("Cancel")),
    loading: m(msg("Loading…")),
    reload: m(msg("Reload")),
    unavailable: m(
      msg("Could not load or save subagent models. Reload and check your Kimi Code configuration."),
    ),
  };
}

/** The auto-compact thresholds on offer, plus the configured one when it is none of them. */
export function autoCompactPercentOptions(configured: number): readonly number[] {
  const offered = [50, 60, 70, 80, 85, 90];
  return offered.includes(configured)
    ? offered
    : [...offered, configured].sort((left, right) => left - right);
}

export function subagentModelEditor(data: AcpSubagentModelsResult, pool: AcpSubagentPool) {
  const available = new Map(data.models.map((model) => [model.id, model.efforts]));
  function commonEfforts(ids: readonly string[]) {
    const first = ids[0];
    return first
      ? (available.get(first) ?? []).filter((effort) =>
          ids.every((id) => available.get(id)?.includes(effort)),
        )
      : [];
  }
  function update(defaultModel: string, models: readonly string[]): AcpSubagentPool {
    const effort = pool?.effort;
    return {
      defaultModel,
      models,
      effort: effort && commonEfforts(models).includes(effort) ? effort : null,
    };
  }
  const efforts = commonEfforts(pool?.models ?? []);
  const original = data.pool;
  return {
    efforts,
    valid:
      !pool ||
      (pool.models.includes(pool.defaultModel) &&
        pool.models.every((id) => available.has(id)) &&
        (!pool.effort || efforts.includes(pool.effort))),
    dirty:
      pool?.defaultModel !== original?.defaultModel ||
      pool?.effort !== original?.effort ||
      pool?.models.length !== original?.models.length ||
      (pool?.models.some((id) => !original?.models.includes(id)) ?? false),
    chooseDefault(id: string): AcpSubagentPool {
      if (!id) return null;
      if (!pool || pool.models.length === 1) return update(id, [id]);
      return update(id, pool.models.includes(id) ? pool.models : [...pool.models, id]);
    },
    toggle(id: string): AcpSubagentPool {
      if (!pool || pool.defaultModel === id) return pool;
      return update(
        pool.defaultModel,
        pool.models.includes(id)
          ? pool.models.filter((other) => other !== id)
          : [...pool.models, id],
      );
    },
  };
}

export function subagentTokenLabel(usage: { inputTokens: number; outputTokens: number }, m: M) {
  return m(
    msg`${{ input: usage.inputTokens.toLocaleString() }} in · ${{ output: usage.outputTokens.toLocaleString() }} out`,
  );
}

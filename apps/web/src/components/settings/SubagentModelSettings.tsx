import { useAtomValue } from "@effect/atom-react";
import {
  autoCompactPercentOptions,
  subagentModelEditor,
  subagentModelLabels,
} from "@t3tools/client-runtime/state/subagent-models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AcpSubagentModelsResult, AcpSubagentPool } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsSection, SettingsRow } from "./settingsLayout";

function ModelChoice(props: {
  title: string;
  description?: string;
  options: readonly { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return (
    <SettingsRow
      title={props.title}
      description={props.description}
      control={
        <Select
          items={props.options}
          value={props.value}
          disabled={props.disabled}
          onValueChange={(value) => {
            if (value !== null) props.onChange(value);
          }}
        >
          <SelectTrigger aria-label={props.title} size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {props.options.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function SubagentModelSettings({
  environmentId,
  instanceId,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId;
}) {
  const m = useMessages();
  const labels = subagentModelLabels(m);
  const allowed = useAtomValue(serverEnvironment.acpSubagentModels.permissionAtom(environmentId));
  const command = useAtomCommand(serverEnvironment.acpSubagentModels, { reportFailure: false });
  const [data, setData] = useState<AcpSubagentModelsResult | null>(null);
  const [pool, setPool] = useState<AcpSubagentPool>(null);
  const [autoCompactPercent, setAutoCompactPercent] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!allowed) return null;
  async function submit(save: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await command({
      environmentId,
      input: {
        instanceId,
        ...(data && save
          ? {
              change: {
                expected: data.pool,
                pool,
                ...(autoCompactPercent === undefined ||
                autoCompactPercent === data.autoCompactPercent
                  ? {}
                  : { autoCompactPercent }),
              },
            }
          : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setData(result.value);
      setPool(result.value.pool);
      setAutoCompactPercent(result.value.autoCompactPercent);
    } else {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : labels.unavailable);
    }
  }
  const editor = data && subagentModelEditor(data, pool);
  const options =
    data?.models.map((model) => ({
      value: model.id,
      label: data.models.some((other) => other.name === model.name && other.id !== model.id)
        ? `${model.name} (${model.id})`
        : model.name,
    })) ?? [];
  return (
    <SettingsSection title={labels.settings}>
      {!data || !editor ? (
        <>
          <SettingsRow
            title={labels.title}
            description={labels.warning}
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void submit(false)}
              >
                {busy ? labels.loading : error ? labels.reload : labels.configure}
              </Button>
            }
          />
          <SettingsRow title={labels.autoCompact} description={labels.autoCompactHint} />
        </>
      ) : (
        <>
          {autoCompactPercent === undefined ? null : (
            <ModelChoice
              title={labels.autoCompact}
              description={labels.autoCompactHint}
              value={String(autoCompactPercent)}
              options={autoCompactPercentOptions(data.autoCompactPercent ?? autoCompactPercent).map(
                (percent) => ({ value: String(percent), label: `${percent}%` }),
              )}
              onChange={(value) => setAutoCompactPercent(Number(value))}
              disabled={busy}
            />
          )}
          <ModelChoice
            title={labels.title}
            description={labels.defaultModel}
            value={pool?.defaultModel ?? ""}
            options={[{ value: "", label: labels.inherit }, ...options]}
            onChange={(value) => setPool(editor.chooseDefault(value))}
            disabled={busy}
          />
          {pool && options.length > 1 ? (
            <SettingsRow title={labels.additional}>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {options
                  .filter((item) => item.value !== pool.defaultModel)
                  .map((item) => (
                    <label key={item.value} className="inline-flex items-center gap-2 text-sm">
                      <Checkbox
                        disabled={busy}
                        checked={pool.models.includes(item.value)}
                        onCheckedChange={() => setPool(editor.toggle(item.value))}
                      />
                      {item.label}
                    </label>
                  ))}
              </div>
            </SettingsRow>
          ) : null}
          {pool && (editor.efforts.length > 0 || pool.effort) ? (
            <ModelChoice
              title={labels.reasoning}
              value={pool.effort ?? ""}
              options={[
                { value: "", label: labels.auto },
                ...editor.efforts.map((value) => ({ value, label: value })),
              ]}
              disabled={busy}
              onChange={(value) => setPool({ ...pool, effort: value || null })}
            />
          ) : null}
          <div className="space-y-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
            {data.models.length === 0 ? <p role="alert">{labels.unavailable}</p> : null}
            {!pool ? <p className="text-warning-foreground">{labels.warning}</p> : null}
            <p>{labels.scope}</p>
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setData(null);
                  setError(null);
                }}
              >
                {labels.cancel}
              </Button>
              {error ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void submit(false)}
                >
                  {labels.reload}
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={
                  busy ||
                  !editor.valid ||
                  !(editor.dirty || autoCompactPercent !== data.autoCompactPercent)
                }
                onClick={() => void submit(true)}
              >
                {busy ? labels.loading : labels.save}
              </Button>
            </div>
          </div>
        </>
      )}
      {error ? (
        <p role="alert" className="px-4 pb-3 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </SettingsSection>
  );
}

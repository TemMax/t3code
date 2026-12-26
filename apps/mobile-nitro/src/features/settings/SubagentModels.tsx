import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  autoCompactPercentOptions,
  subagentModelEditor,
  subagentModelLabels,
} from "@t3tools/client-runtime/state/subagent-models";
import type {
  AcpSubagentModelsInput,
  AcpSubagentModelsResult,
  AcpSubagentPool,
} from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ChoiceRow, TextBlock, ToggleRow } from "./controls.tsx";

type Loaded = {
  readonly data: AcpSubagentModelsResult;
  readonly draft: AcpSubagentPool;
  readonly autoCompactPercent: number | undefined;
};

/** apps/mobile's SubagentModels: the provider's own subagents' model pool, on request only. */
export function SubagentModels(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const m = useMessages();
  const labels = subagentModelLabels(m);
  const canManage = useAtomValue(
    serverEnvironment.acpSubagentModels.permissionAtom(props.environmentId),
  );
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canManage) return null;

  const request = async (change?: AcpSubagentModelsInput["change"]) => {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.acpSubagentModels, {
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, ...(change ? { change } : {}) },
    });
    setPending(false);
    if (result._tag === "Success") {
      setLoaded({
        data: result.value,
        draft: result.value.pool,
        autoCompactPercent: result.value.autoCompactPercent,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? labels.unavailable)
        : labels.unavailable,
    );
  };
  const cancel = () => {
    setOpen(false);
    setLoaded(null);
    setError(null);
  };

  if (!open) {
    return (
      <GroupedSection title={labels.settings}>
        <ActionRow
          icon="brain"
          title={labels.configure}
          onPress={() => {
            setOpen(true);
            void request();
          }}
        />
      </GroupedSection>
    );
  }
  const failure = error === null ? null : <TextBlock lines={[error]} tone="danger" />;
  const reload = (
    <ActionRow
      icon="arrow.clockwise"
      title={labels.reload}
      busyTitle={labels.loading}
      busy={pending && loaded === null}
      disabled={pending}
      onPress={() => void request()}
    />
  );
  const cancelRow = (
    <ActionRow icon="xmark" title={labels.cancel} disabled={pending} onPress={cancel} />
  );
  if (loaded === null) {
    return (
      <GroupedSection title={labels.settings}>
        {failure}
        {reload}
        {cancelRow}
      </GroupedSection>
    );
  }

  const { data, draft, autoCompactPercent } = loaded;
  const editor = subagentModelEditor(data, draft);
  const setDraft = (pool: AcpSubagentPool) => setLoaded({ ...loaded, draft: pool });
  const nameOf = (id: string) => data.models.find((model) => model.id === id)?.name || id;
  return (
    <GroupedSection title={labels.settings} footer={labels.scope}>
      {autoCompactPercent === undefined ? null : (
        <>
          <TextBlock title={labels.autoCompact} lines={[labels.autoCompactHint]} />
          {autoCompactPercentOptions(data.autoCompactPercent ?? autoCompactPercent).map(
            (percent) => (
              <ChoiceRow
                key={percent}
                title={`${percent}%`}
                selected={autoCompactPercent === percent}
                disabled={pending}
                onPress={() => setLoaded({ ...loaded, autoCompactPercent: percent })}
              />
            ),
          )}
        </>
      )}
      <TextBlock title={labels.title} lines={[]} />
      {data.models.length === 0 ? (
        <TextBlock lines={[labels.unavailable]} />
      ) : (
        <>
          <TextBlock lines={[labels.defaultModel]} />
          <ChoiceRow
            title={labels.inherit}
            selected={draft === null}
            disabled={pending}
            onPress={() => setDraft(editor.chooseDefault(""))}
          />
          {data.models.map((model) => (
            <ChoiceRow
              key={model.id}
              title={nameOf(model.id)}
              {...(model.name && model.name !== model.id ? { description: model.id } : {})}
              selected={draft?.defaultModel === model.id}
              disabled={pending}
              onPress={() => setDraft(editor.chooseDefault(model.id))}
            />
          ))}
          {draft === null ? (
            <TextBlock lines={[labels.warning]} tone="danger" />
          ) : (
            <>
              {data.models.length > 1 ? <TextBlock lines={[labels.additional]} /> : null}
              {data.models
                .filter((model) => model.id !== draft.defaultModel)
                .map((model) => (
                  <ToggleRow
                    key={model.id}
                    title={nameOf(model.id)}
                    value={draft.models.includes(model.id)}
                    disabled={pending}
                    onChange={() => setDraft(editor.toggle(model.id))}
                  />
                ))}
              {editor.efforts.length > 0 ? (
                <>
                  <TextBlock lines={[labels.reasoning]} />
                  {[null, ...editor.efforts].map((effort) => (
                    <ChoiceRow
                      key={effort ?? ""}
                      title={effort ?? labels.auto}
                      selected={draft.effort === effort}
                      disabled={pending}
                      onPress={() => setDraft({ ...draft, effort })}
                    />
                  ))}
                </>
              ) : null}
            </>
          )}
        </>
      )}
      {failure}
      <ActionRow
        icon="checkmark"
        title={labels.save}
        busyTitle={labels.loading}
        busy={pending}
        disabled={
          !editor.valid || !(editor.dirty || autoCompactPercent !== data.autoCompactPercent)
        }
        onPress={() =>
          void request({
            expected: data.pool,
            pool: draft,
            ...(autoCompactPercent === undefined || autoCompactPercent === data.autoCompactPercent
              ? {}
              : { autoCompactPercent }),
          })
        }
      />
      {error === null ? null : reload}
      {cancelRow}
    </GroupedSection>
  );
}

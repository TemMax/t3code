import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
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
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type Loaded = {
  readonly data: AcpSubagentModelsResult;
  readonly draft: AcpSubagentPool;
  readonly autoCompactPercent: number | undefined;
};

/** Which models the provider's own subagents may run on; loaded and saved only on request. */
export function SubagentModels(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const messages = useMessages();
  const labels = subagentModelLabels(messages);
  const canManage = useAtomValue(
    serverEnvironment.acpSubagentModels.permissionAtom(props.environmentId),
  );
  const command = useAtomCommand(serverEnvironment.acpSubagentModels, {
    reportFailure: false,
    reportDefect: false,
  });
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canManage) return null;

  async function request(change?: AcpSubagentModelsInput["change"]) {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await command({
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
        ? (errorDisplayMessage(failure, messages) ?? labels.unavailable)
        : labels.unavailable,
    );
  }

  if (!open) {
    return (
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="brain"
          label={labels.settings}
          description={labels.configure}
          onPress={() => {
            setOpen(true);
            void request();
          }}
        />
      </View>
    );
  }

  const cancel = () => {
    setOpen(false);
    setLoaded(null);
    setError(null);
  };
  const failure = error ? (
    <View className="gap-2 px-4 pb-3">
      <Text accessibilityRole="alert" className="text-danger-foreground">
        {error}
      </Text>
    </View>
  ) : null;
  if (!loaded) {
    return (
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="arrow.clockwise"
          label={pending ? labels.loading : labels.reload}
          loading={pending}
          onPress={() => void request()}
        />
        {failure}
        <ListActionRow icon="xmark" label={labels.cancel} disabled={pending} onPress={cancel} />
      </View>
    );
  }

  const { data, draft, autoCompactPercent } = loaded;
  const editor = subagentModelEditor(data, draft);
  const setDraft = (pool: AcpSubagentPool) => setLoaded({ ...loaded, draft: pool });
  const nameOf = (id: string) => data.models.find((model) => model.id === id)?.name || id;
  const heading = (text: string) => (
    <Text textRole="footnote" className="px-4 pt-3 pb-1 text-foreground-muted">
      {text}
    </Text>
  );
  return (
    <View className="border-t border-border-subtle">
      {heading(labels.settings)}
      <Text textRole="footnote" className="px-4 pb-1 text-foreground-muted">
        {labels.scope}
      </Text>
      {autoCompactPercent === undefined ? null : (
        <>
          {heading(labels.autoCompact)}
          <Text textRole="footnote" className="px-4 pb-1 text-foreground-muted">
            {labels.autoCompactHint}
          </Text>
          {autoCompactPercentOptions(data.autoCompactPercent ?? autoCompactPercent).map(
            (percent, index) => (
              <ListChoiceRow
                key={percent}
                label={`${percent}%`}
                selected={autoCompactPercent === percent}
                disabled={pending}
                separated={index > 0}
                onPress={() => setLoaded({ ...loaded, autoCompactPercent: percent })}
              />
            ),
          )}
        </>
      )}
      {heading(labels.title)}
      {data.models.length === 0 ? (
        <Text className="px-4 py-2 text-foreground-muted">{labels.unavailable}</Text>
      ) : (
        <>
          {heading(labels.defaultModel)}
          <ListChoiceRow
            label={labels.inherit}
            selected={draft === null}
            disabled={pending}
            onPress={() => setDraft(editor.chooseDefault(""))}
          />
          {data.models.map((model) => (
            <ListChoiceRow
              key={model.id}
              label={nameOf(model.id)}
              description={model.name && model.name !== model.id ? model.id : undefined}
              selected={draft?.defaultModel === model.id}
              disabled={pending}
              onPress={() => setDraft(editor.chooseDefault(model.id))}
              separated
            />
          ))}
          {draft === null ? (
            <Text accessibilityRole="alert" className="px-4 py-2 text-warning-foreground">
              {labels.warning}
            </Text>
          ) : (
            <>
              {data.models.length > 1 ? heading(labels.additional) : null}
              {data.models
                .filter((model) => model.id !== draft.defaultModel)
                .map((model) => (
                  <RowPressable
                    key={model.id}
                    accessibilityRole="switch"
                    accessibilityLabel={nameOf(model.id)}
                    accessibilityState={{
                      checked: draft.models.includes(model.id),
                      disabled: pending,
                    }}
                    disabled={pending}
                    onPress={() => setDraft(editor.toggle(model.id))}
                  >
                    <ListRowLayout
                      label={nameOf(model.id)}
                      disabled={pending}
                      accessory={
                        <View
                          pointerEvents="none"
                          accessibilityElementsHidden
                          importantForAccessibility="no-hide-descendants"
                        >
                          <ThemedSwitch
                            value={draft.models.includes(model.id)}
                            disabled={pending}
                          />
                        </View>
                      }
                    />
                  </RowPressable>
                ))}
              {editor.efforts.length > 0 ? (
                <>
                  {heading(labels.reasoning)}
                  {[null, ...editor.efforts].map((effort, index) => (
                    <ListChoiceRow
                      key={effort ?? ""}
                      label={effort ?? labels.auto}
                      selected={draft.effort === effort}
                      disabled={pending}
                      separated={index > 0}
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
      <ListActionRow
        icon="checkmark"
        label={pending ? labels.loading : labels.save}
        loading={pending}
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
      {error ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={labels.reload}
          disabled={pending}
          onPress={() => void request()}
        />
      ) : null}
      <ListActionRow icon="xmark" label={labels.cancel} disabled={pending} onPress={cancel} />
    </View>
  );
}

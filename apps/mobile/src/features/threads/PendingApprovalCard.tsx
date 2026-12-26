import { Button } from "../../components/ui/Button";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isTeamFlowApprovalRequestId } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts/providerPolicy";
import {
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  teamFlowApprovalStepName,
  teamFlowScriptApproval,
} from "@t3tools/client-runtime/team-flows";
import { useEnvironmentScope } from "../../state/session";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => Promise<unknown>;
  /** The thread the approval waits on, which names a team flow approval's step. */
  readonly threadRef?: ScopedThreadRef | null;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const locale = useFormattingLocale();
  // A team's approval step asks the person, not a provider: one decision, no session rules.
  const teamFlow = isTeamFlowApprovalRequestId(props.approval.requestId);
  const structure = useQuietThreadStructure(teamFlow ? (props.threadRef ?? null) : null);
  const stepName =
    structure === null
      ? undefined
      : teamFlowApprovalStepName(structure.projection.turnItems, props.approval.requestId);
  // A script step's question names the exact executable, its arguments and what approving covers.
  const script =
    teamFlow && props.approval.detail !== undefined
      ? teamFlowScriptApproval(props.approval.detail)
      : undefined;
  const [note, setNote] = useState("");
  const teamFlowOptions: ReadonlyArray<ProviderApprovalOption> = [
    {
      decision: "accept",
      label:
        script === undefined
          ? gt({ context: "button: approve a team step" })`Approve`
          : script.approval === "run"
            ? gt({ context: "button: approve every run of a team script" })`Allow for this team run`
            : gt({ context: "button: approve one run of a team script" })`Run script once`,
    },
    {
      decision: "decline",
      label: gt({ context: "verb, rejects the approval request" })`Decline`,
    },
  ];
  const options: ReadonlyArray<ProviderApprovalOption> = teamFlow
    ? teamFlowOptions
    : (props.approval.options ?? [
        { decision: "accept", label: gt`Allow once` },
        { decision: "acceptForSession", label: gt`Allow session` },
        {
          decision: "decline",
          label: gt({ context: "verb, rejects the approval request" })`Decline`,
        },
      ]);
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled = !canRespond || props.respondingApprovalId === props.approval.requestId;
  const [explanationOpen, setExplanationOpen] = useState(false);
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = props.approval;
  const detail =
    !pushHooks && props.approval.detail ? approvalTextParts(props.approval.detail) : null;
  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <Text className="font-t3-bold text-2xs tracking-[1.1px] text-foreground-secondary">
        {(script !== undefined
          ? gt`Team script needs your approval`
          : teamFlow
            ? gt`Team step needs your decision`
            : gt`Approval needed`
        ).toUpperCase()}
      </Text>
      <Text className="font-t3-bold text-lg text-foreground">
        {pushHooks
          ? m(PUSH_HOOKS_APPROVAL_QUESTION)
          : teamFlow
            ? (stepName ?? gt`Approval step`)
            : (props.approval.appName ?? props.approval.requestKind)}
      </Text>
      {pushHooks ? (
        <View className="gap-1.5">
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
              <Text selectable className="font-sans text-sm leading-normal text-foreground">
                {row.name ? `${row.name}  ` : null}
                <Text className="font-mono text-sm text-foreground">{row.code}</Text>
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll parts={detail.parts} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text className="font-sans text-xs leading-normal text-warning-foreground">
                {gt`${plural(
                  { count: detail.hiddenLength },
                  {
                    one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`,
                    other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.`,
                  },
                )} The text ends with:`}
              </Text>
              <ApprovalTextScroll parts={detail.tail} fromEnd />
            </>
          ) : null}
        </>
      ) : null}
      {script !== undefined ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {script.approval === "run"
            ? gt`Approving runs this executable on the machine that runs T3 Code, now and each later time this step runs in this team run, with exactly the arguments above and only while its file still has the SHA-256 above. It does not ask again.`
            : script.sha256 === undefined
              ? gt`Approving runs this executable once, on the machine that runs T3 Code, with exactly the arguments above. A retry asks again.`
              : gt`Approving runs this executable once, on the machine that runs T3 Code, with exactly the arguments above, and only while its file still has the SHA-256 above. A retry asks again.`}
        </Text>
      ) : null}
      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {props.approval.reason}
        </Text>
      ) : null}
      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <Text className="font-t3-bold text-xs text-foreground-secondary underline">
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      {warning ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">{warning}</Text>
      ) : null}
      {teamFlow ? (
        <TextInput
          accessibilityLabel={gt`Note for the team`}
          placeholder={gt`Note for the team (optional)`}
          value={note}
          onChangeText={setNote}
          editable={!disabled && props.canOperateThread}
          multiline
        />
      ) : null}
      <View className="gap-2">
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .map((option) => (
            <Button
              key={option.decision}
              label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
              tone={
                option.decision === "accept"
                  ? "primary"
                  : option.decision === "decline"
                    ? "danger"
                    : "secondary"
              }
              disabled={disabled || !props.canOperateThread}
              onPress={() =>
                void (teamFlow && note.trim() !== ""
                  ? props.onRespond(props.approval.requestId, option.decision, note.trim())
                  : props.onRespond(props.approval.requestId, option.decision))
              }
              fullWidth
            />
          ))}
      </View>
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Approval text in a height-capped box that scrolls on its own, so long prompts never push
 * the approval buttons off-screen. When `fromEnd` is set, the box opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly fromEnd?: boolean;
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className="max-h-40 grow-0"
      nestedScrollEnabled
      alwaysBounceVertical={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: { readonly parts: ReadonlyArray<ApprovalTextPart> }) {
  return (
    <Text className="font-sans text-sm leading-normal text-foreground-secondary">
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}

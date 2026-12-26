import {
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  teamFlowScriptApproval,
  type TeamFlowScriptApproval,
} from "@t3tools/client-runtime/team-flows";
import { isTeamFlowApprovalRequestId } from "@t3tools/contracts/orchestrationV2";
import { msg, part as gtPart, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { memo, use } from "react";
import { type PendingApproval } from "../../session-logic";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { TimelineRowCtx } from "./timelineRowContext";

const APPROVAL_PRESENTATION = {
  command: {
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: msg("File change approval"), detailLabel: msg("File change") },
  "file-read": { label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: { label: msg("App permission approval"), detailLabel: msg("Permission request") },
  "mcp-elicitation": { label: msg("App access approval"), detailLabel: msg("App access request") },
} satisfies Record<PendingApproval["requestKind"], { label: string; detailLabel: string | Msg }>;

/** A pending approval as one card: what is asked, the request itself, then the answers. */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
  title,
}: {
  approval: PendingApproval;
  /** The request's own title; a team's approval names its step there. */
  title?: string | null | undefined;
}) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval, activeThreadEnvironmentId } =
    use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const teamStep = isTeamFlowApprovalRequestId(approval.requestId) ? (title?.trim() ?? "") : null;
  // A script step's question names the exact executable, its arguments and what approving covers.
  const script =
    teamStep === null || approval.detail === undefined
      ? undefined
      : teamFlowScriptApproval(approval.detail);
  const presentation =
    teamStep === null
      ? APPROVAL_PRESENTATION[approval.requestKind]
      : script !== undefined
        ? {
            label:
              teamStep === ""
                ? gt`Team script approval`
                : gt`Team script approval: ${{ step: teamStep }}`,
            detailLabel: gt`Script to run`,
          }
        : {
            label: teamStep === "" ? gt`Team approval` : gt`Team approval: ${{ step: teamStep }}`,
            detailLabel: gt({ context: "noun, what a team asks a person to approve" })`Question`,
          };
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";
  return (
    <div
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      data-team-approval={teamStep === null ? undefined : approval.requestId}
      tabIndex={teamStep === null ? undefined : -1}
      className="my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
              {m(label)}
            </span>
            {approval.appName ? (
              <span className="min-w-0 truncate text-muted-foreground">{approval.appName}</span>
            ) : null}
          </div>
        </div>
        {approval.fullAccessOverride ? (
          <span className="ms-auto">
            <Popover>
              <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                {m(FULL_ACCESS_OVERRIDE_QUESTION)}
              </PopoverTrigger>
              <PopoverPopup
                aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
                tooltipStyle
                side="top"
                className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
              >
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </PopoverPopup>
            </Popover>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
        {pushHooks ? (
          <>
            <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
              {m(PUSH_HOOKS_APPROVAL_QUESTION)}
            </span>
            <PushHooksApprovalDetails pushHooks={pushHooks} />
          </>
        ) : script !== undefined ? (
          <TeamScriptApprovalDetails script={script} label={m(presentation.detailLabel)} />
        ) : (
          <ApprovalText
            text={approval.detail || m(presentation.label)}
            label={m(presentation.detailLabel)}
            {...(approval.requestKind === "command"
              ? {}
              : { className: "font-sans text-muted-foreground" })}
          />
        )}
      </div>
      {script === undefined ? null : (
        <p className="text-warning-foreground wrap-anywhere">
          {script.approval === "run"
            ? gt`Approving runs this executable on the machine that runs T3 Code, now and each later time this step runs in this team run, with exactly the arguments above and only while its file still has the SHA-256 above. It does not ask again.`
            : script.sha256 === undefined
              ? gt`Approving runs this executable once, on the machine that runs T3 Code, with exactly the arguments above. A retry asks again.`
              : gt`Approving runs this executable once, on the machine that runs T3 Code, with exactly the arguments above, and only while its file still has the SHA-256 above. A retry asks again.`}
        </p>
      )}
      {approval.reason ? (
        <p className="text-muted-foreground select-text wrap-anywhere">{approval.reason}</p>
      ) : null}
      {canRespond ? (
        onRespondToApproval ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <ComposerPendingApprovalActions
              environmentId={activeThreadEnvironmentId}
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              {...(script === undefined
                ? {}
                : {
                    acceptLabel:
                      script.approval === "run"
                        ? gt({
                            context: "button: approve every run of a team script",
                          })`Allow for this team run`
                        : gt({
                            context: "button: approve one run of a team script",
                          })`Run script once`,
                  })}
              onRespondToApproval={onRespondToApproval}
            />
          </div>
        ) : null
      ) : (
        <p className="text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
    </div>
  );
});

/** A value of a script as it will run: quoted, with characters a screen would not draw named. */
function ScriptValue({ value }: { value: string }) {
  return (
    <code className="min-w-0 font-mono text-xs leading-5 text-foreground select-text! wrap-anywhere whitespace-pre-wrap">
      {approvalTextParts(JSON.stringify(value)).parts.map((part, index) =>
        part.named ? (
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <span key={index} className="rounded-xs bg-warning-surface text-warning-foreground">
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </code>
  );
}

/** The executable and every argument in full, one per line, so none can hide behind another. */
function TeamScriptApprovalDetails({
  script,
  label,
}: {
  script: TeamFlowScriptApproval;
  label: string;
}) {
  const gt = useGT();
  const args = script.args ?? [];
  return (
    <div
      role="group"
      aria-label={label}
      className="flex max-h-72 min-w-0 flex-col gap-2 overflow-y-auto [scrollbar-width:thin] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      data-approval-detail="script"
      tabIndex={0}
    >
      <span className="text-foreground wrap-anywhere">
        <T>
          Run this project script? It executes code from this project on the machine that runs T3
          Code.
        </T>
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-muted-foreground">{gt`Executable`}</span>
        <ScriptValue value={script.path} />
      </div>
      {script.sha256 === undefined ? null : (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-muted-foreground">{gt`SHA-256 of the file when the run began`}</span>
          <code className="min-w-0 font-mono text-xs leading-5 text-foreground select-text! wrap-anywhere">
            {script.sha256}
          </code>
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-muted-foreground">
          {args.length === 0
            ? gt`No arguments`
            : gt`${plural(
                { count: args.length },
                {
                  one: gtPart`${{ arguments: args.length.toLocaleString() }} argument, passed as written`,
                  other: gtPart`${{ arguments: args.length.toLocaleString() }} arguments, passed as written`,
                },
              )}`}
        </span>
        {args.length === 0 ? null : (
          <ol
            aria-label={gt`Arguments`}
            className="flex min-w-0 list-decimal flex-col gap-0.5 ps-5"
          >
            {args.map((arg, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- arguments never reorder and two may be equal
              <li key={index} className="min-w-0 text-muted-foreground">
                <ScriptValue value={arg} />
              </li>
            ))}
          </ol>
        )}
      </div>
      {script.approval === "run" ? (
        <p className="text-muted-foreground wrap-anywhere">
          {script.reads === undefined || script.reads.length === 0
            ? gt`It reads only your message, the same each time.`
            : gt`It reads your message and these results, which can differ each time: ${{ steps: script.reads.join(", ") }}`}
        </p>
      ) : null}
    </div>
  );
}

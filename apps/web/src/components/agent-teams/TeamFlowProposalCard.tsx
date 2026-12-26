import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { validateTeamFlow } from "@t3tools/contracts/teamFlow";
import { teamFlowExecutionEscalations } from "@t3tools/contracts/teamFlowProposal";
import { part, plural, T, useGT } from "gt-react";
import { CheckIcon, GitCompareArrowsIcon, MinusIcon, PencilIcon, PlusIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { useDescribeChange } from "./TeamFlowComparison";
import { issueStepName } from "./TeamFlowInspector";
import type { TeamFlowDraftSession, TeamFlowProposal } from "./teamFlowDrafts";
import { sameTeamFlow, teamFlowChangeKey, type TeamFlowChange } from "./teamFlowEditor.logic";
import { useIssueExplanation } from "./useIssueExplanation";

function changedText(
  change: TeamFlowChange,
  before: TeamFlowDraftSession["draft"],
  after: TeamFlowDraftSession["draft"],
) {
  if (change.type === "team" && change.field === "description")
    return [before.description, after.description];
  if (change.type === "node" && change.fields.includes("task"))
    return [change.before?.task, change.after?.task];
  if (change.type === "agent" && change.fields.includes("instructions"))
    return [change.before?.instructions, change.after?.instructions];
  return undefined;
}

/** A proposal's changes with Apply and Reject. Only Apply changes the draft. */
export function TeamFlowProposalCard({
  environmentId,
  session,
  proposal,
  changes,
  currentChange,
  readOnlyReason,
  onApply,
  onReject,
  onLocateChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly session: TeamFlowDraftSession;
  readonly proposal: TeamFlowProposal;
  readonly changes: readonly TeamFlowChange[];
  readonly currentChange: TeamFlowChange | undefined;
  readonly readOnlyReason?: string | undefined;
  readonly onApply: () => void;
  readonly onReject: () => void;
  readonly onLocateChange: (change: TeamFlowChange) => void;
}) {
  const gt = useGT();
  const describeChange = useDescribeChange(environmentId);
  const explainIssue = useIssueExplanation();
  const issues = validateTeamFlow(proposal.graph);
  // The server refuses these too; an older one may not, so Apply checks again.
  const widens = teamFlowExecutionEscalations(session.draft, proposal.graph).length > 0;
  const stale = !sameTeamFlow(session.draft, proposal.against);
  return (
    <section
      className="flex min-h-0 flex-col gap-2 rounded-xl border border-success/40 bg-success/5 p-2.5"
      aria-label={gt`Proposal`}
    >
      <div className="flex items-center gap-1.5">
        <GitCompareArrowsIcon aria-hidden className="size-4 text-success" />
        <span className="flex-1 text-sm font-medium">
          <T>Proposal</T>
        </span>
        <span className="text-xs text-muted-foreground">
          {gt`${plural(
            { count: changes.length },
            {
              one: part`${{ count: changes.length }} change`,
              other: part`${{ count: changes.length }} changes`,
            },
          )}`}
        </span>
      </div>
      <ul className="grid min-h-0 gap-1 overflow-y-auto">
        {changes.map((change) => {
          const description = describeChange(change, session.draft, proposal.graph);
          const text = changedText(change, session.draft, proposal.graph);
          const oldName =
            (change.type === "node" || change.type === "agent") && change.fields.includes("name")
              ? change.before?.name
              : undefined;
          return (
            <li key={teamFlowChangeKey(change)}>
              <button
                type="button"
                aria-current={currentChange === change ? "true" : undefined}
                className="flex w-full cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-start hover:bg-accent aria-current:bg-accent/70"
                onClick={() => onLocateChange(change)}
              >
                {description.tone === "removed" ? (
                  <MinusIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                ) : description.tone === "added" ? (
                  <PlusIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                ) : (
                  <PencilIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info" />
                )}
                <span className="grid min-w-0 flex-1">
                  <span className="text-sm wrap-anywhere">
                    {oldName ? `${oldName} → ${description.title}` : description.title}
                  </span>
                  <span
                    className={cn(
                      "text-xs wrap-anywhere",
                      description.sensitive ? "text-warning" : "text-muted-foreground",
                    )}
                  >
                    {description.detail}
                  </span>
                </span>
              </button>
              {text && (
                <div className="ms-7 grid max-h-40 gap-1 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere">
                  {text[0] && (
                    <del className="rounded bg-destructive/10 p-1.5 text-muted-foreground">
                      {text[0]}
                    </del>
                  )}
                  {text[1] && (
                    <ins className="rounded bg-success/10 p-1.5 no-underline">{text[1]}</ins>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {issues.length === 0 ? null : (
        <div
          className="grid gap-1 rounded-md bg-warning/8 p-2 text-xs text-warning-foreground"
          role="alert"
        >
          <span className="font-medium">
            <T>This proposal can't be applied yet:</T>
          </span>
          <ul className="list-disc ps-4">
            {issues.slice(0, 5).map((issue) => {
              const where = issueStepName(proposal.graph, issue);
              return (
                <li key={`${issue.code}:${issue.path}:${issue.message}`}>
                  {where === undefined
                    ? explainIssue(issue)
                    : gt`${{ step: where }}: ${{ problem: explainIssue(issue) }}`}
                </li>
              );
            })}
          </ul>
          <span>
            <T>Ask the editor to fix it, or reject it.</T>
          </span>
        </div>
      )}
      {widens ? (
        <p className="text-xs text-warning-foreground" role="alert">
          <T>
            This proposal adds or widens a script or a text-only step. Only you can make that
            change, in the editor.
          </T>
        </p>
      ) : null}
      {stale ? (
        <p className="text-xs text-warning-foreground" role="alert">
          <T>The draft changed since this proposal. Reject it and ask again.</T>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          className="flex-1"
          disabled={
            issues.length > 0 ||
            widens ||
            stale ||
            changes.length === 0 ||
            readOnlyReason !== undefined
          }
          onClick={onApply}
        >
          <CheckIcon aria-hidden />
          <T>Apply to draft</T>
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onReject}>
          <T context="verb, declines a proposal">Reject</T>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Send another message to refine it. Only Apply changes the draft.</T>
      </p>
    </section>
  );
}

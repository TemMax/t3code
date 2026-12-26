import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2BoardCard } from "@t3tools/contracts/orchestrationV2";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  BOARD_BRIEF_CLAMP_CHARS,
  presentBoardCard,
  presentPullRequestWord,
} from "./boardPanel.logic";

export function BoardCard(props: {
  readonly environmentId: EnvironmentId;
  /** The thread on screen: a pull request opens in its panel, not in the worker's. */
  readonly viewThreadRef: ScopedThreadRef;
  readonly card: OrchestrationV2BoardCard;
  readonly children?: ReactNode;
}) {
  const { environmentId, viewThreadRef, card, children } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const openPrLink = useOpenPrLink(viewThreadRef);
  const [briefOpen, setBriefOpen] = useState(false);
  const presentation = presentBoardCard(card, messages);
  // Two short lines fit the clamp; a third line is cut even when the text is short.
  const clampable =
    card.brief !== null &&
    (card.brief.length > BOARD_BRIEF_CLAMP_CHARS || card.brief.split("\n").length > 2);

  return (
    <li
      className="flex flex-col gap-2 px-4 py-3"
      aria-label={gt`${{ title: card.title }} board card`}
    >
      <button
        type="button"
        onClick={() => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(environmentId, card.threadId)),
          });
        }}
        className="min-w-0 cursor-pointer truncate rounded-sm text-left text-sm font-medium hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {card.title}
      </button>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              presentation.dotClass,
              presentation.pulse ? "motion-safe:animate-status-pulse" : "",
            )}
          />
          <span>{presentation.stateLabel}</span>
        </span>
        {card.activity ? <span className="min-w-0 truncate">{card.activity.label}</span> : null}
        {presentation.pendingLabel ? <span>{presentation.pendingLabel}</span> : null}
        {card.pullRequests.map((pullRequest) => {
          const word = presentPullRequestWord(pullRequest, messages);
          return (
            <a
              key={pullRequest.url}
              href={pullRequest.url}
              onClick={(event) => openPrLink(event, pullRequest.url)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-full border border-border px-1.5 hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span>#{pullRequest.number}</span>
              {word ? <span>{word}</span> : null}
            </a>
          );
        })}
        {card.archived ? (
          <span>{gt({ context: "board card, the worker thread is archived" })`Archived`}</span>
        ) : null}
      </div>
      {presentation.questionText !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <p className="line-clamp-3 whitespace-pre-wrap text-sm text-muted-foreground" />
            }
          >
            “{presentation.questionText}”
          </TooltipTrigger>
          <TooltipPopup>{presentation.questionText}</TooltipPopup>
        </Tooltip>
      ) : null}
      {card.brief ? (
        <div className="flex flex-col items-start gap-1">
          <p
            className={cn(
              "whitespace-pre-wrap text-sm text-muted-foreground",
              briefOpen || !clampable ? "" : "line-clamp-2",
            )}
          >
            {card.brief}
          </p>
          {clampable ? (
            <button
              type="button"
              aria-expanded={briefOpen}
              onClick={() => setBriefOpen((open) => !open)}
              className="cursor-pointer rounded-sm text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {briefOpen ? <T>Show less</T> : <T>Show more</T>}
            </button>
          ) : null}
        </div>
      ) : null}
      {children}
    </li>
  );
}

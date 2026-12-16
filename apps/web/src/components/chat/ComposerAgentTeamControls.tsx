import { useNavigate } from "@tanstack/react-router";
import { teamSkillDisplayName } from "@t3tools/client-runtime/providerSkills";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpCircleIcon,
  PlusIcon,
  Settings2Icon,
  TriangleAlertIcon,
  UserIcon,
  UsersIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { lazy, type ReactNode, Suspense } from "react";

import { AUTO_AGENT_TEAM_ID, SOLO_AGENT_TEAM_ID } from "../../agentTeams";
import { useOpenTeamGraph } from "../agent-teams/useOpenTeamGraph";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { composerFloatingLayerProps, useComposerMenuProps } from "./composerEventScope";
import type { ComposerAgentTeam, ComposerTeamSkill } from "./useComposerAgentTeam";
import { useComposerMenuState } from "./useComposerMenuState";

const LazyComposerAgentTeamDialog = lazy(() =>
  trackRequiredChunkLoad(() => import("./ComposerAgentTeamDialog")),
);

/** The team chip next to the model: an icon for Auto, a name for anything else. */
export function ComposerAgentTeamControl({
  agentTeam,
  size,
  hidden,
}: {
  readonly agentTeam: ComposerAgentTeam;
  readonly size: "sm" | "xs";
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useComposerMenuState(hidden);
  const menuProps = useComposerMenuProps();
  const { choice } = agentTeam;
  const unavailable = choice.kind === "unavailable";
  const name =
    choice.kind === "team"
      ? choice.team.name
      : choice.kind === "flow"
        ? gt({
            context: "a versioned agent team and the version a thread uses",
          })`${{ team: choice.status.summary?.name ?? choice.status.id }} v${{ version: choice.status.pinnedVersion }}`
        : choice.kind === "solo"
          ? gt({ context: "agent team choice, the agent works alone" })`Solo`
          : choice.kind === "auto"
            ? gt({ context: "agent team choice, the agent decides" })`Auto`
            : choice.kind === "unknown"
              ? gt`Loading team…`
              : gt`Team unavailable`;
  const label = gt`Agent team: ${{ team: name }}`;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <ComposerControl
                  size={size}
                  disabled={agentTeam.disabled}
                  aria-label={label}
                  data-composer-agent-team={choice.kind}
                />
              }
            />
          }
        >
          <ComposerControlIcon
            icon={unavailable ? TriangleAlertIcon : choice.kind === "solo" ? UserIcon : UsersIcon}
            size={size}
            {...(unavailable ? { className: "text-warning" } : {})}
          />
          {choice.kind === "auto" ? null : (
            // The measured label holds the capped one, so its width is what it can really take.
            <span data-composer-control-label>
              <span className="block max-w-32 truncate">{name}</span>
            </span>
          )}
        </TooltipTrigger>
        <TooltipPopup side="top">{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start" {...menuProps}>
        <ComposerAgentTeamSection agentTeam={agentTeam} />
      </MenuPopup>
    </Menu>
  );
}

/** The team choices, inside the chip's menu or the overflow menu. */
export function ComposerAgentTeamSection({ agentTeam }: { readonly agentTeam: ComposerAgentTeam }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { choice, options, flowOptions, flowUpdate, supported } = agentTeam;
  const pinned = choice.kind === "flow" ? choice.status : null;
  return (
    <div className="w-72 max-w-full">
      <MenuGroup>
        <MenuGroupLabel>
          <T>Agent team</T>
        </MenuGroupLabel>
        <MenuRadioGroup
          aria-label={gt`Agent team`}
          value={agentTeam.selectedId}
          onValueChange={agentTeam.onSelect}
        >
          {choice.kind === "unavailable" ? (
            <TeamItem
              value={agentTeam.selectedId}
              disabled
              name={<T>Team unavailable</T>}
              description={
                choice.reason === "deleted" ? (
                  <T>It isn't on this environment. Pick another team, or Auto.</T>
                ) : choice.reason === "flows-unsupported" ? (
                  <T>
                    This environment's T3 Code doesn't support versioned teams. Pick another team,
                    or Auto.
                  </T>
                ) : (
                  <T>This environment's T3 Code doesn't support agent teams. Pick Auto.</T>
                )
              }
              warning
            />
          ) : null}
          <TeamItem
            value={AUTO_AGENT_TEAM_ID}
            disabled={agentTeam.disabled}
            name={<T context="agent team choice, the agent decides">Auto</T>}
            description={<T>The agent decides when to use helpers.</T>}
          />
          {supported ? (
            <TeamItem
              value={SOLO_AGENT_TEAM_ID}
              disabled={agentTeam.disabled}
              name={<T context="agent team choice, the agent works alone">Solo</T>}
              description={<T>The agent does the work itself.</T>}
            />
          ) : null}
          {options.map(({ team, disabledReason, warning }) => (
            <TeamItem
              key={team.id}
              value={team.id}
              disabled={agentTeam.disabled || disabledReason !== null}
              name={team.name}
              description={
                disabledReason ?? warning ?? team.members.map((member) => member.name).join(", ")
              }
              warning={disabledReason !== null || warning !== null}
            />
          ))}
          {flowOptions.map(({ pick, summary, version }) => {
            const current = pinned?.id === summary.id;
            return (
              <TeamItem
                key={summary.id}
                value={pick}
                disabled={agentTeam.disabled}
                name={summary.name}
                description={
                  current && pinned.archived
                    ? gt`Archived. This thread keeps version ${{ version }}.`
                    : current && pinned.updateAvailable
                      ? gt`Version ${{ version }}. Version ${{ latest: summary.version }} is available.`
                      : gt`Version ${{ version }}`
                }
                warning={current && pinned.archived}
              />
            );
          })}
        </MenuRadioGroup>
      </MenuGroup>
      {flowUpdate === null ? null : (
        <>
          <MenuSeparator />
          <MenuItem disabled={agentTeam.disabled} onClick={flowUpdate.onUpdate}>
            <ArrowUpCircleIcon aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 wrap-anywhere">
                {gt`Update to version ${{ version: flowUpdate.latestVersion }}`}
              </span>
              <span className="line-clamp-2 text-xs text-muted-foreground">
                <T>Your next messages use it. Sent and queued ones keep their version.</T>
              </span>
            </span>
          </MenuItem>
        </>
      )}
      {agentTeam.skill ? (
        <TeamSkillItem skill={agentTeam.skill} disabled={agentTeam.disabled} />
      ) : null}
      {supported ? (
        <>
          <MenuSeparator />
          {!agentTeam.canCreate ? null : agentTeam.graphEditor ? (
            <TeamGraphItems agentTeam={agentTeam} />
          ) : options.length === 0 && flowOptions.length === 0 ? (
            <MenuGroup>
              <MenuGroupLabel>
                <T>Try a team</T>
              </MenuGroupLabel>
              <NewTeamItems agentTeam={agentTeam} />
            </MenuGroup>
          ) : (
            <MenuSub>
              <MenuSubTrigger disabled={agentTeam.disabled}>
                <PlusIcon aria-hidden />
                <T>New team</T>
              </MenuSubTrigger>
              <MenuSubPopup {...composerFloatingLayerProps}>
                <div className="w-64 max-w-full">
                  <NewTeamItems agentTeam={agentTeam} />
                </div>
              </MenuSubPopup>
            </MenuSub>
          )}
          {!agentTeam.graphEditor &&
          agentTeam.canCreate &&
          options.length === 0 &&
          flowOptions.length === 0 ? null : (
            <MenuItem
              onClick={() =>
                void navigate({
                  to: "/settings/agent-teams",
                  search: { machine: agentTeam.environmentId },
                })
              }
            >
              <Settings2Icon aria-hidden />
              <T>Manage teams…</T>
            </MenuItem>
          )}
        </>
      ) : null}
    </div>
  );
}

function TeamGraphItems({ agentTeam }: { readonly agentTeam: ComposerAgentTeam }) {
  const navigate = useNavigate();
  const openGraph = useOpenTeamGraph(agentTeam.environmentId);
  const { choice } = agentTeam;
  const current =
    choice.kind === "flow"
      ? choice.status.summary
      : choice.kind === "team"
        ? (agentTeam.flowOptions.find(({ summary }) => summary.migratedFrom === choice.team.id)
            ?.summary ?? choice.team)
        : undefined;
  const open = async (edit: boolean) => {
    if (await openGraph(edit ? current : undefined)) {
      void navigate({ to: "/settings/agent-teams", search: { machine: agentTeam.environmentId } });
    }
  };
  return (
    <>
      {current && (
        <MenuItem disabled={agentTeam.disabled} onClick={() => void open(true)}>
          <WorkflowIcon aria-hidden />
          <T>Edit graph</T>
        </MenuItem>
      )}
      <MenuItem disabled={agentTeam.disabled} onClick={() => void open(false)}>
        <PlusIcon aria-hidden />
        <T>New team</T>
      </MenuItem>
    </>
  );
}

/** What a new team can start from. Each opens the form over the chat and picks nothing yet. */
function NewTeamItems({ agentTeam }: { readonly agentTeam: ComposerAgentTeam }) {
  const m = useMessages();
  return (
    <>
      {agentTeam.templates.map((template) => (
        <MenuItem
          key={template.id}
          disabled={agentTeam.disabled}
          onClick={() => agentTeam.onCreate(template)}
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate">{m(template.name)}</span>
            <span className="line-clamp-2 text-xs text-muted-foreground">
              {m(template.description)}
            </span>
          </span>
        </MenuItem>
      ))}
      <MenuItem disabled={agentTeam.disabled} onClick={() => agentTeam.onCreate(null)}>
        <T context="menu item, opens an empty form for a new agent team">Start from scratch…</T>
      </MenuItem>
    </>
  );
}

/**
 * The form a new team is made in. It belongs outside the composer's own form: React passes a
 * portal's submit up to it, which would send the draft.
 */
export function ComposerAgentTeamCreator({ agentTeam }: { readonly agentTeam: ComposerAgentTeam }) {
  const { creation, environmentId, onCreated } = agentTeam;
  if (creation === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyComposerAgentTeamDialog
        key={creation.id}
        environmentId={environmentId}
        template={creation.template}
        onCreated={onCreated}
      />
    </Suspense>
  );
}

/** Adds the team's skill to this one message, or takes it out again. It never sends. */
function TeamSkillItem({
  skill: { name, added, blockReason, onToggle },
  disabled,
}: {
  readonly skill: ComposerTeamSkill;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const skill = teamSkillDisplayName(name);
  return (
    <>
      <MenuSeparator />
      <MenuItem disabled={disabled || (blockReason !== null && !added)} onClick={onToggle}>
        {added ? (
          <XIcon aria-hidden />
        ) : blockReason !== null ? (
          <TriangleAlertIcon aria-hidden className="text-warning" />
        ) : (
          <PlusIcon aria-hidden />
        )}
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 wrap-anywhere">
            {added ? gt`Remove ${{ skill }}` : gt`Use ${{ skill }}`}
          </span>
          <span
            className={
              blockReason !== null
                ? "line-clamp-2 text-xs text-warning"
                : "line-clamp-2 text-xs text-muted-foreground"
            }
          >
            {blockReason ?? gt`This message only`}
          </span>
        </span>
      </MenuItem>
    </>
  );
}

function TeamItem({
  value,
  disabled,
  name,
  description,
  warning = false,
}: {
  readonly value: string;
  readonly disabled: boolean;
  readonly name: ReactNode;
  readonly description: ReactNode;
  readonly warning?: boolean;
}) {
  return (
    <MenuRadioItem value={value} disabled={disabled} closeOnClick>
      <span className="flex items-center justify-between gap-2">
        <span className="truncate">{name}</span>
        <MenuRadioItemIndicator />
      </span>
      <span
        className={
          warning
            ? "line-clamp-2 text-xs text-warning"
            : "line-clamp-2 text-xs text-muted-foreground"
        }
      >
        {description}
      </span>
    </MenuRadioItem>
  );
}

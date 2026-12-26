import { useAtomValue } from "@effect/atom-react";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { mSource, msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { BookmarkIcon, FileIcon, FileTextIcon } from "lucide-react";
import { memo, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { PromptStashAttachment, PromptStashSummary } from "@t3tools/contracts/promptStash";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

import { RelativeTime } from "../RelativeTime";
import { useAssetUrls } from "~/assets/assetUrls";
import type { MessageResolver } from "~/i18n/messages";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { markdownProseDirection, type TextDirection } from "~/textDirection";
import { type PromptStashEntry } from "../../promptStashStore";
import { stashMenuItemId, type StashMenuItem } from "../../promptStash/promptStashSync.logic";
import { ComposerBanner } from "./ComposerBanner";
import { modelMentionKey, modelMentionKeysAtom } from "./ModelMentionChip";

const SNIPPET_MAX_CHARS = 90;
const THUMBNAIL_LIMIT = 3;
const COMPOSER_TEXTBOX_SELECTOR = 'textarea, [role="textbox"]';
const NO_MODEL_KEYS: ReadonlySet<string> = new Set();

// The drawer portals out of its composer, so DOM ancestry cannot name the form it serves.
const drawerForms = new WeakMap<Element, RefObject<HTMLFormElement | null>>();

/** Whether an open stash drawer closes on Escape pressed at this target. */
export function stashDrawerTakesEscape(drawer: Element, target: Element) {
  return (
    target === target.ownerDocument.body ||
    !!target.closest('[data-prompt-stash-badge="true"]') ||
    drawer.contains(target) ||
    !!drawerForms.get(drawer)?.current?.contains(target)
  );
}

// A stash action can close the menu before the held key stops repeating.
function suppressHeldKey(key: "Backspace" | "Enter", composerForm: HTMLFormElement | null) {
  const view = composerForm?.ownerDocument.defaultView;
  if (!view || !composerForm) return;
  const heldKey = new AbortController();
  const capture = { capture: true, signal: heldKey.signal };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    // A fresh press also clears the listener if the browser missed the keyup.
    if (event.type === "keyup" || !event.repeat) {
      heldKey.abort();
      return;
    }
    if (!isElementOfAnyWindow(event.target) || !composerForm.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  view.addEventListener("keydown", onKey, capture);
  view.addEventListener("keyup", onKey, capture);
  view.addEventListener("blur", () => heldKey.abort(), { signal: heldKey.signal });
}

/** A bare local entry still works here, so callers that only know local entries pass those. */
type StashMenuEntry = PromptStashEntry | StashMenuItem;

function asStashMenuItem(entry: StashMenuEntry): StashMenuItem {
  return "kind" in entry ? entry : { kind: "local", entry };
}

function stashMenuEntryId(entry: StashMenuEntry): string {
  return stashMenuItemId(asStashMenuItem(entry));
}

function isServerSummary(
  entry: PromptStashEntry | PromptStashSummary,
): entry is PromptStashSummary {
  return "droppedFileNames" in entry;
}

function missingImageCount(entry: PromptStashEntry | PromptStashSummary): number {
  return entry.droppedImageNames.length + (entry.unreadableImageNames?.length ?? 0);
}

function missingFileCount(entry: PromptStashEntry | PromptStashSummary): number {
  return isServerSummary(entry) ? entry.droppedFileNames.length : 0;
}

function stashedFileCount(entry: PromptStashEntry | PromptStashSummary): number {
  return isServerSummary(entry)
    ? entry.attachments.filter((attachment) => attachment.type === "file").length
    : (entry.files?.length ?? 0);
}

/**
 * The row shows a prompt on one line, but its direction is read before the line breaks go:
 * a tilde fence is only a fence at the start of a line.
 */
export function stashEntrySnippet(
  entry: PromptStashEntry | PromptStashSummary,
  resolve: MessageResolver = mSource,
  modelKeys: ReadonlySet<string> = NO_MODEL_KEYS,
): { readonly text: string; readonly direction: TextDirection | undefined } {
  // Only a model the composer draws as a chip reads as its slug, as in the thread's title.
  const lines = assistantCitationsToPlainText(
    composerModelMentionsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(entry.prompt, (reference) => reference.label),
      ),
      (_source, { instanceId, model }) =>
        modelKeys.has(modelMentionKey(instanceId, model)) ? model : undefined,
    ),
  )
    .trim()
    .replace(/\s+/g, (space) => (/[\r\n]/.test(space) ? "\n" : " "));
  if (lines.length > 0) {
    const trimmed = lines.replaceAll("\n", " ");
    if (trimmed.length <= SNIPPET_MAX_CHARS) {
      return { text: trimmed, direction: markdownProseDirection(lines, { flatten: true }) };
    }
    const end = graphemePrefix(trimmed, SNIPPET_MAX_CHARS).length;
    return {
      text: `${trimmed.slice(0, end).trimEnd()}…`,
      direction: markdownProseDirection(lines.slice(0, end), { flatten: true }),
    };
  }
  const text = stashAttachmentSummary(entry, resolve);
  return { text, direction: markdownProseDirection(text) };
}

function stashAttachmentSummary(
  entry: PromptStashEntry | PromptStashSummary,
  resolve: MessageResolver,
): string {
  const storedImageCount = isServerSummary(entry)
    ? entry.attachments.filter((attachment) => attachment.type === "image").length
    : entry.attachments.length;
  const imageCount =
    storedImageCount +
    missingImageCount(entry) +
    (isServerSummary(entry) ? 0 : (entry.pendingImageCount ?? 0));
  const fileCount = stashedFileCount(entry);
  const attachmentCount = imageCount + fileCount;
  if (attachmentCount === 0) {
    return resolve(msg("(empty)"));
  }
  if (imageCount > 0 && fileCount > 0) {
    return resolve(
      msg`${plural(
        { count: attachmentCount },
        {
          one: part`(${{ count: attachmentCount }} attachment)`,
          other: part`(${{ count: attachmentCount }} attachments)`,
        },
      )}`,
    );
  }
  return fileCount > 0
    ? resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} file)`,
            other: part`(${{ count: attachmentCount }} files)`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} image)`,
            other: part`(${{ count: attachmentCount }} images)`,
          },
        )}`,
      );
}

const thumbnailClassName = "size-4 rounded border border-border/70 object-cover";

function ServerStashThumbnails(props: {
  environmentId: EnvironmentId;
  images: ReadonlyArray<PromptStashAttachment>;
}) {
  const urls = useAssetUrls(
    props.environmentId,
    props.images.map((image) => ({
      _tag: "attachment" as const,
      attachmentId: image.attachmentId,
    })),
  );
  return props.images.map((image, index) => {
    const url = urls[index];
    return url ? (
      <img key={image.id} src={url} alt="" aria-hidden="true" className={thumbnailClassName} />
    ) : (
      <span key={image.id} aria-hidden="true" className={cn(thumbnailClassName, "bg-muted")} />
    );
  });
}

function StashThumbnails(props: { item: StashMenuItem }) {
  const { item } = props;
  if (item.kind === "local") {
    if (item.entry.attachments.length === 0) return null;
    return (
      <span className="flex shrink-0 items-center -space-x-1.5">
        {item.entry.attachments.slice(0, THUMBNAIL_LIMIT).map((attachment) => (
          <img
            key={attachment.id}
            src={attachment.dataUrl}
            alt=""
            aria-hidden="true"
            className={thumbnailClassName}
          />
        ))}
      </span>
    );
  }
  const images = item.summary.attachments
    .filter((attachment) => attachment.type === "image")
    .slice(0, THUMBNAIL_LIMIT);
  if (images.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center -space-x-1.5">
      <ServerStashThumbnails environmentId={item.environmentId} images={images} />
    </span>
  );
}

/** Window capture gives the open menu priority over composer key handlers. */
function ComposerStashMenuList<T extends StashMenuEntry>(props: {
  environmentId?: EnvironmentId | null;
  entries: ReadonlyArray<T>;
  stashShortcutLabel: string | null;
  composerFormRef: RefObject<HTMLFormElement | null>;
  onRestore: (entry: T) => void;
  onDelete: (entry: T) => void;
  onClose: () => void;
}) {
  const { entries, stashShortcutLabel, composerFormRef, onRestore, onDelete, onClose } = props;
  const modelKeys = useAtomValue(modelMentionKeysAtom(props.environmentId ?? ""));
  const view = useOwnerWindow();
  const gt = useGT();
  const m = useMessages();
  const [highlightedId, setHighlightedId] = useState<string | null>(
    entries[0] ? stashMenuEntryId(entries[0]) : null,
  );

  const highlightedEntry =
    entries.find((entry) => stashMenuEntryId(entry) === highlightedId) ?? entries[0];
  const highlightedEntryId = highlightedEntry ? stashMenuEntryId(highlightedEntry) : null;
  const drawerRef = useRef<HTMLDivElement>(null);
  const focusBeforeOpenRef = useRef<HTMLElement | null>(null);

  // Both listeners read entries, highlight and callbacks at event time, so they subscribe
  // once for the menu's lifetime instead of on every highlight change.
  const closeOnOutsidePointer = useEffectEvent((event: PointerEvent) => {
    const drawer = drawerRef.current;
    if (
      (drawer && event.composedPath().includes(drawer)) ||
      (isElementOfAnyWindow(event.target) &&
        event.target.closest('[data-prompt-stash-badge="true"]'))
    ) {
      return;
    }
    onClose();
  });

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const drawer = drawerRef.current;
    if (!drawer) return;
    const target = event.target;
    if (!isElementOfAnyWindow(target)) return;
    // Escape from any composer control (such as Stop voice input) closes the drawer, because
    // dictation leaves Escape to it; other keys stay with the composer's buttons.
    if (event.key === "Escape") {
      if (!stashDrawerTakesEscape(drawer, target)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      const focusBeforeOpen = focusBeforeOpenRef.current;
      if (focusBeforeOpen?.isConnected) focusBeforeOpen.focus({ preventScroll: true });
      return;
    }
    if (
      target !== view.document.body &&
      !target.closest('[data-prompt-stash-badge="true"]') &&
      !drawer.contains(target) &&
      !composerFormRef.current?.querySelector(COMPOSER_TEXTBOX_SELECTOR)?.contains(target)
    ) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (entries.length === 0) return;
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const currentIndex = entries.findIndex(
        (entry) => stashMenuEntryId(entry) === highlightedEntryId,
      );
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const normalizedIndex = currentIndex >= 0 ? currentIndex : offset === 1 ? -1 : 0;
      const nextIndex = (normalizedIndex + offset + entries.length) % entries.length;
      const nextEntry = entries[nextIndex];
      setHighlightedId(nextEntry ? stashMenuEntryId(nextEntry) : null);
      const nextButton =
        drawer.querySelectorAll<HTMLButtonElement>("[data-stash-restore]")[nextIndex];
      nextButton?.scrollIntoView({ block: "nearest" });
      if (drawer.contains(view.document.activeElement)) {
        nextButton?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === "Enter") {
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
        // A focused restore button would otherwise fire its native click.
        if (drawer.contains(target) && target.closest("[data-stash-restore]")) {
          event.preventDefault();
        }
        return;
      }
      // Enter on a restore button follows the highlight, which can move without focus.
      if (
        drawer.contains(target) &&
        target.closest("button[aria-label]:not([data-stash-restore])")
      ) {
        return;
      }
      if (!highlightedEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      suppressHeldKey("Enter", composerFormRef.current);
      onRestore(highlightedEntry);
      return;
    }
    if (
      event.key === "Backspace" &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey
    ) {
      if (!highlightedEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      suppressHeldKey("Backspace", composerFormRef.current);
      onDelete(highlightedEntry);
    }
  });

  const focusOnOpen = useEffectEvent(() => {
    const drawer = drawerRef.current;
    const active = view.document.activeElement as HTMLElement | null;
    if (!drawer || !active || active === view.document.body || drawer.contains(active)) return;
    // StrictMode replays this effect after focus has moved, so keep the first opener.
    if (typeof active.focus === "function" && !focusBeforeOpenRef.current) {
      focusBeforeOpenRef.current = active;
    }
    if (active.closest('[data-prompt-stash-badge="true"], [role="dialog"], [role="alertdialog"]')) {
      return;
    }
    const textbox = composerFormRef.current?.querySelector<HTMLElement>(COMPOSER_TEXTBOX_SELECTOR);
    if (textbox?.contains(active)) return;
    const disabledSelector =
      ':disabled, [aria-disabled="true"], [aria-readonly="true"], [contenteditable="false"]';
    if (textbox && !textbox.matches(disabledSelector)) textbox.focus({ preventScroll: true });
    if (!textbox?.contains(view.document.activeElement)) drawer.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the drawer's form, moves initial focus when opened from outside the composer and subscribes capture-phase listeners
  useEffect(() => {
    const drawer = drawerRef.current;
    if (drawer) drawerForms.set(drawer, composerFormRef);
    focusOnOpen();
    const onPointerDown = (event: PointerEvent) => closeOnOutsidePointer(event);
    const onKeyDown = (event: KeyboardEvent) => handleKeyDown(event);
    view.document.addEventListener("pointerdown", onPointerDown, true);
    view.addEventListener("keydown", onKeyDown, true);
    return () => {
      view.document.removeEventListener("pointerdown", onPointerDown, true);
      view.removeEventListener("keydown", onKeyDown, true);
    };
  }, [view, composerFormRef]);

  return (
    <ComposerBanner.Root
      ref={drawerRef}
      tabIndex={-1}
      className="flex min-h-0 flex-col focus:outline-none after:shrink-0"
      data-composer-stash-drawer="true"
    >
      <ComposerBanner.Row
        render={<button type="button" />}
        aria-label={gt`Close stash`}
        aria-expanded="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={onClose}
      >
        <ComposerBanner.Icon>
          <BookmarkIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="text-muted-foreground">
          {gt({ context: "noun, saved prompts set aside for later" })`Stash`}
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Count>{entries.length}</ComposerBanner.Count>
          <ComposerBanner.ToggleIcon expanded />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll className="flex flex-col">
        <ComposerBanner.Children render={<ul role="list" />} aria-label={gt`Stashed prompts`}>
          {entries.length === 0 ? (
            <ComposerBanner.Row render={<li />}>
              <ComposerBanner.Icon />
              <ComposerBanner.Content className="text-muted-foreground">
                <T>Nothing stashed yet.</T>
                {stashShortcutLabel ? (
                  <>
                    {" "}
                    <T>
                      Press <Var>{stashShortcutLabel}</Var> with a prompt in the composer to stash
                      it.
                    </T>
                  </>
                ) : null}
              </ComposerBanner.Content>
            </ComposerBanner.Row>
          ) : (
            entries.map((entry) => {
              const item = asStashMenuItem(entry);
              const id = stashMenuEntryId(entry);
              const stashed = item.kind === "local" ? item.entry : item.summary;
              const pendingImageCount = item.kind === "local" ? item.entry.pendingImageCount : 0;
              const missingImages = missingImageCount(stashed);
              const missingFiles = missingFileCount(stashed);
              const fileCount = stashedFileCount(stashed);
              const { text: snippet, direction } = stashEntrySnippet(stashed, m, modelKeys);
              return (
                <ComposerBanner.Row
                  render={<li />}
                  key={id}
                  data-stash-entry={id}
                  data-highlighted={highlightedEntryId === id || undefined}
                  className={cn(
                    "relative rounded-sm",
                    highlightedEntryId === id &&
                      "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                  )}
                  onMouseMove={() => {
                    if (highlightedId !== id) setHighlightedId(id);
                  }}
                  onFocus={() => setHighlightedId(id)}
                >
                  <ComposerBanner.Icon>
                    <FileTextIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content>
                    <button
                      type="button"
                      className="min-w-0 flex-1 cursor-pointer truncate text-start text-foreground/80 outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
                      data-stash-restore={id}
                      dir={direction}
                      aria-label={gt`Restore stashed prompt: ${{ snippet }}`}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onRestore(entry)}
                    >
                      {snippet}
                    </button>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    {pendingImageCount ? (
                      <span className="shrink-0 text-muted-foreground">
                        {gt`${plural(
                          { count: pendingImageCount },
                          {
                            one: part`saving ${{ count: pendingImageCount }} image…`,
                            other: part`saving ${{ count: pendingImageCount }} images…`,
                          },
                        )}`}
                      </span>
                    ) : (
                      <>
                        {missingImages > 0 ? (
                          <span className="shrink-0 text-warning-foreground">
                            {gt`${plural(
                              { count: missingImages },
                              {
                                one: part`${{ count: missingImages }} image dropped`,
                                other: part`${{ count: missingImages }} images dropped`,
                              },
                            )}`}
                          </span>
                        ) : null}
                        {missingFiles > 0 ? (
                          <span className="shrink-0 text-warning-foreground">
                            {gt`${plural(
                              { count: missingFiles },
                              {
                                one: part`${{ count: missingFiles }} file dropped`,
                                other: part`${{ count: missingFiles }} files dropped`,
                              },
                            )}`}
                          </span>
                        ) : null}
                      </>
                    )}
                    <StashThumbnails item={item} />
                    {fileCount > 0 ? (
                      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                        <FileIcon className="size-3" aria-hidden />
                        {fileCount}
                      </span>
                    ) : null}
                    <time
                      dateTime={stashed.createdAt}
                      className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden"
                    >
                      <RelativeTime timestamp={stashed.createdAt} />
                    </time>
                    <ComposerBanner.Dismiss
                      className="z-10"
                      aria-label={gt`Delete stashed prompt`}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onDelete(entry)}
                    />
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              );
            })
          )}
        </ComposerBanner.Children>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
}

// `memo` drops the generic, so the cast restores it.
export const ComposerStashMenu = memo(ComposerStashMenuList) as typeof ComposerStashMenuList;

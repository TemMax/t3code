import { useAtomValue } from "@effect/atom-react";
import { useMessages, msg, plural, part } from "gt-react";

import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import type { MessageResolver } from "~/i18n/messages";
import type { ChatComposerProps } from "./ChatComposer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import {
  PROMPT_STASH_MAX_ENTRIES,
  type PromptStashAttachment,
  type PromptStashEntry as ServerPromptStashEntry,
  type PromptStashPutInput,
} from "@t3tools/contracts/promptStash";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type PersistedComposerFileAttachment,
  type PersistedComposerImageAttachment,
  composerFileDedupKey,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  composerTargetKey,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import {
  MAX_STASH_ENTRIES,
  type PromptStashEntry,
  partitionStashAttachments,
  usePromptStashStore,
} from "../../promptStashStore";
import type { PendingUserInputProgress } from "../../pendingUserInput";
import { type PendingUserInput } from "../../session-logic";
import { type ReviewCommentContext } from "../../reviewCommentContext";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { compressImageForStash, readFileAsDataUrl } from "../../lib/imageCompression";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isContextMenuOpen } from "../../contextMenuFallback";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";
import {
  asKnownContextRecord,
  isResponseContextRecord,
  previewAnnotationContextRecord,
  reviewCommentContextRecord,
  terminalContextRecord,
} from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
import {
  adoptAttachmentUpload,
  forgetAttachmentUpload,
  readAttachmentUpload,
  releaseAttachmentUpload,
  releasePersistedAttachmentUpload,
  verifyStashedAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { serverStashSummariesAtom } from "../../promptStash/serverStashSummaries";
import {
  mergeStashMenuItems,
  stashMenuItemId,
  type StashMenuItem,
} from "../../promptStash/promptStashSync.logic";
import {
  isServerReply,
  localEntryTarget,
  ownTakeRequestIds,
  promptStashErrorReason,
  retryLostReply,
  serverStashAccess,
  settleLocalEntry,
  takingEntryIds,
} from "../../promptStash/promptStashSync";
import {
  canRestoreServerEntryIn,
  missingAttachmentGroups,
  serverStashEntryHasAttachments,
  soleRestorableStashItem,
  stashUploadCleanup,
} from "./useComposerStash.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { assetEnvironment } from "../../state/assets";
import { promptStashCommands } from "../../state/promptStash";
import { readPreparedConnection } from "../../state/session";
import { forgetVoiceRecording, readVoiceRecording } from "../../lib/voiceRecordingStore";
import { remainingComposerAttachmentSlots } from "./composerThreadImport";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { resizeSnapShotSource } from "../../lib/snapShotSource";
import { registerCommands } from "../../shortcuts/dispatcher";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { toastManager } from "../ui/toast";
import type { useComposerTriggerState } from "./useComposerTriggerState";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  use,
  useEffect,
  useRef,
  useState,
} from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { isInsideRestingComposerControlScope } from "./composerEventScope";
import { isEditableFocused } from "../../lib/editableFocus";
import { isSideChatCommandTarget, isSideChatShortcutTarget } from "./useChatShortcuts";
import { useStableCallback } from "../../hooks/useStableCallback";

type ServerStashMenuItem = Extract<StashMenuItem, { readonly kind: "server" }>;

/** Where a server take comes from; `hasAttachments` decides whether another environment can restore it. */
interface ServerStashSource {
  readonly environmentId: EnvironmentId;
  readonly entryId: string;
  readonly hasAttachments: boolean;
}

/** The image's bytes from the server, for the composer preview its draft keeps. */
async function downloadStashedImage(
  environmentId: EnvironmentId,
  attachment: PromptStashAttachment,
): Promise<PersistedComposerImageAttachment | null> {
  try {
    const minted = await executeAtomQuery(
      appAtomRegistry,
      assetEnvironment.createUrl({
        environmentId,
        input: { resource: { _tag: "attachment", attachmentId: attachment.attachmentId } },
      }),
      { refresh: true, reportFailure: false },
    );
    const connection = readPreparedConnection(environmentId);
    const url =
      minted._tag === "Success" && connection
        ? resolveAssetUrl(connection.httpBaseUrl, minted.value.relativeUrl)
        : null;
    if (!url) return null;
    const response = await fetch(url);
    if (!response.ok) return null;
    const dataUrl = await readFileAsDataUrl(await response.blob());
    return {
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      dataUrl,
      ...(attachment.source && "kind" in attachment.source ? { source: attachment.source } : {}),
    };
  } catch {
    return null;
  }
}

const OPEN_MODAL_DIALOG_SELECTOR =
  ':is([data-slot="dialog-popup"], [data-slot="media-dialog-popup"], [data-slot="alert-dialog-popup"], [data-slot="command-dialog-popup"], [data-slot="sidebar"][data-mobile="true"]):is([data-open],[data-ending-style])';
const OPEN_SHEET_SELECTOR = '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])';

export interface QueuedMessageStashMove {
  readonly unstash: () => void;
  readonly clearComposer: () => void;
}

/**
 * The prompt stash: saving the draft aside, restoring or deleting an entry, the badge pulse,
 * and the stash shortcut. Its state lives here so the composer body only wires it up.
 */
function announceStashFull(max: number, m: MessageResolver): void {
  toastManager.add({
    type: "warning",
    title: m(msg("Stash is full")),
    description: m(
      msg`The stash holds ${{ max }} prompts. Restore or delete one to make room; the composer was left as-is.`,
    ),
    data: { hideCopyButton: true },
  });
}

export function useComposerStash(input: {
  readonly environmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly promptRef: ChatComposerProps["promptRef"];
  readonly readAttachmentDraft: () => Pick<ComposerThreadDraftState, "images" | "files">;
  readonly readTerminalContexts: () => ComposerThreadDraftState["terminalContexts"];
  readonly routeThreadRef: ChatComposerProps["routeThreadRef"];
  readonly projectSelectionRequired: boolean;
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly activePendingProgress: PendingUserInputProgress | null;
  readonly prompt: string;
  readonly composerMenuOpen: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly composerPreviewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly composerReviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly composerThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly attachmentTargetKey: string;
  readonly hasPendingKeys?: boolean;
  readonly isComposerDraftTargetOpen: (targetKey: string) => boolean;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly isRevertingCheckpoint: () => boolean;
  readonly pendingThreadImportsRef: RefObject<Map<string, number>>;
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: ReturnType<typeof useComposerTriggerState>["setTrigger"];
  readonly importContextRecords: (
    records: ReadonlyArray<ComposerContextRecord>,
    sourceEnvironmentId: EnvironmentId | null,
    threadDraftTarget?: ChatComposerProps["composerDraftTarget"],
  ) => ReadonlyMap<string, string>;
  readonly expandMobileComposer: () => void;
  /** Set while the composer edits a queued message: stashing moves that message to the stash. */
  readonly editingQueuedMessage?: {
    /** False when the queued message has attachments or context records the stash cannot hold. */
    readonly canMoveToStash: boolean;
    /**
     * Called once the entry is written: removes the queued message, then calls `clearComposer`,
     * or `unstash` when the message stays queued. False when the message stays queued.
     */
    readonly onMovedToStash: (move: QueuedMessageStashMove) => Promise<boolean>;
  } | null;
}) {
  const m = useMessages();
  const {
    environmentId,
    linkedEnvironments,
    composerDraftTarget,
    promptRef,
    readAttachmentDraft,
    readTerminalContexts,
    routeThreadRef,
    projectSelectionRequired,
    pendingUserInputs,
    activePendingProgress,
    prompt,
    composerMenuOpen,
    isComposerCollapsedMobile,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    attachmentTargetKey,
    isComposerDraftTargetOpen,
    composerEditorRef,
    isRevertingCheckpoint,
    pendingThreadImportsRef,
    setComposerCursor,
    setComposerTrigger,
    importContextRecords,
    expandMobileComposer,
    editingQueuedMessage,
  } = input;
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setComposerDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const addComposerDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeComposerDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.removePreviewAnnotation,
  );
  const removeComposerDraftReviewComment = useComposerDraftStore(
    (store) => store.removeReviewComment,
  );
  const clearComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.clearTerminalContexts,
  );
  const clearComposerDraftPromptAndImages = useComposerDraftStore(
    (store) => store.clearComposerPromptAndImages,
  );
  const setComposerDraftThreadContexts = useComposerDraftStore((store) => store.setThreadContexts);
  const setComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.setEnvironmentContexts,
  );
  const [openMenuAnchor, setOpenMenuAnchor] = useState<{
    readonly prompt: string;
    readonly composerMenuOpen: boolean;
  } | null>(null);
  const closeStashMenu = () => setOpenMenuAnchor(null);
  const toggleOpen = () =>
    setOpenMenuAnchor((current) => (current === null ? { prompt, composerMenuOpen } : null));
  if (openMenuAnchor !== null) {
    if (openMenuAnchor.prompt !== prompt) {
      setOpenMenuAnchor(null);
    } else if (openMenuAnchor.composerMenuOpen !== composerMenuOpen) {
      setOpenMenuAnchor(composerMenuOpen ? null : { prompt, composerMenuOpen });
    }
  }
  // Each stash bumps the key; the badge replays its one-shot pulse animation per key.
  const [stashPulseKey, setStashPulseKey] = useState(0);
  const stashInFlightRef = useRef<Set<string>>(new Set());

  const stashQueue = usePromptStashStore((state) => state.entries);
  const serverStashSummaries = useAtomValue(serverStashSummariesAtom);
  const stashItems = mergeStashMenuItems(stashQueue, serverStashSummaries);
  const stashEntryToQueue = usePromptStashStore((state) => state.stashEntry);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);
  const finalizeStashEntryImages = usePromptStashStore((state) => state.finalizeEntryImages);
  const addPendingTake = usePromptStashStore((state) => state.addPendingTake);
  const removePendingTake = usePromptStashStore((state) => state.removePendingTake);

  const pulseStashBadge = () => {
    setStashPulseKey((key) => key + 1);
  };

  // Stable, so the check after the verify await sees a question that opened during it.
  const refuseRestoreDuringQuestion = useStableCallback(
    (menuEntry: Pick<PromptStashEntry, "records">) => {
      if (pendingUserInputs.length === 0 && activePendingProgress === null) return false;
      const restoreAfterQuestion = m(
        msg("Restore this prompt after the agent's question is answered."),
      );
      if (menuEntry.records?.some((record) => record.kind === "environment")) {
        toastManager.add({
          type: "error",
          title: m(msg("Stashed machines can't go in an answer")),
          description: restoreAfterQuestion,
        });
      } else {
        toastManager.add({
          type: "error",
          title: restoreAfterQuestion,
        });
      }
      return true;
    },
  );

  const refuseOtherEnvironment = () => {
    toastManager.add({
      type: "error",
      title: m(msg("Stashed files belong to another environment")),
      description: m(msg("Restore this prompt in the environment that received its files.")),
    });
  };

  // Restoring drops a thread this machine cannot read, so keep the entry for one that can.
  const refuseUnreadableThreadMentions = (menuEntry: Pick<PromptStashEntry, "records">) => {
    const unreadable = menuEntry.records?.some((candidate) => {
      const record = asKnownContextRecord(candidate);
      return (
        record?.kind === "thread" &&
        record.environmentId !== environmentId &&
        !linkedEnvironments.has(record.environmentId)
      );
    });
    if (!unreadable) return false;
    toastManager.add({
      type: "error",
      title: m(msg("Stashed thread mentions belong to another environment")),
      description: m(msg("Restore this prompt in an environment that can read those threads.")),
    });
    return true;
  };

  const uploadedEntryEnvironment = (entry: PromptStashEntry) =>
    appAtomRegistry
      .get(serverStashSummariesAtom)
      .find(({ summaries }) => summaries.some((summary) => summary.id === entry.id))
      ?.environmentId ?? localEntryTarget(entry);

  const currentEnvironment = useStableCallback(() => environmentId);
  const restoreLocalStashEntry = async (menuEntry: PromptStashEntry) => {
    const filesToVerify = menuEntry.files ?? [];
    if (
      (menuEntry.secretEnvironmentId !== undefined &&
        menuEntry.secretEnvironmentId !== environmentId) ||
      filesToVerify.some((file) => file.environmentId !== environmentId)
    ) {
      refuseOtherEnvironment();
      return;
    }
    if (refuseUnreadableThreadMentions(menuEntry)) return;
    if (refuseRestoreDuringQuestion(menuEntry)) return;
    // Taking the entry now would leave its images nowhere to land once they finish saving.
    const savingImages = usePromptStashStore
      .getState()
      .entries.find((candidate) => candidate.id === menuEntry.id)?.pendingImageCount;
    if (savingImages) {
      toastManager.add({
        type: "info",
        title: m(msg("Restore this prompt once its images are saved.")),
      });
      return;
    }
    closeStashMenu();

    // A background upload that already reached the server owns the entry now; take it there.
    if ((await settleLocalEntry(menuEntry.id)) === "stored") {
      const sourceEnvironmentId = uploadedEntryEnvironment(menuEntry);
      if (sourceEnvironmentId === null) return;
      await restoreServerStashEntry({
        environmentId: sourceEnvironmentId,
        entryId: menuEntry.id,
        hasAttachments: menuEntry.attachments.length > 0 || filesToVerify.length > 0,
      });
      return;
    }

    // An expired upload restores as a needs-reattach row instead of a reference
    // the next send would fail to verify. Verify BEFORE taking: the take
    // removes the entry from durable storage, and a tab closed during this
    // await must still find it there after reload.
    const verifications = await Promise.all(
      filesToVerify.map((file) =>
        verifyStashedAttachmentUpload({ environmentId, attachmentId: file.attachmentId }),
      ),
    );
    const missingFiles = filesToVerify.filter(
      (_, index) => verifications[index]?.status === "missing",
    );
    // A voice recording outlives its pending upload; it restores as bytes that upload again.
    const recoveredRecordings = await Promise.all(missingFiles.map(readVoiceRecording));
    const recoveredFiles = new Map(
      missingFiles.flatMap((file, index) => {
        const recording = recoveredRecordings[index];
        return recording ? [[file.attachmentId, recording] as const] : [];
      }),
    );
    const expiredAttachmentIds = new Set(
      missingFiles
        .filter((file) => !recoveredFiles.has(file.attachmentId))
        .map((file) => file.attachmentId),
    );

    // A thread switch during the verify await would mix the new thread's
    // prompt with this invocation's captured target. Nothing was taken yet,
    // so abort and leave the entry restorable where the user now is.
    if (
      isRevertingCheckpoint() ||
      currentEnvironment() !== environmentId ||
      !isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget)) ||
      refuseRestoreDuringQuestion(menuEntry)
    ) {
      return;
    }

    const { entry, durable } = takeStashEntry(menuEntry.id);
    if (!entry) return;
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: m(msg("Restored prompt may reappear in the stash")),
        description: m(
          msg(
            "Browser storage rejected the update, so this entry could still be there after a reload.",
          ),
        ),
        data: { hideCopyButton: true },
      });
    }
    applyRestoredEntry(entry, {
      origin: "local",
      sourceEnvironmentId: null,
      durable,
      expiredAttachmentIds,
      recoveredFiles,
    });
  };

  const putToServerStash = (sourceEnvironmentId: EnvironmentId, entry: ServerPromptStashEntry) =>
    retryLostReply(() =>
      runAtomCommand(
        appAtomRegistry,
        promptStashCommands.put,
        { environmentId: sourceEnvironmentId, input: entry },
        { reportFailure: false },
      ),
    );

  const downloadWithRetry = async (
    sourceEnvironmentId: EnvironmentId,
    attachment: PromptStashAttachment,
  ) =>
    (await downloadStashedImage(sourceEnvironmentId, attachment)) ??
    (await downloadStashedImage(sourceEnvironmentId, attachment));

  const restoreServerStashEntry = async (source: ServerStashSource) => {
    const sourceEnvironmentId = source.environmentId;
    if (!canRestoreServerEntryIn(environmentId, source)) {
      toastManager.add({
        type: "error",
        title: m(msg("Stashed attachments belong to another environment")),
        description: m(msg("Restore this prompt in the environment that holds its attachments.")),
      });
      return;
    }
    if (
      isRevertingCheckpoint() ||
      !isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget))
    ) {
      return;
    }
    // A summary carries no records; the taken entry is checked again below.
    if (refuseRestoreDuringQuestion({})) return;
    closeStashMenu();
    const cannotReach = () =>
      toastManager.add({
        type: "error",
        title: m(msg("Can't reach the server to take this stashed prompt")),
      });
    if (serverStashAccess(sourceEnvironmentId) === "unavailable") {
      cannotReach();
      return;
    }

    // The same request id makes a retry after a lost reply return the first take's result, and
    // the recorded take lets the sync return the prompt to the stash if both replies are lost.
    const requestId = randomUUID();
    ownTakeRequestIds.add(requestId);
    addPendingTake({ environmentId: sourceEnvironmentId, entryId: source.entryId, requestId });
    const result = await retryLostReply(() =>
      runAtomCommand(
        appAtomRegistry,
        promptStashCommands.take,
        { environmentId: sourceEnvironmentId, input: { entryId: source.entryId, requestId } },
        { reportFailure: false },
      ),
    );
    if (result._tag === "Failure" && !isServerReply(squashAtomCommandFailure(result))) {
      cannotReach();
      return;
    }
    removePendingTake(requestId);
    ownTakeRequestIds.delete(requestId);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const reason = promptStashErrorReason(error);
      if (reason === "already-taken" || reason === "not-found") {
        toastManager.add({
          type: "info",
          title: m(msg("This prompt was already taken on another device")),
        });
      } else {
        toastManager.add({
          type: "error",
          title: m(msg("Could not take this stashed prompt")),
          description: errorDisplayMessage(error, m) ?? undefined,
        });
      }
      return;
    }

    const taken = result.value;
    // Unreadable thread mentions, or a question that opened during the take, refuse the restore
    // too; stash the entry again.
    const unreadableThreads = refuseUnreadableThreadMentions(taken);
    if (unreadableThreads || refuseRestoreDuringQuestion(taken)) {
      const restashed = await putToServerStash(sourceEnvironmentId, {
        ...taken,
        id: randomUUID(),
      });
      if (restashed._tag === "Success") return;
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't return this prompt to the stash")),
        // The mention toast above already says what a restore here loses.
        description: unreadableThreads
          ? undefined
          : m(msg("It was restored here without its machines.")),
      });
    }
    const stashedImages = taken.attachments.filter((attachment) => attachment.type === "image");
    const downloads = await Promise.all(
      stashedImages.map((attachment) => downloadWithRetry(sourceEnvironmentId, attachment)),
    );
    const undownloaded = stashedImages.filter((_, index) => !downloads[index]);
    // The server still has these images, so they go back to the stash rather than being deleted.
    const returned =
      undownloaded.length > 0 &&
      (
        await putToServerStash(sourceEnvironmentId, {
          id: randomUUID(),
          createdAt: taken.createdAt,
          prompt: "",
          attachments: undownloaded,
          droppedImageNames: [],
          unreadableImageNames: [],
          droppedFileNames: [],
          records: [],
        })
      )._tag === "Success";
    if (!returned) {
      for (const attachment of undownloaded) {
        releasePersistedAttachmentUpload({
          id: attachment.id,
          environmentId: sourceEnvironmentId,
          attachmentId: attachment.attachmentId,
        });
      }
    }
    const undownloadedNames = undownloaded.map((attachment) => attachment.name);
    applyRestoredEntry(
      {
        id: taken.id,
        createdAt: taken.createdAt,
        prompt: taken.prompt,
        attachments: downloads.filter((image) => image !== null),
        files: taken.attachments.flatMap((attachment) =>
          attachment.type === "file"
            ? [
                {
                  id: attachment.id,
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes,
                  attachmentId: attachment.attachmentId,
                  environmentId: sourceEnvironmentId,
                  ...(attachment.source && "_tag" in attachment.source
                    ? { source: attachment.source }
                    : {}),
                },
              ]
            : [],
        ),
        droppedImageNames: taken.droppedImageNames,
        unreadableImageNames: taken.unreadableImageNames,
        records: taken.records,
      },
      {
        origin: "server",
        sourceEnvironmentId,
        durable: true,
        expiredAttachmentIds: new Set(),
        uploadedImageIds: new Map(
          stashedImages.flatMap((attachment, index) =>
            downloads[index] ? [[attachment.id, attachment.attachmentId] as const] : [],
          ),
        ),
        droppedFileNames: taken.droppedFileNames,
        ...(returned
          ? { returnedImageNames: undownloadedNames }
          : { undownloadedImageNames: undownloadedNames }),
      },
    );
  };

  const adoptServerImageUploads = (
    restored: ReadonlyArray<ComposerImageAttachment>,
    uploads: ReadonlyMap<string, string>,
  ) => {
    const restoredIds = new Set(restored.map((image) => image.id));
    for (const [imageId, attachmentId] of uploads) {
      if (restoredIds.has(imageId)) {
        adoptAttachmentUpload({ imageId, environmentId, attachmentId });
        continue;
      }
      const held = readAttachmentUpload(imageId);
      if (held?.status === "ready" && held.attachmentId === attachmentId) continue;
      releasePersistedAttachmentUpload({ id: imageId, environmentId, attachmentId });
    }
  };

  const serverSource = (item: ServerStashMenuItem): ServerStashSource => ({
    environmentId: item.environmentId,
    entryId: item.summary.id,
    hasAttachments: serverStashEntryHasAttachments(item.summary),
  });

  // One take per entry at a time; the sync leaves an entry alone while it is listed here too.
  const restoreStashEntry = async (item: StashMenuItem) => {
    const itemId = stashMenuItemId(item);
    if (takingEntryIds.has(itemId)) return;
    takingEntryIds.add(itemId);
    // React Compiler rejects try/finally without catch.
    await (
      item.kind === "local"
        ? restoreLocalStashEntry(item.entry)
        : restoreServerStashEntry(serverSource(item))
    ).finally(() => takingEntryIds.delete(itemId));
  };

  const applyRestoredEntry = (
    entry: PromptStashEntry,
    options: {
      readonly origin: "local" | "server";
      /** The server that held the entry, whose records may point at its attachments. */
      readonly sourceEnvironmentId: EnvironmentId | null;
      readonly durable: boolean;
      readonly expiredAttachmentIds: ReadonlySet<string>;
      /** Voice recordings whose upload expired, by attachment id; their bytes upload again. */
      readonly recoveredFiles?: ReadonlyMap<string, File>;
      /** Composer image id to the server upload it already has, so it is not uploaded again. */
      readonly uploadedImageIds?: ReadonlyMap<string, string>;
      readonly droppedFileNames?: ReadonlyArray<string>;
      readonly undownloadedImageNames?: ReadonlyArray<string>;
      readonly returnedImageNames?: ReadonlyArray<string>;
    },
  ) => {
    const { durable, expiredAttachmentIds } = options;
    // A server take cannot be undone, so after a thread switch during it the prompt still lands
    // in the draft it was taken for, without touching the composer now on screen.
    const live = isComposerDraftTargetOpen(composerTargetKey(composerDraftTarget));
    const rewrittenContextIds = entry.records
      ? importContextRecords(entry.records, options.sourceEnvironmentId, composerDraftTarget)
      : new Map<string, string>();
    // A reply only makes sense in the thread that holds the response, and one already pending wins.
    const stashedReply = entry.records?.find(isResponseContextRecord);
    if (
      stashedReply &&
      !getComposerDraft(composerDraftTarget)?.replyTo &&
      typeof composerDraftTarget !== "string" &&
      stashedReply.citation.threadId === composerDraftTarget.threadId &&
      stashedReply.citation.environmentId === composerDraftTarget.environmentId
    ) {
      setComposerDraftReplyTo(composerDraftTarget, stashedReply);
    }
    const restoredPrompt = replaceComposerContextReferences(entry.prompt, (reference) => {
      const contextId = rewrittenContextIds.get(reference.contextId);
      return contextId
        ? formatInlineContextReference({
            ...reference,
            contextId,
            kind: reference.kind === "element" ? "preview-annotation" : reference.kind,
          })
        : reference.source;
    });
    const currentPrompt = live
      ? promptRef.current
      : (getComposerDraft(composerDraftTarget)?.prompt ?? "");
    const nextPrompt =
      restoredPrompt.length === 0
        ? currentPrompt
        : currentPrompt.trim().length
          ? `${currentPrompt.trimEnd()}\n\n${restoredPrompt}`
          : restoredPrompt;
    let promptChanged = nextPrompt !== currentPrompt;
    if (promptChanged) {
      if (live) promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      if (live) {
        setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
        setComposerTrigger(null);
      }
    }

    let unrestoredFileNames: string[] = [];
    const expiredFileNames: string[] = [];
    const stashedFiles = entry.files ?? [];
    if (stashedFiles.length > 0) {
      // The composer's attachment refs lag a render behind the store, so an
      // overlapping restore would plan against files the store already holds.
      const draftNow = getComposerDraft(composerDraftTarget);
      const composerFilesNow = draftNow?.files ?? [];
      const existingFileIds = new Set(composerFilesNow.map((file) => file.id));
      const retainedUploadIds = new Set(
        composerFilesNow.flatMap((file) =>
          file.uploadedAttachmentId ? [file.uploadedAttachmentId] : [],
        ),
      );
      const existingFileKeys = new Set(composerFilesNow.map(composerFileDedupKey));
      const reattachMarkers = composerFilesNow.filter(composerFileNeedsReattach);
      const restoredMarkerIds = new Set<string>();
      const duplicateFiles: PersistedComposerFileAttachment[] = [];
      const markerReplacements: ComposerFileAttachment[] = [];
      const appendedFiles: ComposerFileAttachment[] = [];
      const unrestoredFileIds: string[] = [];
      for (const file of stashedFiles) {
        const expired = expiredAttachmentIds.has(file.attachmentId);
        const key = composerFileDedupKey(file);
        const restored: ComposerFileAttachment = {
          type: "file",
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          file: options.recoveredFiles?.get(file.attachmentId) ?? null,
          ...(file.source ? { source: file.source } : {}),
          ...(expired || options.recoveredFiles?.has(file.attachmentId)
            ? {}
            : { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: environmentId }),
        };
        if (existingFileIds.has(file.id)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          continue;
        }
        const reattachMarker = reattachMarkers.find(
          (marker) =>
            !restoredMarkerIds.has(marker.id) && composerFileMatchesReattachMarker(marker, file),
        );
        if (reattachMarker) {
          restoredMarkerIds.add(reattachMarker.id);
          existingFileKeys.add(key);
          if (expired) {
            expiredFileNames.push(file.name);
            unrestoredFileIds.push(file.id);
          } else {
            existingFileIds.add(file.id);
            retainedUploadIds.add(file.attachmentId);
            markerReplacements.push(restored);
          }
          continue;
        }
        if (existingFileKeys.has(key)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          unrestoredFileIds.push(file.id);
          continue;
        }
        existingFileIds.add(file.id);
        existingFileKeys.add(key);
        if (expired) {
          expiredFileNames.push(file.name);
        } else {
          retainedUploadIds.add(file.attachmentId);
        }
        appendedFiles.push(restored);
      }
      const capacity = remainingComposerAttachmentSlots(
        (draftNow?.images.length ?? 0) +
          composerFilesNow.length +
          countPreparingComposerImages(attachmentTargetKey),
        pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0,
      );
      const filesToAppend = appendedFiles.slice(0, capacity);
      const skippedFiles = appendedFiles.slice(capacity);
      unrestoredFileNames = skippedFiles.map((file) => file.name);
      // A chip for a file that did not come back would stay in the prompt as an unresolved chip.
      let chipFreePrompt = promptRef.current;
      for (const id of [...unrestoredFileIds, ...skippedFiles.map((file) => file.id)]) {
        chipFreePrompt = removeInlineContextReference(
          chipFreePrompt,
          toKindScopedComposerContextId("file", id),
        ).prompt;
      }
      if (chipFreePrompt !== promptRef.current) {
        promptRef.current = chipFreePrompt;
        setComposerDraftPrompt(composerDraftTarget, chipFreePrompt);
        setComposerCursor(collapseExpandedComposerCursor(chipFreePrompt, chipFreePrompt.length));
        promptChanged = true;
      }
      // A non-durable take can resurrect the stash entry after a reload;
      // deleting these uploads would leave it pointing at nothing.
      if (durable) {
        for (const file of duplicateFiles) {
          releasePersistedAttachmentUpload({
            id: file.id,
            environmentId,
            attachmentId: file.attachmentId,
          });
        }
        for (const file of skippedFiles) {
          forgetVoiceRecording(file.name);
          if (file.uploadedAttachmentId) {
            releasePersistedAttachmentUpload({
              id: file.id,
              environmentId,
              attachmentId: file.uploadedAttachmentId,
            });
          }
        }
      }
      const restoredFiles = [...markerReplacements, ...filesToAppend];
      if (restoredFiles.length > 0) {
        addComposerDraftFiles(composerDraftTarget, restoredFiles, { appendReference: true });
        const restoredFilePrompt = getComposerDraft(composerDraftTarget)?.prompt;
        if (live && restoredFilePrompt !== undefined && restoredFilePrompt !== promptRef.current) {
          promptRef.current = restoredFilePrompt;
          setComposerCursor(
            collapseExpandedComposerCursor(restoredFilePrompt, restoredFilePrompt.length),
          );
          setComposerTrigger(null);
          promptChanged = true;
        }
      }
    }

    let unrestoredImageNames: string[] = [];
    if (entry.attachments.length > 0) {
      // The store, not the composer's refs: a paste that just finished is already in the store
      // and no longer counted as preparing, and files restored above are already in it too.
      const attachmentDraft = getComposerDraft(composerDraftTarget) ?? { images: [], files: [] };
      const existingIds = new Set(attachmentDraft.images.map((image) => image.id));
      // Filter on the draft store's dedupe key, against the draft and earlier stashed images
      // alike. Counting a duplicate against capacity would burn a slot the store then refuses
      // to fill, pushing a genuinely unique image into the overflow list for nothing.
      const existingDedupKeys = new Set(attachmentDraft.images.map(composerImageDedupKey));
      const capacity = remainingComposerAttachmentSlots(
        attachmentDraft.images.length +
          attachmentDraft.files.length +
          countPreparingComposerImages(attachmentTargetKey),
        pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0,
      );
      const pending = hydrateImagesFromPersisted(entry.attachments).filter((image) => {
        const key = composerImageDedupKey(image);
        if (existingIds.has(image.id) || existingDedupKeys.has(key)) return false;
        existingDedupKeys.add(key);
        return true;
      });
      const skippedImages = pending.slice(capacity);
      const restoredImages = pending.slice(0, capacity);
      if (options.uploadedImageIds) {
        adoptServerImageUploads(restoredImages, options.uploadedImageIds);
      }
      if (restoredImages.length > 0) {
        addComposerDraftImages(composerDraftTarget, restoredImages, {
          onCapacityExceeded: (image) => skippedImages.push(image),
        });
      }
      unrestoredImageNames = skippedImages.map((image) => image.name);
      // A chip for an image that did not come back (over capacity, a duplicate, or
      // unreadable) would stay in the prompt as an unresolved chip.
      const draftImageIds = new Set(
        (getComposerDraft(composerDraftTarget)?.images ?? []).map((image) => image.id),
      );
      let chipFreePrompt = promptRef.current;
      for (const attachment of entry.attachments) {
        if (draftImageIds.has(attachment.id)) continue;
        chipFreePrompt = removeInlineContextReference(
          chipFreePrompt,
          toKindScopedComposerContextId("image", attachment.id),
        ).prompt;
      }
      if (chipFreePrompt !== promptRef.current) {
        promptRef.current = chipFreePrompt;
        setComposerDraftPrompt(composerDraftTarget, chipFreePrompt);
        setComposerCursor(collapseExpandedComposerCursor(chipFreePrompt, chipFreePrompt.length));
        promptChanged = true;
      }
    }

    const missing = missingAttachmentGroups({
      origin: options.origin,
      droppedImageNames: entry.droppedImageNames,
      droppedFileNames: options.droppedFileNames ?? [],
      expiredFileNames,
    });
    const missingImageReasons: string[] = [];
    if (missing.overSizeLimit.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: missing.overSizeLimit.join(", ") }} exceeded the stash size limit when this prompt was saved.`,
        ),
      );
    }
    if (missing.notKept.length > 0) {
      missingImageReasons.push(
        m(msg`${{ names: missing.notKept.join(", ") }} couldn't be kept in the stash.`),
      );
    }
    if (options.undownloadedImageNames && options.undownloadedImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: options.undownloadedImageNames.join(", ") }} could not be downloaded from the server.`,
        ),
      );
    }
    if (options.returnedImageNames && options.returnedImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: options.returnedImageNames.join(", ") }} couldn't be downloaded and were returned to the stash.`,
        ),
      );
    }
    if (entry.unreadableImageNames && entry.unreadableImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: entry.unreadableImageNames.join(", ") }} could not be read when this prompt was saved.`,
        ),
      );
    }
    if (unrestoredImageNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: unrestoredImageNames.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
        ),
      );
    }
    if (unrestoredFileNames.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: unrestoredFileNames.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
        ),
      );
    }
    if (missing.expired.length > 0) {
      missingImageReasons.push(
        m(
          msg`${{ names: missing.expired.join(", ") }}: stashed files are kept for 24 hours and this upload expired. Attach the file again.`,
        ),
      );
    }
    if (missingImageReasons.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(msg("Some attachments were not restored")),
        description: missingImageReasons.join(" "),
      });
    }

    if (promptChanged && live) {
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  };
  const restoreStashEntryStable = useStableCallback(restoreStashEntry);

  const deleteServerStashEntry = async (sourceEnvironmentId: EnvironmentId, entryId: string) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      promptStashCommands.remove,
      { environmentId: sourceEnvironmentId, input: { entryId } },
      { reportFailure: false },
    );
    if (result._tag === "Success") return;
    toastManager.add({
      type: "error",
      title: m(msg("Could not delete this stashed prompt")),
      description: errorDisplayMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };

  const deleteStashEntry = (item: StashMenuItem) => {
    const itemId = stashMenuItemId(item);
    if (!stashItems.some((candidate) => stashMenuItemId(candidate) !== itemId)) {
      closeStashMenu();
    }
    if (item.kind === "server") {
      void deleteServerStashEntry(item.environmentId, item.summary.id);
      return;
    }
    void deleteLocalStashEntry(item.entry);
  };

  const deleteLocalStashEntry = async (entry: PromptStashEntry) => {
    if (takingEntryIds.has(entry.id)) return;
    takingEntryIds.add(entry.id);
    await deleteSettledLocalEntry(entry).finally(() => takingEntryIds.delete(entry.id));
  };

  const deleteSettledLocalEntry = async (entry: PromptStashEntry) => {
    // Deleting only the local copy of an entry the sync just stored would bring it back.
    if ((await settleLocalEntry(entry.id)) === "stored") {
      const sourceEnvironmentId = uploadedEntryEnvironment(entry);
      if (sourceEnvironmentId !== null) {
        await deleteServerStashEntry(sourceEnvironmentId, entry.id);
      }
      return;
    }
    const { entry: removed, durable } = takeStashEntry(entry.id);
    if (durable && removed) {
      for (const file of removed.files ?? []) {
        forgetVoiceRecording(file.name);
        releasePersistedAttachmentUpload({
          id: file.id,
          environmentId: file.environmentId,
          attachmentId: file.attachmentId,
        });
      }
    }
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: m(msg("Stash entry may come back")),
        description: m(
          msg("Browser storage rejected the delete, so this prompt could reappear after a reload."),
        ),
        data: { hideCopyButton: true },
      });
    }
  };
  const deleteStashEntryStable = useStableCallback(deleteStashEntry);

  const stashCurrentPrompt = async () => {
    if (input.hasPendingKeys) {
      toastManager.add({
        type: "info",
        title: m(msg("Secure or remove pending keys before stashing.")),
      });
      return;
    }
    // Stashing clears the draft. A pasted attachment still downloading would then land in the
    // emptied composer instead of travelling with the entry it belongs to.
    if (pendingDraftWork.has(attachmentTargetKey)) {
      toastManager.add({
        type: "info",
        title: m(msg("Still bringing attached context into this message.")),
        description: m(msg("Stash again once its chip resolves.")),
      });
      return;
    }
    const replyTo = getComposerDraft(composerDraftTarget)?.replyTo;
    // Leading whitespace can be code indentation, so only trailing whitespace is dropped.
    const trimmedPrompt = promptRef.current.trimEnd();
    // A trailing chip only parses with whitespace after it, so keep one space to restore it.
    const prompt = restoreTrailingTokenSpace(trimmedPrompt, collectComposerPromptInlineTokens);
    const attachmentDraft = readAttachmentDraft();
    const images = [...attachmentDraft.images];
    const files = [...attachmentDraft.files];
    const stashedRecords: ComposerContextRecord[] = [
      ...(replyTo ? [replyTo] : []),
      ...composerThreadContexts,
      ...(getComposerDraft(composerDraftTarget)?.environmentContexts ?? []),
      ...readTerminalContexts().map(terminalContextRecord),
      ...composerReviewComments.map(reviewCommentContextRecord),
      ...composerPreviewAnnotations.map((annotation) =>
        previewAnnotationContextRecord(annotation, {
          screenshotContextId: images.some((image) => image.id === annotation.id)
            ? annotation.id
            : undefined,
        }),
      ),
    ];
    // The snapshot only holds compressed images; a still-compressing one would land in the
    // emptied composer instead of travelling with this entry.
    if (countPreparingComposerImages(attachmentTargetKey) > 0) {
      toastManager.add({
        type: "info",
        title: m(msg("Still compressing a pasted image.")),
        description: m(msg("Stash again once it finishes compressing.")),
      });
      return;
    }
    if (prompt.length === 0 && images.length === 0 && files.length === 0) {
      const item = soleRestorableStashItem(
        mergeStashMenuItems(
          usePromptStashStore.getState().entries,
          appAtomRegistry.get(serverStashSummariesAtom),
        ),
        takingEntryIds,
      );
      if (item) {
        await restoreStashEntry(item);
      } else {
        toggleOpen();
      }
      return;
    }
    if (
      files.some((file) => {
        const upload = readAttachmentUpload(file.id);
        return upload?.status === "failed" && upload.environmentId === environmentId;
      })
    ) {
      toastManager.add({
        type: "error",
        title: m(msg("Retry or remove failed file uploads before stashing this prompt")),
      });
      return;
    }
    const stashedFiles: PersistedComposerFileAttachment[] = [];
    for (const file of files) {
      if (composerFileNeedsReattach(file)) {
        toastManager.add({
          type: "error",
          title: m(msg("Attach dropped files again or remove them before stashing")),
        });
        return;
      }
      const upload = readAttachmentUpload(file.id);
      if (upload?.status !== "ready" || upload.environmentId !== environmentId) {
        toastManager.add({
          type: "error",
          title: m(msg("Wait for file uploads before stashing this prompt")),
        });
        return;
      }
      stashedFiles.push({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        attachmentId: upload.attachmentId,
        environmentId,
        ...(file.source ? { source: file.source } : {}),
      });
    }
    // Deduplicate the snapshot while encoding, not all stashes: new drafts or
    // thread switches must still be able to create their own entries.
    const attachmentKey = images
      .map((image) => `image:${image.id}`)
      .concat(files.map((file) => `file:${file.id}`))
      .join(",");
    const snapshotKey = [String(composerDraftTarget), prompt, attachmentKey].join("\n");
    if (stashInFlightRef.current.has(snapshotKey)) return;
    stashInFlightRef.current.add(snapshotKey);

    const stashTarget = composerDraftTarget;
    const movedQueuedMessage = editingQueuedMessage ?? null;
    // The local fallback reuses the id, so an entry the server stored despite a lost reply
    // syncs onto it instead of showing twice.
    const entryId = randomUUID();
    const createdAt = new Date().toISOString();

    // A queued edit's cancel can settle after the user switched threads; the live refs then
    // belong to the thread on screen.
    const clearStashedComposer = () => {
      const targetOpen = isComposerDraftTargetOpen(composerTargetKey(stashTarget));
      if (targetOpen) promptRef.current = "";
      clearComposerDraftPromptAndImages(stashTarget);
      clearComposerDraftTerminalContexts(stashTarget);
      setComposerDraftThreadContexts(stashTarget, []);
      setComposerDraftEnvironmentContexts(stashTarget, []);
      setComposerDraftReplyTo(stashTarget, null);
      for (const comment of composerReviewComments) {
        removeComposerDraftReviewComment(stashTarget, comment.id);
      }
      for (const annotation of composerPreviewAnnotations) {
        removeComposerDraftPreviewAnnotation(stashTarget, annotation.id);
      }
      setComposerDraftPrompt(stashTarget, "");
      if (targetOpen) {
        setComposerCursor(0);
        setComposerTrigger(null);
      }
      pulseStashBadge();
    };

    const settleUploads = (storedOnServer: boolean) => {
      const { forget, release } = stashUploadCleanup({
        imageIds: images.map((image) => image.id),
        annotationIds: composerPreviewAnnotations.map((annotation) => annotation.id),
        storedOnServer,
      });
      for (const imageId of forget) forgetAttachmentUpload(imageId);
      for (const imageId of release) releaseAttachmentUpload(imageId);
    };

    // The composer already uploaded every image and file, so the server stash keeps those uploads.
    const serverStashAttachments = (): PromptStashPutInput["attachments"] | null => {
      if (serverStashAccess(environmentId) !== "writable") return null;
      // A queued message moves through the local stash, which can take the entry back out when
      // the cancel is refused.
      if (movedQueuedMessage) return null;
      const attachments: PromptStashPutInput["attachments"][number][] = [];
      for (const attachment of [...images, ...files]) {
        const upload = readAttachmentUpload(attachment.id);
        if (upload?.status !== "ready" || upload.environmentId !== environmentId) return null;
        attachments.push({
          type: attachment.type,
          id: attachment.id,
          attachmentId: upload.attachmentId,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          ...(attachment.source ? { source: attachment.source } : {}),
        });
      }
      return attachments;
    };

    // Cleared before the put already, so the captured prompt goes back next to any new edits.
    const returnToComposer = () => {
      applyRestoredEntry(
        {
          id: entryId,
          createdAt,
          prompt,
          attachments: [],
          ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
          droppedImageNames: [],
          ...(stashedRecords.length > 0 ? { records: stashedRecords } : {}),
        },
        {
          origin: "local",
          sourceEnvironmentId: null,
          durable: false,
          expiredAttachmentIds: new Set(),
        },
      );
      if (images.length > 0) {
        addComposerDraftImages(
          stashTarget,
          images.map((image) => ({ ...image, previewUrl: URL.createObjectURL(image.file) })),
        );
      }
    };

    const stashAndEncode = async () => {
      const serverAttachments = serverStashAttachments();
      let cleared = false;
      if (serverAttachments) {
        // Cleared now, so whatever the user types while the put is in flight stays theirs.
        clearStashedComposer();
        cleared = true;
        const result = await runAtomCommand(
          appAtomRegistry,
          promptStashCommands.put,
          {
            environmentId,
            input: {
              id: entryId,
              createdAt,
              prompt,
              attachments: serverAttachments,
              droppedImageNames: [],
              unreadableImageNames: [],
              droppedFileNames: [],
              records: stashedRecords,
            },
          },
          { reportFailure: false },
        );
        if (result._tag === "Success") {
          settleUploads(true);
          return;
        }
        const failure = squashAtomCommandFailure(result);
        // A full server keeps nothing, and a local copy would only wait for the same refusal.
        if (promptStashErrorReason(failure) === "full") {
          returnToComposer();
          announceStashFull(PROMPT_STASH_MAX_ENTRIES, m);
          return;
        }
        console.warn("Prompt stash put failed; stashing locally", failure);
      }
      // Ordering matters in both directions: writing before clearing means a
      // crash or closed tab mid-encode still leaves the prompt recoverable,
      // while clearing before the async image work means edits typed during
      // encoding are not wiped.
      const { full, written, durable } = stashEntryToQueue({
        id: entryId,
        createdAt,
        prompt,
        ...(pastedSecretReferenceFiles(prompt).length
          ? { secretEnvironmentId: environmentId }
          : {}),
        attachments: [],
        ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
        droppedImageNames: [],
        unreadableImageNames: [],
        pendingImageCount: images.length,
        ...(stashedRecords.length > 0 ? { records: stashedRecords } : {}),
        environmentId,
      });

      // A full or rejected write kept nothing, so leave the composer untouched.
      if (full) {
        if (cleared) returnToComposer();
        announceStashFull(MAX_STASH_ENTRIES, m);
        return;
      }
      if (!written) {
        if (cleared) returnToComposer();
        toastManager.add({
          type: "error",
          title: m(msg("Could not stash this prompt")),
          description: m(
            msg(
              "Browser storage rejected the write, so the composer was left as-is. Free up site data and try again.",
            ),
          ),
          data: { hideCopyButton: true },
        });
        return;
      }
      if (!durable) {
        toastManager.add({
          type: "warning",
          title: m(msg("Stashed prompt will not survive a reload")),
          description: m(
            msg(
              "Browser storage is unavailable, so this stash is kept in memory only for this session.",
            ),
          ),
          data: { hideCopyButton: true },
        });
      }

      if (movedQueuedMessage) {
        // Written before the cancel so a failed write leaves the message queued; a refused
        // cancel takes the entry back out.
        const moved = await movedQueuedMessage.onMovedToStash({
          unstash: () => takeStashEntry(entryId),
          clearComposer: clearStashedComposer,
        });
        if (!moved) return;
      } else if (!cleared) {
        clearStashedComposer();
      }
      settleUploads(false);

      // Images are re-encoded for the stash rather than stored verbatim: the
      // composer allows up to 10MB per image, but localStorage gives the whole
      // origin ~5MB.
      const candidateAttachments: PersistedComposerImageAttachment[] = [];
      const oversizedImageNames: string[] = [];
      const unreadableImageNames: string[] = [];
      for (const image of images) {
        const result = await compressImageForStash(image.file, undefined, {
          resize: readResizeImageAttachments(),
        });
        if (!result.ok) {
          (result.reason === "too-large" ? oversizedImageNames : unreadableImageNames).push(
            image.name,
          );
          continue;
        }
        candidateAttachments.push({
          id: image.id,
          name: image.name,
          mimeType: result.image.mimeType,
          sizeBytes: result.image.sizeBytes,
          dataUrl: result.image.dataUrl,
          ...(image.source
            ? { source: resizeSnapShotSource(image.source, result.image.imageSize) }
            : {}),
        });
      }
      const { kept, droppedNames } = partitionStashAttachments(candidateAttachments);

      const { attached, durable: imagesDurable } = finalizeStashEntryImages(entryId, {
        sourceImageIds: images.map((image) => image.id),
        attachments: kept,
        droppedImageNames: [...oversizedImageNames, ...droppedNames],
        unreadableImageNames,
      });
      if (attached) {
        if (!imagesDurable && durable && images.length > 0) {
          toastManager.add({
            type: "warning",
            title: m(msg("Stashed images were not saved")),
            description: m(
              msg(
                "The prompt was stashed, but browser storage rejected its images. They will be missing if you reload.",
              ),
            ),
            data: { hideCopyButton: true },
          });
        }
      } else if (kept.length > 0) {
        toastManager.add({
          type: "warning",
          title: m(msg("Stashed images did not attach")),
          description: m(
            msg`${plural(
              { count: kept.length },
              {
                one: part`That prompt was restored or deleted before ${{ count: kept.length }} image finished saving. Re-attach it if you still need it.`,
                other: part`That prompt was restored or deleted before ${{ count: kept.length }} images finished saving. Re-attach them if you still need them.`,
              },
            )}`,
          ),
          data: { hideCopyButton: true },
        });
      }
    };
    await stashAndEncode().finally(() => stashInFlightRef.current.delete(snapshotKey));
  };
  const stashCurrentPromptStable = useStableCallback(stashCurrentPrompt);

  const toggleStashMenu = () => {
    if (isComposerCollapsedMobile) {
      expandMobileComposer();
      setOpenMenuAnchor({ prompt, composerMenuOpen });
      return;
    }
    toggleOpen();
  };
  const toggleStashMenuStable = useStableCallback(toggleStashMenu);

  const embedded = use(BackgroundThreadContext);
  const view = useOwnerWindow();
  // Read at event time, so the scope registers once per mounted composer instead of
  // re-registering (and reshuffling capture-scope priority) whenever a guard flips.
  const handleStashShortcut = useStableCallback((event: KeyboardEvent) => {
    // Always claim the shortcut so the browser save dialog never opens,
    // even when the composer is in a state that can't stash.
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (isCommandPaletteOpen(view) || isRevertingCheckpoint()) return;
    if (isContextMenuOpen() || view.document.querySelector(OPEN_MODAL_DIALOG_SELECTOR) !== null)
      return;
    if (!embedded && view.document.querySelector(OPEN_SHEET_SELECTOR) !== null) return;
    if (embedded && !isSideChatCommandTarget(event.target)) return;
    if (
      event.target instanceof Element &&
      isEditableFocused(event.target) &&
      event.target.closest('[data-testid="composer-editor"]') === null &&
      !isInsideRestingComposerControlScope(event.target)
    ) {
      return;
    }
    if (pendingUserInputs.length > 0) {
      toggleOpen();
      return;
    }
    if (projectSelectionRequired || activePendingProgress !== null) return;
    if (editingQueuedMessage && !editingQueuedMessage.canMoveToStash) return;
    void stashCurrentPromptStable();
  });
  // Capture phase while the composer is mounted, so Mod+S never reaches the browser's save
  // dialog even when a focused widget (the model picker search) stops the key.
  const hiddenThread = use(HiddenThreadContext);
  const readShortcutContext = useStableCallback(() => ({
    terminalOpen: Boolean(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        routeThreadRef,
      ).terminalOpen,
    ),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the capture-phase stash shortcut with the command registry while the composer is mounted
  useEffect(() => {
    if (hiddenThread) return;
    return registerCommands(
      { "composer.stash": handleStashShortcut },
      {
        capture: true,
        view,
        context: readShortcutContext,
        // A side chat's composer claims the keys pressed in its pane or its popups; the main one takes the rest.
        when: (event) => isSideChatShortcutTarget(event.target) === embedded,
      },
    );
  }, [embedded, hiddenThread, handleStashShortcut, readShortcutContext, view]);

  return {
    stashItems,
    isStashMenuOpen: openMenuAnchor !== null,
    closeStashMenu,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  };
}

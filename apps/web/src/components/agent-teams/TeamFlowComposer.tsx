import { useAtomValue } from "@effect/atom-react";
import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  TEAM_FLOW_PROPOSAL_LIMITS as limits,
  type EnvironmentId,
  type ModelSelection,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ScanIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import {
  createComposerImageThumbnail,
  isHeicImageFile,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  prepareImageForAttachment,
  readFileAsDataUrl,
} from "../../lib/imageCompression";
import { cn, randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentRow,
} from "../chat/ComposerAttachmentStrip";
import { ComposerPrimaryActions } from "../chat/ComposerPrimaryActions";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { TeamModelField } from "../settings/AgentTeamDialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { TEAM_FLOW_EDITOR_DRIVERS } from "./useTeamFlowModels";

const acceptImages = [...PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES, ".heic", ".heif"].join(",");

export interface EditorImage {
  readonly attachment: UploadChatImageAttachment & { readonly id: string };
  readonly thumbnail: string | null;
}

async function prepareImage(file: File, maxBytes: number): Promise<EditorImage | null> {
  if (
    maxBytes <= 0 ||
    file.size > MAX_COMPRESSIBLE_SOURCE_BYTES ||
    (!isProviderSendTurnSupportedImageMimeType(file.type) && !isHeicImageFile(file))
  )
    return null;
  const prepared = await prepareImageForAttachment(file, maxBytes);
  if (!prepared.ok) return null;
  const image = prepared.file;
  return {
    attachment: {
      type: "image",
      id: randomUUID(),
      name: image.name.trim().slice(0, 255) || "image",
      mimeType: image.type,
      sizeBytes: image.size,
      dataUrl: await readFileAsDataUrl(image),
    },
    thumbnail: await createComposerImageThumbnail(image),
  };
}

export function TeamFlowComposer({
  environmentId,
  available,
  seedRequest,
  model,
  onModelChange,
  focus,
  onClearFocus,
  refining,
  pendingId,
  onStop,
  onSend,
}: {
  readonly environmentId: EnvironmentId;
  readonly available: boolean;
  readonly seedRequest: string | undefined;
  readonly model: ModelSelection | null;
  readonly onModelChange: (selection: ModelSelection) => void;
  readonly focus: { readonly label: string; readonly type: "node" | "agent" | "edge" } | undefined;
  readonly onClearFocus: () => void;
  readonly refining: boolean;
  readonly pendingId: number | undefined;
  readonly onStop: () => void;
  readonly onSend: (request: string, images: ReadonlyArray<EditorImage>) => Promise<boolean>;
}) {
  const gt = useGT();
  const supportsImages =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .teamFlowProposalImages === true;
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const revision = useRef(0);
  const [text, setText] = useState(seedRequest ?? "");
  const [images, setImages] = useState<ReadonlyArray<EditorImage>>([]);
  const [preparing, setPreparing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = pendingId !== undefined;
  const canSend =
    available &&
    model !== null &&
    !preparing &&
    !running &&
    text.trim() !== "" &&
    (images.length === 0 || supportsImages);
  const attach = async (files: File[]) => {
    if (!available || !supportsImages || files.length === 0 || preparing) return;
    if (files.length + images.length > limits.images) {
      setError(gt`Attach up to ${{ count: limits.images }} images per message.`);
      return;
    }
    const used = images.reduce((total, image) => total + image.attachment.sizeBytes, 0);
    const budget = Math.min(
      limits.imageBytes,
      Math.floor((limits.totalImageBytes - used) / files.length),
    );
    revision.current++;
    setPreparing(true);
    setError(null);
    editor.current?.focus({ preventScroll: true });
    const prepared: EditorImage[] = [];
    for (const file of files) {
      const image = await prepareImage(file, budget).catch(() => null);
      if (!image) {
        setPreparing(false);
        setError(
          gt`Couldn't attach ${{ name: file.name }}. Try a smaller image in PNG, JPEG, GIF or WebP format.`,
        );
        return;
      }
      prepared.push(image);
    }
    setImages((current) => [...current, ...prepared]);
    setPreparing(false);
  };

  const submit = async () => {
    if (!canSend) return;
    setError(null);
    const sentAt = revision.current;
    setText("");
    setImages([]);
    editor.current?.focus({ preventScroll: true });
    if (!(await onSend(text.trim(), images)) && revision.current === sentAt) {
      setText(text);
      setImages(images);
    }
  };
  return (
    <div className="max-h-[80%] shrink-0 overflow-y-auto px-3 pb-3">
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <form
            className={composerMainSurfaceClassName(
              cn("flex min-w-0 flex-col text-sm", dragging && "ring-2 ring-inset ring-ring"),
            )}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              event.stopPropagation();
              setDragging(available && supportsImages);
            }}
            onDragLeave={(event) => {
              if (!(
                event.relatedTarget instanceof Node &&
                event.currentTarget.contains(event.relatedTarget)
              ))
                setDragging(false);
            }}
            onDrop={(event) => {
              setDragging(false);
              if (!event.dataTransfer.files.length) return;
              event.preventDefault();
              event.stopPropagation();
              void attach(Array.from(event.dataTransfer.files));
            }}
          >
            {focus !== undefined && (
              <div className="mx-2.5 mt-2.5 flex w-fit max-w-[90%] items-center gap-1 rounded-md bg-muted ps-2 text-xs">
                <ScanIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{focus.label}</span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Ask about the whole team`}
                  onClick={onClearFocus}
                >
                  <XIcon aria-hidden />
                </Button>
              </div>
            )}
            {images.length > 0 && (
              <div className="mx-2.5 mt-2.5">
                <ComposerAttachmentRow
                  compact
                  attachments={images.map(({ attachment }) => ({
                    attachment,
                    url: attachment.dataUrl,
                  }))}
                  onRemove={(id) => {
                    setImages((current) => current.filter((image) => image.attachment.id !== id));
                    setError(null);
                  }}
                />
              </div>
            )}
            {error && (
              <p role="alert" className="px-3 pt-2 text-xs text-destructive wrap-anywhere">
                {error}
              </p>
            )}
            <Textarea
              unstyled
              ref={editor}
              rows={2}
              value={text}
              maxLength={limits.requestChars}
              disabled={!available}
              aria-label={gt`Request for the team editor`}
              placeholder={
                images.length > 0
                  ? gt`What should change based on the image?`
                  : refining
                    ? gt`Refine the proposal…`
                    : focus?.type === "agent"
                      ? gt`What should change for this agent?`
                      : focus?.type === "edge"
                        ? gt`What should change in this connection?`
                        : focus?.type === "node"
                          ? gt`What should change in this step?`
                          : gt`What should change in the team?`
              }
              className="mt-1.5 mx-0.5 [&_textarea]:max-h-36 [&_textarea]:resize-none"
              onChange={(event) => {
                revision.current++;
                setText(event.target.value);
              }}
              onPaste={(event) => {
                if (!supportsImages || !event.clipboardData.files.length) return;
                event.preventDefault();
                event.stopPropagation();
                void attach(Array.from(event.clipboardData.files));
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.altKey &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault();
                  if (!event.repeat) void submit();
                }
              }}
            />
            <div className="flex min-w-0 items-center gap-1 p-2 pt-1.5">
              {available && supportsImages && (
                <>
                  <ComposerAttachInput
                    ref={input}
                    accept={acceptImages}
                    onPickFiles={(files) => void attach(files)}
                  />
                  {preparing ? (
                    <div className="grid size-7 place-items-center" role="status">
                      <Spinner size="sm" />
                    </div>
                  ) : (
                    <ComposerAttachButton
                      label={gt`Attach images`}
                      onOpenPicker={() => input.current?.click()}
                    />
                  )}
                </>
              )}
              <div className="min-w-0 flex-1">
                {available && (
                  <TeamModelField
                    composer
                    environmentId={environmentId}
                    label={gt`Editor model`}
                    selection={model}
                    hiddenModels="unusable"
                    drivers={TEAM_FLOW_EDITOR_DRIVERS}
                    onChange={onModelChange}
                  />
                )}
              </div>
              <ComposerPrimaryActions
                compact
                canOperateThread={available || running}
                pendingAction={null}
                isRunning={running}
                canInterrupt={running}
                runId={pendingId?.toString() ?? null}
                isSendBusy={false}
                sendDisabledReason={null}
                isEnvironmentUnavailable={false}
                isPreparingWorktree={false}
                hasSendableContent={canSend}
                onPreviousPendingQuestion={() => {}}
                onInterrupt={onStop}
              />
            </div>
          </form>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}

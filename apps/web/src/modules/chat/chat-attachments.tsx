import type { ChatAttachmentRef } from "@corral/protocol/chat";
import { createContext, useContext, useEffect, useState } from "react";
import type { DescribedChatError } from "@corral/client/rpc-errors";
import { Hint, Icon, IconButton, MediaPreview, Spinner } from "../../common/ui/index.ts";

/**
 * The composer's and timeline's authenticated attachment surface. It is bound to one session by
 * the workspace, so a ref from another session cannot be fetched through this client by accident.
 */
export interface ChatAttachmentUploadOptions {
  /** Called with 0..1 as the bytes leave the client, when the transport can report it. */
  readonly onProgress?: (fraction: number) => void;
  readonly signal?: AbortSignal | undefined;
}

export interface ChatAttachmentApi {
  upload(file: File, options?: ChatAttachmentUploadOptions): Promise<ChatAttachmentRef>;
  /** A `blob:` URL of the attachment's bytes; the caller revokes it. */
  preview(attachment: ChatAttachmentRef): Promise<string>;
}

export const ChatAttachmentContext = createContext<ChatAttachmentApi | undefined>(undefined);

/** Whether a reference is previewed inline; every other kind is a file chip. */
export function isImageAttachment(attachment: ChatAttachmentRef): boolean {
  return attachment.mimeType.toLowerCase().startsWith("image/");
}

/**
 * One image attached to a user message. The bytes are fetched from the authenticated endpoint on
 * mount — never read from `chat_items` — and the object URL is revoked with the row.
 */
export function useAttachmentPreviewUrl(attachment: ChatAttachmentRef, enabled = true) {
  const api = useContext(ChatAttachmentContext);
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled || api === undefined || !isImageAttachment(attachment)) return;
    let cancelled = false;
    let created: string | undefined;
    void api.preview(attachment).then(
      (url) => {
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        created = url;
        setSrc(url);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
      if (created !== undefined) URL.revokeObjectURL(created);
    };
  }, [api, attachment, enabled]);

  return { src, failed, setFailed };
}

const ATTACHMENT_CHIP =
  "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border/80 bg-background/40 px-1.5 py-1 text-xs font-normal text-foreground";

/** A sent message's image: a compact thumbnail chip that opens the lightbox. */
export function AttachmentPreview({ attachment }: { attachment: ChatAttachmentRef }) {
  const { src, failed, setFailed } = useAttachmentPreviewUrl(attachment);
  const name = attachment.filename ?? "Attached image";

  if (!isImageAttachment(attachment) || failed) {
    return <AttachmentFileChip attachment={attachment} />;
  }
  if (src === undefined) {
    return (
      <span className={ATTACHMENT_CHIP}>
        <span className="size-5 shrink-0 rounded-sm bg-muted/60" />
        <Hint content={name}>
          <span className="truncate">{name}</span>
        </Hint>
      </span>
    );
  }
  return (
    <MediaPreview
      media={{ kind: "image", src, name }}
      lazy
      onError={() => setFailed(true)}
      triggerClassName={`${ATTACHMENT_CHIP} hover:bg-muted/40 focus-visible:ring-inset`}
      triggerContent={
        <>
          <img
            src={src}
            alt={name}
            loading="lazy"
            className="size-5 shrink-0 rounded-sm object-cover"
          />
          <Hint content={name}>
            <span className="truncate">{name}</span>
          </Hint>
        </>
      }
    />
  );
}

/**
 * A sent or queued message's attachment in one small chip: T3's queued bubble shows a 32 px
 * thumbnail (`QueuedRunsControl`) and a file's name beside it, never only a count.
 */
export function AttachmentThumbnail({ attachment }: { attachment: ChatAttachmentRef }) {
  const { src, failed } = useAttachmentPreviewUrl(attachment);
  if (!isImageAttachment(attachment) || failed) {
    return <AttachmentFileChip attachment={attachment} />;
  }
  return (
    <span
      role="img"
      aria-label={attachment.filename ?? "Attached image"}
      className="size-8 overflow-hidden rounded-md border border-border bg-layer-01"
    >
      {src === undefined ? (
        <span className="block size-full bg-muted/60" />
      ) : (
        <img src={src} alt="" className="size-full object-cover" />
      )}
    </span>
  );
}

/** One non-image attachment: its name and size, not bytes. */
export function AttachmentFileChip({ attachment }: { attachment: ChatAttachmentRef }) {
  return (
    <span className={ATTACHMENT_CHIP}>
      <span className="shrink-0 text-muted-foreground">
        <Icon name="file" size="row" />
      </span>
      <Hint content={attachment.filename}>
        <span className="truncate">{attachment.filename ?? "Attachment"}</span>
      </Hint>
      <span className="shrink-0 text-muted-foreground">{formatBytes(attachment.byteSize)}</span>
    </span>
  );
}

export interface PendingAttachment {
  localId: string;
  fileName: string;
  mimeType: string;
  byteSize?: number | undefined;
  needsReattach?: boolean | undefined;
  previewUrl?: string | undefined;
  sourceFile?: File;
  status: "ready" | "pending" | "failed";
  /** 0..1 while the upload transport reports progress; absent before the first report. */
  progress?: number | undefined;
  attachment?: ChatAttachmentRef;
  error?: DescribedChatError | undefined;
}
export function isImagePendingAttachment(entry: Pick<PendingAttachment, "mimeType">): boolean {
  return entry.mimeType.toLowerCase().startsWith("image/");
}
export function readyAttachment(attachment: ChatAttachmentRef): PendingAttachment {
  return {
    localId: attachment.id,
    fileName: attachment.filename ?? "Attachment",
    mimeType: attachment.mimeType,
    byteSize: attachment.byteSize,
    attachment,
    status: "ready",
  };
}

function isImagePending(entry: PendingAttachment): boolean {
  return entry.mimeType.toLowerCase().startsWith("image/");
}

/**
 * The composer's staged attachments in T3's two-part layout: square media tiles first, then plain
 * one-line file rows. Each group keeps the order it was attached in.
 */
export function ComposerAttachments({
  entries,
  onRetry,
  onRemove,
  blocked,
}: {
  entries: readonly PendingAttachment[];
  onRetry?: ((entry: PendingAttachment) => void) | undefined;
  onRemove: (entry: PendingAttachment) => void;
  blocked?: string | undefined;
}) {
  const images = entries.filter(isImagePending);
  const files = entries.filter((entry) => !isImagePending(entry));
  if (entries.length === 0) return null;
  return (
    <div role="group" aria-label="Attached files" className="flex flex-col gap-1.5 px-2 pt-2">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((entry) => (
            <ComposerImageTile
              key={entry.localId}
              entry={entry}
              {...(onRetry === undefined ? {} : { onRetry: () => onRetry(entry) })}
              onRemove={() => onRemove(entry)}
              blocked={blocked}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="flex flex-col gap-0.5">
          {files.map((entry) => (
            <ComposerFileRow
              key={entry.localId}
              entry={entry}
              {...(onRetry === undefined ? {} : { onRetry: () => onRetry(entry) })}
              onRemove={() => onRemove(entry)}
              blocked={blocked}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ComposerImageTile({
  entry,
  onRetry,
  onRemove,
  blocked,
}: {
  entry: PendingAttachment;
  onRetry?: (() => void) | undefined;
  onRemove: () => void;
  blocked?: string | undefined;
}) {
  const { previewUrl, fileName, status, error, progress } = entry;
  const retryLabel = `${entry.sourceFile ? "Retry" : "Choose again"} ${fileName}`;
  const progressLabel =
    progress !== undefined && progress > 0 ? `${Math.round(progress * 100)}%` : "Preparing";
  return (
    <span
      className={[
        "group/attachment relative size-16 shrink-0 overflow-hidden rounded-lg border bg-layer-01",
        status === "failed" ? "border-destructive/60" : "border-border",
      ].join(" ")}
    >
      {previewUrl !== undefined ? (
        <img src={previewUrl} alt="" className="size-full object-cover" />
      ) : (
        <span className="flex size-full items-center justify-center text-muted-foreground">
          <Icon name="image" />
        </span>
      )}
      {status === "pending" && (
        <span
          role="status"
          aria-label={`Preparing ${fileName}`}
          className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center bg-background/85 px-1 py-0.5 text-chrome-caption leading-tight text-foreground tabular-nums"
        >
          <span aria-hidden="true">{progressLabel}</span>
        </span>
      )}
      {status === "failed" && error?.retryable !== false && onRetry !== undefined && (
        <span className="absolute bottom-1 start-1">
          <IconButton
            label={retryLabel}
            tooltip={error?.description ?? "Upload failed"}
            icon="reset"
            size="icon-micro"
            variant="secondary"
            disabled={blocked !== undefined}
            disabledReason={blocked}
            focusableWhenDisabled
            onClick={onRetry}
          />
        </span>
      )}
      <span className="absolute end-1 top-1">
        <IconButton
          label={`Remove ${fileName}`}
          icon="close"
          size="icon-micro"
          variant="secondary"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRemove}
        />
      </span>
    </span>
  );
}

function ComposerFileRow({
  entry,
  onRetry,
  onRemove,
  blocked,
}: {
  entry: PendingAttachment;
  onRetry?: (() => void) | undefined;
  onRemove: () => void;
  blocked?: string | undefined;
}) {
  const { fileName, status, error, progress } = entry;
  const retryLabel = `${entry.sourceFile ? "Retry" : "Choose again"} ${fileName}`;
  return (
    <div className="group/attachment flex min-w-0 items-center gap-2 py-1 text-sm text-foreground">
      <span className="shrink-0 text-muted-foreground">
        <Icon name="file" />
      </span>
      <Hint content={fileName}>
        <span className="min-w-0 flex-1 truncate">{fileName}</span>
      </Hint>
      {status === "pending" ? (
        <span
          role="status"
          aria-label={`Preparing ${fileName}`}
          className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums"
        >
          {progress !== undefined && progress > 0 ? (
            <span aria-hidden="true">{Math.round(progress * 100)}%</span>
          ) : (
            <>
              <Spinner />
              <span aria-hidden="true">Preparing</span>
            </>
          )}
        </span>
      ) : status === "failed" ? (
        <Hint content={error?.description ?? "Upload failed"}>
          <span className="shrink-0 text-xs text-destructive">Failed</span>
        </Hint>
      ) : entry.attachment !== undefined ? (
        <span className="shrink-0 text-xs text-muted-foreground">
          {formatBytes(entry.attachment.byteSize)}
        </span>
      ) : null}
      {status === "failed" && error?.retryable !== false && onRetry !== undefined && (
        <IconButton
          label={retryLabel}
          tooltip={error?.description ?? "Upload failed"}
          icon={entry.sourceFile ? "reset" : "attach"}
          size="icon-xs"
          variant="ghost"
          disabled={blocked !== undefined}
          disabledReason={blocked}
          focusableWhenDisabled
          onClick={onRetry}
        />
      )}
      <IconButton
        label={`Remove ${fileName}`}
        icon="close"
        size="icon-xs"
        variant="ghost"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onRemove}
      />
    </div>
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

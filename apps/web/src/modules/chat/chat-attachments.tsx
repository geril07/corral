import type { ChatAttachmentRef } from "@corral/protocol/chat";
import { createContext, useContext, useEffect, useState } from "react";
import { Icon, IconButton, MediaPreview } from "../../common/ui/index.ts";

/**
 * The composer's and timeline's authenticated attachment surface. It is bound to one session by
 * the workspace, so a ref from another session cannot be fetched through this client by accident.
 */
export interface ChatAttachmentApi {
  upload(file: File): Promise<ChatAttachmentRef>;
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
function useAttachmentPreviewUrl(attachment: ChatAttachmentRef) {
  const api = useContext(ChatAttachmentContext);
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (api === undefined || !isImageAttachment(attachment)) return;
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
  }, [api, attachment]);

  return { src, failed, setFailed };
}

export function AttachmentPreview({ attachment }: { attachment: ChatAttachmentRef }) {
  const { src, failed, setFailed } = useAttachmentPreviewUrl(attachment);

  if (!isImageAttachment(attachment) || failed) {
    return <AttachmentFileChip attachment={attachment} />;
  }
  if (src === undefined) {
    return (
      <span
        role="status"
        className="flex h-24 w-40 items-center justify-center rounded-md border border-border text-xs text-muted-foreground"
      >
        Loading preview…
      </span>
    );
  }
  return (
    <span className="max-w-full">
      <MediaPreview
        media={{ kind: "image", src, name: attachment.filename ?? "Attached image" }}
        lazy
        onError={() => setFailed(true)}
      />
    </span>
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
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
      <Icon name="file" size="row" />
      <span className="truncate" title={attachment.filename}>
        {attachment.filename ?? "Attachment"}
      </span>
      <span className="shrink-0 text-muted-foreground">{formatBytes(attachment.byteSize)}</span>
    </span>
  );
}

/** A composer chip: a thumbnail for an image, a name row otherwise, and its remove control. */
export function ComposerAttachmentChip({
  attachment,
  previewUrl,
  onRemove,
}: {
  attachment: ChatAttachmentRef;
  previewUrl: string | undefined;
  onRemove: () => void;
}) {
  return (
    <span className="relative inline-flex max-w-56 items-center gap-1.5 rounded-md border border-border bg-layer-01 py-1 ps-1 pe-7 text-xs">
      {isImageAttachment(attachment) && previewUrl !== undefined ? (
        <img
          src={previewUrl}
          alt={attachment.filename ?? "Attached image"}
          className="size-8 rounded-sm object-cover"
        />
      ) : (
        <span className="flex size-8 items-center justify-center rounded-sm bg-muted/40">
          <Icon name="file" size="chrome" />
        </span>
      )}
      <span className="min-w-0 truncate" title={attachment.filename}>
        {attachment.filename ?? "Attachment"}
      </span>
      <span className="absolute end-1 top-1/2 -translate-y-1/2">
        <IconButton
          label={`Remove ${attachment.filename ?? "attachment"}`}
          icon="close"
          size="icon-micro"
          variant="ghost"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRemove}
        />
      </span>
    </span>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

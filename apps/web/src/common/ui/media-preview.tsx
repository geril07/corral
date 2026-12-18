import { useState, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { Button } from "./button.tsx";
import { Dialog, DialogContent, DialogTitle } from "./dialog.tsx";

export interface MediaSource {
  kind: "image" | "video";
  /** A `blob:` URL of the file's bytes, held by the caller. */
  src: string;
  /** The file's name, for the alt text, the row and the lightbox title. */
  name: string;
}

/**
 * An image or video previewed in the message lane. It is a
 * button, not a bare element: Enter or Space opens the lightbox, and the media itself is not
 * interactive, so the keyboard flow stays one stop.
 */
export function MediaPreview({
  media,
  onError,
  lazy = false,
  triggerClassName,
  triggerContent,
}: {
  media: MediaSource;
  /** The bytes did not decode: the caller replaces the frame with a row that opens the editor. */
  onError?: () => void;
  /** Defer off-screen image bytes; a transcript can hold many attachments. */
  lazy?: boolean;
  /** A compact trigger, such as a chip whose thumbnail is already loaded, in place of the large frame. */
  triggerClassName?: string;
  triggerContent?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        className={cn("h-auto max-w-full p-0 hover:bg-transparent", triggerClassName)}
        aria-label={`Preview ${media.name}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {triggerContent ?? (
          <MediaElement media={media} size="inline" onError={onError} lazy={lazy} />
        )}
      </Button>
      <MediaLightbox media={media} open={open} onOpenChange={setOpen} onError={onError} />
    </>
  );
}

/** Controlled lightbox dialog for media opened from inline chips or other triggers. */
export function MediaLightbox({
  media,
  open,
  onOpenChange,
  onError,
}: {
  media: MediaSource;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onError?: (() => void) | undefined;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[calc(100%-2rem)] sm:max-w-[calc(100%-4rem)]">
        <DialogTitle className="truncate">{media.name}</DialogTitle>
        <div className="flex max-h-[80vh] justify-center overflow-auto">
          <MediaElement media={media} size="lightbox" onError={onError} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function MediaElement({
  media,
  size,
  onError,
  lazy = false,
}: {
  media: MediaSource;
  size: "inline" | "lightbox";
  onError?: (() => void) | undefined;
  lazy?: boolean | undefined;
}) {
  const className =
    size === "inline"
      ? "max-h-64 max-w-full rounded-md border border-border object-contain"
      : "max-h-[75vh] max-w-full rounded-md object-contain";
  if (media.kind === "image") {
    return (
      <img
        className={className}
        src={media.src}
        alt={media.name}
        loading={lazy ? "lazy" : undefined}
        onError={onError}
      />
    );
  }
  return (
    <video
      className={className}
      src={media.src}
      // Inline, the frame is a preview and the lightbox is where it plays.
      controls={size === "lightbox"}
      muted
      playsInline
      preload="metadata"
      aria-label={media.name}
      onError={onError}
    />
  );
}

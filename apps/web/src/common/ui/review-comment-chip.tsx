import {
  formatReviewCommentChipLabel,
  formatReviewCommentRange,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { useState } from "react";
import { Badge } from "./badge.tsx";
import { Button } from "./button.tsx";
import { ContextChip, ContextChipLabel } from "./context-chip.tsx";
import { FileTypeIcon } from "./file-type-icon.tsx";
import { Icon } from "./icon.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

export interface ReviewCommentDetailsProps {
  record: ReviewCommentRecord;
  onOpenFile?: ((record: ReviewCommentRecord) => void) | undefined;
  onRemove?: ((id: string) => void) | undefined;
  onClose?: (() => void) | undefined;
}

/** Popover body for a composer or sent-message review-comment / quote chip. */
export function ReviewCommentDetails({
  record,
  onOpenFile,
  onRemove,
  onClose,
}: ReviewCommentDetailsProps) {
  const range = formatReviewCommentRange(record);
  const metaParts = [record.section.trim(), range].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  const commentText = record.comment.trim();
  const excerptText = record.excerpt;

  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <FileTypeIcon path={record.path} size="chrome" />
          <span
            className="min-w-0 truncate font-mono font-medium text-foreground"
            title={record.path}
          >
            {record.path}
          </span>
        </div>
        {(metaParts.length > 0 || record.outdated === true) && (
          <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            {metaParts.length > 0 && <span>{metaParts.join(" · ")}</span>}
            {record.outdated === true && <Badge variant="outline">Outdated</Badge>}
          </div>
        )}
      </div>
      {commentText.length > 0 && (
        <p className="m-0 whitespace-pre-wrap break-words text-xs text-foreground">{commentText}</p>
      )}
      {excerptText.length > 0 && (
        <pre className="m-0 max-h-48 overflow-auto rounded-md border border-border bg-layer-01 p-2 font-mono text-xs leading-relaxed text-foreground">
          <code>{excerptText}</code>
        </pre>
      )}
      {(onOpenFile !== undefined || onRemove !== undefined) && (
        <div className="flex items-center justify-end gap-1.5 border-t border-border pt-2">
          {onOpenFile !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onOpenFile(record);
                onClose?.();
              }}
            >
              Open file
            </Button>
          )}
          {onRemove !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onRemove(record.id);
                onClose?.();
              }}
            >
              Remove
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export interface ReviewCommentChipProps {
  record: ReviewCommentRecord;
  label?: string | undefined;
  onOpenFile?: ((record: ReviewCommentRecord) => void) | undefined;
  onRemove?: ((id: string) => void) | undefined;
}

/** Interactive review-comment or quote chip with a Base UI details popover. */
export function ReviewCommentChip({ record, label, onOpenFile, onRemove }: ReviewCommentChipProps) {
  const [open, setOpen] = useState(false);
  const isQuote = record.comment.trim() === "";
  const chipLabel = label ?? formatReviewCommentChipLabel(record);
  const kindLabel = isQuote ? "File excerpt" : "Review comment";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <ContextChip
            kind="context"
            render={<button type="button" />}
            aria-label={`${kindLabel}, ${chipLabel}`}
          />
        }
      >
        <Icon name={isQuote ? "quote" : "comment"} size="inline" />
        <ContextChipLabel>{chipLabel}</ContextChipLabel>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80">
        <ReviewCommentDetails
          record={record}
          onOpenFile={onOpenFile}
          onRemove={onRemove}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

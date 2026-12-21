import {
  MAX_REVIEW_COMMENT_TEXT,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Badge } from "./badge.tsx";
import { Button } from "./button.tsx";
import { Icon } from "./icon.tsx";
import { IconButton } from "./icon-button.tsx";
import { Kbd } from "./kbd.tsx";
import { Textarea } from "./textarea.tsx";

const VIEWPORT_EDGE = 8;

export interface ReviewCommentDraftCardProps {
  initialValue?: string | undefined;
  submitLabel?: string | undefined;
  onSubmit: (comment: string) => void;
  onQuote?: (() => void) | undefined;
  onCancel: () => void;
  autoFocus?: boolean | undefined;
}

/**
 * Compact inline comment draft card used beneath selected lines in File Source / Diff and inside
 * the Markdown Preview comment popover.
 */
export function ReviewCommentDraftCard({
  initialValue = "",
  submitLabel = "Comment",
  onSubmit,
  onQuote,
  onCancel,
  autoFocus = true,
}: ReviewCommentDraftCardProps) {
  const [value, setValue] = useState(initialValue);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const field = textareaRef.current;
    if (field === null) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [autoFocus]);

  const trimmed = value.trim();
  const submit = () => {
    if (trimmed === "") return;
    onSubmit(trimmed);
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-layer-01 p-2 font-sans text-xs text-foreground"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
          return;
        }
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          submit();
        }
      }}
    >
      <Textarea
        ref={textareaRef}
        value={value}
        maxLength={MAX_REVIEW_COMMENT_TEXT}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Add a comment…"
        aria-label="Add a comment"
        rows={2}
        className="min-h-14 px-2 py-1.5 text-xs"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Kbd>Mod+Enter</Kbd>
        </span>
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
            Cancel
          </Button>
          {onQuote !== undefined && (
            <Button type="button" variant="outline" size="xs" onClick={onQuote}>
              Quote
            </Button>
          )}
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={trimmed === ""}
            onClick={submit}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface ReviewCommentInlineCardProps {
  record: ReviewCommentRecord;
  onEdit: (id: string, nextComment: string) => void;
  onDelete: (id: string) => void;
}

/**
 * Saved inline review comment card rendered beneath its anchored line range in Source / Diff views.
 */
export function ReviewCommentInlineCard({
  record,
  onEdit,
  onDelete,
}: ReviewCommentInlineCardProps) {
  const [editing, setEditing] = useState(false);

  if (editing) {
    return (
      <div className="my-1.5 mx-3 max-w-2xl">
        <ReviewCommentDraftCard
          initialValue={record.comment}
          submitLabel="Save"
          onSubmit={(next) => {
            onEdit(record.id, next);
            setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div
      className="group/inline-comment my-1.5 mx-3 flex max-w-2xl items-start justify-between gap-2 rounded-md border border-border border-l-2 border-l-primary bg-layer-01 px-2.5 py-2 font-sans text-xs text-foreground"
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {record.outdated === true && (
          <div className="flex items-center gap-1.5">
            <Badge variant="outline" size="compact">
              Outdated
            </Badge>
          </div>
        )}
        <p className="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
          {record.comment}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover/inline-comment:opacity-100 group-focus-within/inline-comment:opacity-100">
        <IconButton
          type="button"
          label="Edit comment"
          icon="pencil"
          size="icon-xs"
          variant="ghost"
          onClick={() => setEditing(true)}
        />
        <IconButton
          type="button"
          label="Delete comment"
          icon="remove"
          size="icon-xs"
          variant="ghost"
          onClick={() => onDelete(record.id)}
        />
      </div>
    </div>
  );
}

export interface SelectionQuoteCommentToolbarProps {
  rect: DOMRect;
  onQuote: () => void;
  onComment: () => void;
  onDismiss: () => void;
  /** Optional predicate returning true for pointerdowns that should not dismiss the toolbar. */
  isIgnoredTarget?: ((event: PointerEvent) => boolean) | undefined;
}

/**
 * Compact floating `Quote | Comment` toolbar positioned near a finished line or text selection.
 */
export function SelectionQuoteCommentToolbar({
  rect,
  onQuote,
  onComment,
  onDismiss,
  isIgnoredTarget,
}: SelectionQuoteCommentToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = toolbarRef.current;
    if (node === null) return;
    const box = node.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_EDGE,
      Math.min(rect.right - box.width, window.innerWidth - box.width - VIEWPORT_EDGE),
    );
    const fitsBelow =
      rect.bottom + VIEWPORT_EDGE + box.height <= window.innerHeight - VIEWPORT_EDGE;
    const top = fitsBelow
      ? Math.max(VIEWPORT_EDGE, rect.bottom + VIEWPORT_EDGE)
      : Math.max(VIEWPORT_EDGE, rect.top - box.height - VIEWPORT_EDGE);
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  }, [rect]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (toolbarRef.current?.contains(target)) return;
      if (isIgnoredTarget?.(event) === true) return;
      onDismiss();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [isIgnoredTarget, onDismiss]);

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Selection actions"
      data-selection-toolbar=""
      className="fixed z-50 flex items-center gap-0.5 rounded-md border border-border bg-layer-02 p-0.5 shadow-floating"
      onPointerDown={(event) => event.preventDefault()}
    >
      <Button type="button" variant="ghost" size="xs" onClick={onQuote}>
        <Icon name="quote" size="row" />
        Quote
      </Button>
      <Button type="button" variant="ghost" size="xs" onClick={onComment}>
        <Icon name="comment" size="row" />
        Comment
      </Button>
    </div>,
    document.body,
  );
}

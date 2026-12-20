import {
  formatReviewCommentsForClipboard,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { useCallback } from "react";
import { copyText } from "../../common/lib/clipboard.ts";
import { Badge, IconButton, toast } from "../../common/ui/index.ts";

const FEEDBACK_COPY_TOAST_MS = 3000;

export interface ReviewFeedbackBarProps {
  comments: readonly ReviewCommentRecord[];
  canSend: boolean;
  sendDisabledReason?: string | undefined;
  sending?: boolean | undefined;
  onGoToChat: () => void;
  onSendFeedback: () => void | Promise<void>;
}

/**
 * Shared hidden-composer feedback cluster rendered in File and Diff headers whenever the task's
 * primary chat session draft holds one or more pending review comments.
 */
export function ReviewFeedbackBar({
  comments,
  canSend,
  sendDisabledReason,
  sending = false,
  onGoToChat,
  onSendFeedback,
}: ReviewFeedbackBarProps) {
  const count = comments.length;
  const copyFeedback = useCallback(() => {
    const markdown = formatReviewCommentsForClipboard(comments);
    if (markdown.length === 0) return;
    void copyText(markdown, "Copied review comments").then((outcome) => {
      if (outcome.outcome === "refused") {
        toast.add({ title: outcome.message, type: "error", priority: "high" });
        return;
      }
      toast.add({
        title: "Copied review comments",
        timeout: FEEDBACK_COPY_TOAST_MS,
      });
    });
  }, [comments]);

  if (count === 0) return null;

  return (
    <div
      className="flex shrink-0 items-center gap-1 border-l border-border pl-1.5"
      role="group"
      aria-label="Review feedback"
    >
      <Badge
        variant="secondary"
        aria-label={`${count} pending review ${count === 1 ? "comment" : "comments"}`}
      >
        {count}
      </Badge>
      <IconButton label="Copy review comments" icon="copy" size="icon-sm" onClick={copyFeedback} />
      <IconButton label="Go to chat" icon="chat" size="icon-sm" onClick={onGoToChat} />
      <IconButton
        label={sending ? "Sending feedback…" : "Send feedback"}
        icon="up"
        size="icon-sm"
        disabled={sending}
        disabledReason={!canSend ? (sendDisabledReason ?? "Send feedback unavailable") : undefined}
        onClick={() => void onSendFeedback()}
      />
    </div>
  );
}

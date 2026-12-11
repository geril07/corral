import { Button, DestructiveTaskDialog, DialogActions } from "../../common/ui/index.ts";

/**
 * The rewind confirmation. Rewind retires conversation rows only; the dialog says so because a
 * user could otherwise expect it to undo the agent's file edits as well.
 */
export function ChatRewindDialog({
  /** The first message the rewind removes, offered back to the composer as an edit. */
  message,
  onConfirm,
  onClose,
}: {
  message: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <DestructiveTaskDialog
      title="Rewind to this message?"
      description="Rewinds conversation history only; workspace files are unchanged."
      onClose={onClose}
    >
      <p className="visual-card-text m-0 whitespace-pre-wrap border-s border-border ps-3 text-muted-foreground">
        {message}
      </p>
      <DialogActions>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="destructive" onClick={onConfirm}>
          Rewind
        </Button>
      </DialogActions>
    </DestructiveTaskDialog>
  );
}

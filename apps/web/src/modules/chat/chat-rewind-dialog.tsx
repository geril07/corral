import { useState } from "react";
import { describeError } from "@corral/client/rpc-errors";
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
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  return (
    <DestructiveTaskDialog
      title="Edit from here?"
      beforeClose={() => !busy}
      description="Removes this prompt and everything after it. Working files and Git remain unchanged."
      onClose={onClose}
    >
      <p className="visual-card-text m-0 whitespace-pre-wrap border-s border-border ps-3 text-muted-foreground">
        {message}
      </p>
      {failure && <p role="alert">{failure}</p>}
      <DialogActions>
        <Button variant="outline" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={busy || failure !== undefined}
          aria-busy={busy}
          onClick={() => {
            setBusy(true);
            void onConfirm().catch((error: unknown) => {
              setFailure(describeError(error));
              setBusy(false);
            });
          }}
        >
          Edit from here
        </Button>
      </DialogActions>
    </DestructiveTaskDialog>
  );
}

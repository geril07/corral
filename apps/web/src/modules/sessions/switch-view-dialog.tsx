import { describeError } from "@corral/client/rpc-errors";
import type { Session, SessionView } from "@corral/protocol/rpc";
import type { ComponentProps } from "react";
import { useAttempt } from "../../common/hooks/use-attempt.ts";
import { Button, DestructiveTaskDialog, DialogActions, FormError } from "../../common/ui/index.ts";
import { describeLaunchError } from "./launch-error.ts";

interface SwitchViewDialogProps {
  session: Session;
  /** The view the session is about to open in. */
  target: SessionView;
  /** The agent is working, so the handoff aborts its turn first. */
  working: boolean;
  /** The agent is waiting for an answer, which switching cancels with the frontend. */
  waiting: boolean;
  /** The switch closes a live terminal, whose unsent input Corral cannot carry into chat. */
  closingTerminal: boolean;
  /** Resolves once the session runs in the target view; a rejection stays in the dialog. */
  onSwitch: () => Promise<void>;
  /** The tab that opened the dialog; the caller names the live element. */
  finalFocus?: ComponentProps<typeof DestructiveTaskDialog>["finalFocus"];
  onClose: () => void;
}

/**
 * Asked while the agent is busy (a handoff stops one frontend, so an in-flight turn and a pending
 * request cannot survive it), and when switching to chat closes a live terminal — which may still
 * hold unsent input. The description names that consequence (`docs/architecture.md`, **Terminal and
 * chat**).
 */
export function SwitchViewDialog({
  session,
  target,
  working,
  waiting,
  closingTerminal,
  onSwitch,
  finalFocus,
  onClose,
}: SwitchViewDialogProps) {
  const attempt = useAttempt();
  // Only a chat frontend has an abort channel. A terminal is closed with SIGHUP, so its turn is
  // cut rather than aborted and whatever pi had not written is lost — say which one this is.
  const fromChat = session.view === "chat";
  const losing = waiting
    ? fromChat
      ? "The agent is waiting for your answer. Switching cancels that request with the frontend."
      : "The agent is waiting for your answer. Switching closes its terminal and the request is lost."
    : working
      ? fromChat
        ? "The agent is working. Switching aborts the turn first."
        : "The agent is working. Switching closes its terminal first; what it has not written is lost."
      : closingTerminal
        ? "Switching closes the terminal; unsent input may be lost."
        : "";
  return (
    <DestructiveTaskDialog
      title={`Switch the ${session.kind} session to ${target}?`}
      description={losing}
      finalFocus={finalFocus}
      onClose={onClose}
    >
      {attempt.failed && (
        <FormError>{describeLaunchError(attempt.error) ?? describeError(attempt.error)}</FormError>
      )}
      <DialogActions>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={attempt.pending}
          onClick={() => void attempt.run(onSwitch)}
        >
          Switch to {target}
        </Button>
      </DialogActions>
    </DestructiveTaskDialog>
  );
}

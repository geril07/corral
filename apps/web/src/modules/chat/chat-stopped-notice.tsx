import { describeSessionState } from "@corral/client/session-state";
import type { Session } from "@corral/protocol/rpc";
import { Alert, AlertDescription, Button } from "../../common/ui/index.ts";

/**
 * Why a stopped chat cannot run, and the one action that sends a kept first turn. It reads the
 * persisted failure too: after a server restart the in-memory launch error is gone, but the
 * pending row still names what went wrong.
 */
export function StoppedChatNotice({
  session,
  onRestart,
  onRetryFirstTurn,
  onChangeFirstTurnTarget,
}: {
  session: Session;
  onRestart: () => void;
  onRetryFirstTurn: () => void;
  onChangeFirstTurnTarget?: (() => void) | undefined;
}) {
  const state = describeSessionState(session);
  const failure = session.launchError ?? session.pendingFirstTurn?.error ?? null;
  // A stopped conversation is not a problem to announce: the composer's next message starts it,
  // and T3 has no separate stopped banner either. Only a failure, a kept first turn, or a
  // conversation that cannot resume needs a decision here.
  if (
    (failure === null || failure === "") &&
    session.pendingFirstTurn == null &&
    state.badge === "stopped"
  )
    return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {failure !== null && failure !== "" && (
        <div className="w-full">
          <Alert variant="destructive">
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        </div>
      )}
      {state.badge !== undefined && (
        <span role="status" className="capitalize">
          {state.badge}
        </span>
      )}
      {session.pendingFirstTurn != null ? (
        <>
          <Button type="button" variant="outline" size="sm" onClick={onRetryFirstTurn}>
            Retry first message
          </Button>
          {onChangeFirstTurnTarget !== undefined && (
            <Button type="button" variant="ghost" size="sm" onClick={onChangeFirstTurnTarget}>
              Change target
            </Button>
          )}
        </>
      ) : (
        state.action !== undefined && (
          <Button type="button" variant="outline" size="sm" onClick={onRestart}>
            {state.action}
          </Button>
        )
      )}
    </div>
  );
}

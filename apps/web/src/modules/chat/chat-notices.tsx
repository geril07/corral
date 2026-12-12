import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import { useCallback, useState, type ReactNode } from "react";
import { Alert, AlertDescription } from "../../common/ui/index.ts";
import { LocalLinkFailure, LocalLinksUnavailable } from "./local-links.tsx";
import { useAttempt } from "../../common/hooks/use-attempt.ts";

// Transcript actions (including Copy) can fail independently of an in-flight send.
export function useChatSubmission() {
  const submission = useAttempt();
  const { reset } = submission;
  const [failure, setLocalFailure] = useState<string>();
  const setFailure = useCallback(
    (message: string | undefined) => {
      reset();
      setLocalFailure(message);
    },
    [reset],
  );
  return { submission, failure: submission.message ?? failure, setFailure };
}

export function ChatNotices({
  snapshot,
  failure,
  deliveryNotice,
}: {
  snapshot: ChatStoreSnapshot;
  failure: string | undefined;
  deliveryNotice?: ReactNode;
}) {
  return (
    <>
      {snapshot.failure !== null && (
        <Alert variant="destructive">
          <AlertDescription>{snapshot.failure.message}</AlertDescription>
        </Alert>
      )}
      {deliveryNotice}
      {failure !== undefined && (
        <p className="m-0 text-sm text-destructive" role="alert">
          {failure}
        </p>
      )}
      <LocalLinkFailure />
      <LocalLinksUnavailable />
    </>
  );
}

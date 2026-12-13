import { describeChatError } from "@corral/client/rpc-errors";
import { createContext, useContext } from "react";
import { toast } from "../../common/ui/index.ts";

export function chatFeedback(sessionId: string, label?: string) {
  return (operation: string, error: unknown, key = operation, subject?: string) => {
    const problem = describeChatError(error, { operation, ...(subject ? { subject } : {}) });
    const id = key.startsWith("attachment-upload:") ? key : `chat-${key}:${sessionId}`;
    toast.add({
      id,
      type: "error",
      title: problem.title,
      description: (
        <>
          {label && `${label} · `}
          {subject && !problem.description.includes(subject) && `${subject}: `}
          {label ? <span>{problem.description}</span> : problem.description}
          {problem.details && (
            <details data-base-ui-swipe-ignore>
              {/* Base UI's swipe-to-dismiss captures pointers on the card, which retargets a
                  click on the summary; this attribute is its own way to exempt a control. */}
              <summary>Details</summary>
              {problem.details}
            </details>
          )}
        </>
      ),
    });
    return problem;
  };
}
export const ChatFeedbackContext = createContext(chatFeedback("chat"));
export function useChatFeedback() {
  return useContext(ChatFeedbackContext);
}

import type { Session } from "./rpc.ts";

/** Whether known activity prevents leaving the live terminal. No report is not evidence of work. */
export function terminalToChatRefusal(
  session: Pick<Session, "view" | "state" | "status">,
): string | undefined {
  if (session.view !== "terminal" || session.state !== "running") return undefined;
  if (session.status?.state === "blocked") return "Answer the agent in the terminal first.";
  if (session.status?.state === "working") return "Wait for the agent to finish in the terminal.";
  return undefined;
}

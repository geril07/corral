import type { Session } from "./rpc.ts";

/** Why the live terminal cannot leave for chat. Only a native observer can report uncertainty. */
export function terminalToChatRefusal(
  session: Pick<Session, "view" | "state" | "status" | "terminalActivityUnconfirmed">,
): string | undefined {
  if (session.view !== "terminal" || session.state !== "running") return undefined;
  if (session.terminalActivityUnconfirmed)
    return "Could not confirm that the terminal agent is idle.";
  if (session.status?.state === "blocked") return "Answer the agent in the terminal first.";
  if (session.status?.state === "working") return "Wait for the agent to finish in the terminal.";
  return undefined;
}

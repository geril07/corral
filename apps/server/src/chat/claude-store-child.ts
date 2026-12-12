import { getSessionInfo, getSessionMessages, listSessions } from "@anthropic-ai/claude-agent-sdk";

/**
 * Reads Claude's session store in a child whose `CLAUDE_CONFIG_DIR` is the imported profile's.
 * The SDK resolves that variable from the process environment, so a server reading a different
 * profile's store in-process would see an empty conversation.
 */
const [method, first, second] = process.argv.slice(2);

if (method === "list") {
  const offset = Number(first ?? "0");
  const limit = Number(second ?? "100");
  const sessions = await listSessions({ offset, limit, includeWorktrees: false });
  process.stdout.write(JSON.stringify({ sessions }));
} else if (method === "info") {
  if (first === undefined) throw new Error("an info read needs a session id");
  const session = await getSessionInfo(first);
  process.stdout.write(JSON.stringify({ session: session ?? null }));
} else if (method === "messages") {
  if (first === undefined) throw new Error("a history read needs a session id");
  const messages = await getSessionMessages(first);
  process.stdout.write(JSON.stringify({ messages }));
} else {
  throw new Error(`unknown Claude store read: ${method ?? "none"}`);
}

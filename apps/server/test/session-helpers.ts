import { Session } from "@corral/protocol/rpc";
import { expect } from "vite-plus/test";
import { z } from "zod";
import type { Launch, useFakeAgents } from "./fake-agents.ts";
import { within, type useServer } from "./server-fixture.ts";

type Api = Awaited<ReturnType<ReturnType<typeof useServer>["rpc"]>>;

/** The sessions as `sessions.watch` first reports them. */
export async function sessionsOf(api: Api): Promise<Session[]> {
  const updates = await api.sessions.watch();
  const first = await within(updates.next(), "the sessions");
  await updates.return?.();
  return z.array(Session).parse(first.value);
}

/**
 * The subcommand a launch names, past `codex`'s global `-c key=value` overrides. An agent's own
 * server (`opencode serve`, `codex app-server`) is not a frontend launch.
 */
function isFrontend(launch: Launch): boolean {
  let index = 0;
  while (launch.argv[index] === "-c") index += 2;
  return launch.argv[index] !== "serve" && launch.argv[index] !== "app-server";
}

/** The agent argv without Corral's MCP config pairs, for assertions about the agent's own flags. */
function withoutToolArgs(argv: readonly string[]): string[] {
  const args: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--mcp-config") index++;
    else if (argv[index] === "-c" && (argv[index + 1]?.startsWith("mcp_servers.corral.") ?? false))
      index++;
    else args.push(argv[index]!);
  }
  return args;
}

/**
 * Waits until the fake `agent` has been launched `count` times, then returns those launches.
 * `timeoutMs` is for a test whose own budget is longer, such as a restore of several agents.
 * An agent's own server is not counted: it is infrastructure, one per run or per session.
 */
export async function launchesOf(
  agents: ReturnType<typeof useFakeAgents>,
  agent: Launch["agent"],
  count: number,
  timeoutMs = 10_000,
): Promise<Launch[]> {
  const frontends = async () =>
    (await agents.launches()).filter((launch) => launch.agent === agent && isFrontend(launch));
  await expect
    .poll(async () => (await frontends()).length, {
      timeout: timeoutMs,
      message: `${count} launches of ${agent}`,
    })
    .toBe(count);
  // Corral adds its scoped tool config to every launch; the agent-flag tests see what is left.
  return (await frontends()).map((launch) => ({ ...launch, argv: withoutToolArgs(launch.argv) }));
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

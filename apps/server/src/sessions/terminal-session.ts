import type { TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import { isInsideResolved } from "../files/file-access.ts";
import { LaunchSpawnError, TerminalCloseFailedError } from "./errors.ts";
import { redactLaunchError } from "./launch-diagnostics.ts";
import type { Live, SessionRuntime } from "./session-runtime.ts";
import type { StoredSession } from "./session-store.ts";

export interface TerminalLaunch {
  stored: StoredSession;
  size: TerminalSize;
  env: Record<string, string>;
  sensitiveValues: string[];
}

/**
 * Starts a shell's terminal in the session's workspace. An agent never takes this path: it runs
 * through its chat driver, and a terminal it would occupy is the user's own shell.
 */
export async function launchTerminal(
  runtime: SessionRuntime,
  launch: TerminalLaunch,
): Promise<void> {
  const { stored, size, env, sensitiveValues } = launch;
  const previous = runtime.live.get(stored.id);
  let info: TerminalInfo;
  try {
    info = runtime.terminals.create(
      { cwd: stored.launchCwd, size, env },
      { taskId: stored.taskId, sessionId: stored.id },
    );
  } catch (error) {
    throw new LaunchSpawnError(stored.kind, redactLaunchError(error, sensitiveValues));
  }
  if (previous === undefined) runtime.statuses.delete(stored.id);
  const live: Live = previous ?? { terminalId: null, chat: false, chatStatusToken: "" };
  live.terminalId = info.id;
  live.chat = false;
  runtime.live.set(stored.id, live);
  runtime.launchErrors.delete(stored.id);
  void runtime.terminals
    .get(info.id)
    ?.whenExitRecorded()
    .then(() => runtime.exitedByItself(stored.id, live, { terminalId: info.id }));
}

/**
 * Closes every terminal whose cwd is `workspacePath` or inside it, loose ones included, and
 * resolves once each process is gone. Queued with starts, so a session terminal that was still
 * being opened is already listed; the task's own session terminals are gone by the time the
 * removal asks for this. A close that rejects names its terminal and stops the sweep: removal
 * must not go on while a process holds the directory it is about to delete.
 */
export function closeTerminalsIn(runtime: SessionRuntime, workspacePath: string): Promise<void> {
  return runtime.queue.run(async () => {
    for (const terminal of runtime.terminals.list()) {
      // oxlint-disable-next-line no-await-in-loop -- the compare and the close are per terminal
      if (!(await isInsideResolved(workspacePath, terminal.cwd))) continue;
      try {
        // oxlint-disable-next-line no-await-in-loop -- processes are closed one after the other
        await runtime.terminals.close(terminal.id);
      } catch (error) {
        throw new TerminalCloseFailedError(terminal, error);
      }
    }
  });
}

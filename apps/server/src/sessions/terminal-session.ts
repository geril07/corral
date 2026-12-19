import { isInsideResolved } from "../files/file-access.ts";
import { TerminalCloseFailedError } from "./errors.ts";
import type { SessionRuntime } from "./session-runtime.ts";

/**
 * Closes every terminal whose cwd is `workspacePath` or inside it, standalone ones included, and
 * resolves once each process is gone. A close that rejects names its terminal and stops the sweep:
 * removal must not go on while a process holds the directory it is about to delete.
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

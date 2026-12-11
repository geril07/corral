import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** An agent answered a JSON-RPC request with an error object. */
export class AcpRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly data: unknown;

  constructor(method: string, code: number, message: string, data: unknown) {
    super(`${method} failed: ${message}`);
    this.name = "AcpRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

/** The ACP child is gone, so no request can be answered. */
export class AcpUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "AcpUnavailableError";
  }
}

/** A request did not answer within its deadline; its write may still have reached the agent. */
export class AcpTimeoutError extends Error {
  readonly method: string;

  constructor(method: string, timeoutMs: number) {
    super(
      `the ACP agent did not answer ${method} within ${Math.max(1, Math.round(timeoutMs / 1000))}s`,
    );
    this.name = "AcpTimeoutError";
    this.method = method;
  }
}

export interface AcpClientOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  /** Every agent-to-client notification (`session/update` and any extension method). */
  onNotification(method: string, params: unknown): void;
  /**
   * An agent-to-client request. The resolved value is the JSON-RPC result. Omitted methods are
   * answered as unsupported, except `session/request_permission`, which is cancelled so a
   * frontend that cannot ask never leaves the agent blocked.
   */
  onRequest?(method: string, params: unknown): unknown;
  /** Called exactly once when the child is gone or could not start. */
  onExit?(reason: string | null): void;
  /** The child's pid, as soon as it exists, for the launch's one-writer record. */
  onSpawn?(pid: number): void;
  /** How long a stopped child gets to exit before its process group is killed. */
  exitGraceMs: number;
  /** The longest line tolerated before the stream is treated as corrupt. */
  maxLineBytes?: number;
}

/** The default for a permission request no handler asked to answer. */
const CANCELLED_PERMISSION = { outcome: { outcome: "cancelled" } } as const;

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function idKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * One Agent Client Protocol frontend over a newline-delimited JSON-RPC 2.0 child. It knows no
 * provider: the caller passes the executable, the notifications it handles and the agent's
 * requests. ACP JSON-RPC is one object per LF-terminated line; only LF ends a record, so a
 * U+2028 inside a JSON string cannot split it.
 *
 * The child is spawned in its own process group and killed as a group, so a tool it started does
 * not outlive the frontend. Every exit path rejects pending requests and calls `onExit` once.
 */
export class AcpClient {
  readonly #options: AcpClientOptions;
  readonly #pending = new Map<
    string,
    { method: string; resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  #child: ChildProcessWithoutNullStreams | undefined;
  #buffer = "";
  #writes: Promise<void> = Promise.resolve();
  #stdinEnded = false;
  #closed = false;
  #stopping = false;
  #exitReason: string | undefined;
  #counter = 0;
  #exited: Promise<void> = Promise.resolve();
  #resolveExited: (() => void) | undefined;

  constructor(options: AcpClientOptions) {
    this.#options = options;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** Spawns the child. A failed spawn is reported through `onExit`, never thrown. */
  start(): void {
    this.#exited = new Promise((resolve) => (this.#resolveExited = resolve));
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.#options.command, [...this.#options.args], {
        cwd: this.#options.cwd,
        env: this.#options.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        // No shell: `command` is one executable and `args` is its argv, for every ACP agent.
        shell: false,
      });
    } catch (error) {
      this.#finish(`could not start ${this.#options.command}: ${messageOf(error)}`);
      return;
    }
    this.#child = child;
    if (child.pid !== undefined) this.#options.onSpawn?.(child.pid);
    child.stdin.on("error", () => {
      this.#stdinEnded = true;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    // Drained, never logged: stderr is diagnostics and may repeat a prompt or a credential.
    child.stderr.resume();
    child.once("error", (error) =>
      this.#finish(`could not start ${this.#options.command}: ${messageOf(error)}`),
    );
    child.once("close", (code, signal) => {
      const reason = this.#stopping
        ? null
        : `the ACP agent exited unexpectedly (${exitOf(code, signal)})`;
      this.#finish(reason);
    });
  }

  /** Sends a request and resolves with its result. */
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.#closed) return Promise.reject(this.#unavailable());
    const id = `c${(this.#counter += 1)}`;
    const key = idKey(id);
    const answer = new Promise<T>((resolve, reject) => {
      this.#pending.set(key, {
        method,
        resolve: (result) => resolve(result as T),
        reject,
      });
    });
    void this.#write({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
      const pending = this.#pending.get(key);
      this.#pending.delete(key);
      pending?.reject(error instanceof Error ? error : new Error(messageOf(error)));
    });
    if (timeoutMs === undefined) return answer;
    const timer = setTimeout(
      () => {
        const pending = this.#pending.get(key);
        this.#pending.delete(key);
        pending?.reject(new AcpTimeoutError(method, timeoutMs));
      },
      Math.max(1, timeoutMs),
    );
    timer.unref();
    return answer.finally(() => clearTimeout(timer));
  }

  /** Sends a notification; nothing is expected back. */
  notify(method: string, params: unknown): void {
    void this.#write({ jsonrpc: "2.0", method, params }).catch(() => undefined);
  }

  /** Closes stdin, waits for the child, then kills its group if it is still there. */
  async stop(): Promise<void> {
    if (this.#closed) {
      await this.#exited;
      return;
    }
    this.#stopping = true;
    this.#rejectPending("the chat frontend stopped");
    const child = this.#child;
    if (child === undefined || child.exitCode !== null) {
      this.#finish(null);
      await this.#exited;
      return;
    }
    this.#stdinEnded = true;
    try {
      child.stdin.end();
    } catch {
      // Already closed; the exit handler decides what happens next.
    }
    const exited = await this.#waitForClose();
    if (!exited) {
      this.#kill();
      const killed = await this.#waitForClose();
      if (!killed) this.#finish(null);
    }
    await this.#exited;
  }

  #onStdout(chunk: string): void {
    if (this.#closed) return;
    this.#buffer += chunk;
    let lineEnd = this.#buffer.indexOf("\n");
    while (lineEnd >= 0) {
      const line = stripCarriageReturn(this.#buffer.slice(0, lineEnd));
      this.#buffer = this.#buffer.slice(lineEnd + 1);
      if (line !== "") this.#onLine(line);
      if (this.#closed) return;
      lineEnd = this.#buffer.indexOf("\n");
    }
    const limit = this.#options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    if (this.#buffer.length > limit) {
      this.#fail(`the ACP agent wrote a line longer than ${limit} bytes`, true);
    }
  }

  #onLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.#fail("the ACP agent wrote a line that is not JSON", true);
      return;
    }
    if (!isRecord(value)) {
      this.#fail("the ACP agent wrote a JSON-RPC message that is not an object", true);
      return;
    }
    const method = value["method"];
    const id = value["id"];
    if (typeof method === "string") {
      if (id !== undefined && id !== null) {
        void this.#answerRequest(id, method, value["params"]);
      } else {
        this.#options.onNotification(method, value["params"]);
      }
      return;
    }
    if (id === undefined || id === null) return;
    const pending = this.#pending.get(idKey(id));
    if (pending === undefined) return;
    this.#pending.delete(idKey(id));
    const error = value["error"];
    if (isRecord(error)) {
      const code = typeof error["code"] === "number" ? error["code"] : -32603;
      const message = typeof error["message"] === "string" ? error["message"] : "unknown error";
      pending.reject(new AcpRpcError(pending.method, code, message, error["data"]));
      return;
    }
    pending.resolve(value["result"]);
  }

  async #answerRequest(id: unknown, method: string, params: unknown): Promise<void> {
    let result: unknown;
    try {
      if (this.#options.onRequest !== undefined) {
        result = await this.#options.onRequest(method, params);
      } else if (method === "session/request_permission") {
        result = CANCELLED_PERMISSION;
      } else {
        this.#notifyErrorResult(id, -32601, `unsupported request ${method}`);
        return;
      }
    } catch (error) {
      this.#notifyErrorResult(id, -32603, messageOf(error));
      return;
    }
    await this.#write({ jsonrpc: "2.0", id, result }).catch(() => undefined);
  }

  #notifyErrorResult(id: unknown, code: number, message: string): void {
    void this.#write({ jsonrpc: "2.0", id, error: { code, message } }).catch(() => undefined);
  }

  /** One message on stdin, in order; waits for `drain` rather than buffering without bound. */
  #write(message: Record<string, unknown>): Promise<void> {
    const stdin = this.#child?.stdin;
    if (stdin === undefined || stdin.destroyed || this.#closed || this.#stdinEnded)
      return Promise.reject(this.#unavailable());
    const line = `${JSON.stringify(message)}\n`;
    // `then(run, run)`: one failed write must not leave the chain rejected for every later message.
    const run = () =>
      new Promise<void>((resolve, reject) => {
        if (stdin.destroyed || this.#stdinEnded || this.#closed) {
          reject(this.#unavailable());
          return;
        }
        let flushed: boolean;
        try {
          flushed = stdin.write(line, (error) => {
            if (error) reject(error);
          });
        } catch (error) {
          this.#stdinEnded = true;
          reject(error instanceof Error ? error : this.#unavailable());
          return;
        }
        if (flushed) {
          resolve();
          return;
        }
        const settle = () => {
          stdin.off("drain", settle);
          stdin.off("close", settle);
          resolve();
        };
        stdin.once("drain", settle);
        stdin.once("close", settle);
      });
    this.#writes = this.#writes.then(run, run);
    return this.#writes;
  }

  #fail(reason: string, kill: boolean): void {
    if (this.#closed) return;
    this.#exitReason ??= reason;
    if (kill) this.#kill();
    this.#finish(this.#exitReason);
  }

  /**
   * The child is gone, or was never started: reject pending requests, say why, and tell the
   * caller. Every path out of the client goes through here exactly once.
   */
  #finish(reason: string | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stdinEnded = true;
    this.#rejectPending(reason ?? "the ACP agent stopped");
    this.#resolveExited?.();
    this.#options.onExit?.(reason);
  }

  #rejectPending(detail: string): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) entry.reject(new AcpUnavailableError(detail));
  }

  #unavailable(): AcpUnavailableError {
    return new AcpUnavailableError(this.#exitReason ?? "the ACP agent is not running");
  }

  #kill(): void {
    const pid = this.#child?.pid;
    try {
      if (process.platform !== "win32" && pid !== undefined) {
        process.kill(-pid, "SIGKILL");
        return;
      }
    } catch {
      // The group is gone; the child handle still knows how to stop it.
    }
    this.#child?.kill("SIGKILL");
  }

  #waitForClose(): Promise<boolean> {
    return Promise.race([
      this.#exited.then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), Math.max(1, this.#options.exitGraceMs)).unref(),
      ),
    ]);
  }
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function exitOf(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) return `code ${code}`;
  return signal === null ? "no exit code" : `signal ${signal}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

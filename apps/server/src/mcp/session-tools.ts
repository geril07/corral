import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { GitError } from "../git/git.ts";
import { tokensEqual } from "../status/status-token.ts";
import type { TaskService, WorktreeBinding } from "../tasks/task-service.ts";

/** The one route the agents' tools use; it is not part of the client's capability-gated RPC. */
export const MCP_PATH = "/mcp";
/** The tool names an agent sees once a session's scope is attached. */
export const ATTACH_WORKTREE_TOOL = "corral_attach_worktree";
export const CREATE_WORKTREE_TOOL = "corral_create_worktree";
const TOKEN_ENV = "CORRAL_MCP_TOKEN";
const URL_ENV = "CORRAL_MCP_URL";
/** The response says both what moved and that the running process did not. */
const CWD_NOTE =
  "Task changes, pull requests, and new terminals now use workspacePath. Your current process cwd did not change (still sessionCwd); run edits and git/test commands against workspacePath.";

export interface WorktreeToolResult {
  workspacePath: string;
  branch: string | null;
  ownsWorktree: boolean;
  changed: boolean;
  sessionCwd: string;
  note: string;
}

/**
 * One launch's tool scope: the task and the directory the agent started in, both chosen by the
 * server when the launch happened. The token is the only input from the agent side; a caller
 * cannot name another task, and its workspace argument is checked as a worktree of this task's
 * project before anything is bound.
 */
interface Access {
  sessionId: string;
  taskId: string;
  launchCwd: string;
  token: string;
  active: boolean;
}

export interface SessionToolAccess {
  /**
   * Registers the launch before its process can call a tool; a previous registration for the same
   * session is revoked here, so an old process's token cannot retarget after a restart.
   */
  begin(
    sessionId: string,
    taskId: string,
    launchCwd: string,
  ): {
    env: Record<string, string>;
    /** Claude's CLI takes its MCP servers as a file; the file names the token's env variable. */
    claudeArgs: string[];
  };
  revoke(sessionId: string): void;
}

/**
 * The server side of the agents' worktree tools: a stateless MCP endpoint authenticated by a
 * per-launch token, never by the client access token and never by a URL parameter. A session's
 * identity comes from the registration `begin` wrote before the agent process started, so the
 * tools take no task id and cannot reach another task. Creating a worktree writes Git through the
 * task service; attaching only binds an existing one, which stays external and unowned.
 */
export class AgentToolSessions implements SessionToolAccess {
  readonly #tasks: Pick<TaskService, "attachWorktree" | "createWorktree">;
  readonly #home: string;
  readonly #mcpUrl: () => string;
  readonly #claudeConfigDir: string;
  readonly #byToken = new Map<string, Access>();
  readonly #bySession = new Map<string, Access>();

  constructor(options: {
    tasks: Pick<TaskService, "attachWorktree" | "createWorktree">;
    dataDir: string;
    home: string;
    /** Resolved per launch; a start happens after the server listened. */
    mcpUrl: () => string;
  }) {
    this.#tasks = options.tasks;
    this.#home = options.home;
    this.#mcpUrl = options.mcpUrl;
    this.#claudeConfigDir = join(options.dataDir, "mcp");
  }

  begin(
    sessionId: string,
    taskId: string,
    launchCwd: string,
  ): { env: Record<string, string>; claudeArgs: string[] } {
    const url = this.#mcpUrl();
    if (url === "") throw new Error("the MCP endpoint is not listening");
    // A second leg of a live session (Codex's chat joining a live terminal) must keep the
    // credential the running process already has; only a launch after a stop registers anew.
    const current = this.#bySession.get(sessionId);
    if (current?.active === true && current.taskId === taskId && current.launchCwd === launchCwd)
      return {
        env: { [TOKEN_ENV]: current.token, [URL_ENV]: url },
        claudeArgs: ["--mcp-config", this.#claudeConfigPath(sessionId)],
      };
    this.revoke(sessionId);
    const access: Access = {
      sessionId,
      taskId,
      launchCwd,
      token: randomBytes(32).toString("base64url"),
      active: true,
    };
    this.#byToken.set(access.token, access);
    this.#bySession.set(sessionId, access);
    const configPath = join(this.#claudeConfigDir, `claude-${safeName(sessionId)}.json`);
    this.#writeClaudeConfig(configPath, url);
    return {
      env: { [TOKEN_ENV]: access.token, [URL_ENV]: url },
      // The file names the variable, so the token reaches the CLI through its environment only.
      claudeArgs: ["--mcp-config", configPath],
    };
  }

  revoke(sessionId: string): void {
    const access = this.#bySession.get(sessionId);
    if (access === undefined) return;
    access.active = false;
    this.#byToken.delete(access.token);
    this.#bySession.delete(sessionId);
    rmSync(this.#claudeConfigPath(sessionId), { force: true });
  }

  revokeAll(): void {
    for (const sessionId of this.#bySession.keys()) this.revoke(sessionId);
  }

  /** The active launch a bearer token names; an old token answers `undefined`. */
  accessFor(token: string): Access | undefined {
    for (const access of this.#byToken.values()) {
      if (access.active && tokensEqual(access.token, token)) return access;
    }
    return undefined;
  }

  /** The attach the tool performs, re-checking the lease immediately before the binding is written. */
  async attach(access: Access, path: string): Promise<WorktreeToolResult> {
    const bound = await this.#tasks.attachWorktree(this.#caller(access), path, this.#home);
    return this.#payload(access, bound);
  }

  /** The create the tool performs; the task service owns the authorization check before its write. */
  async create(
    access: Access,
    input: { branch?: string; base?: string },
  ): Promise<WorktreeToolResult> {
    const bound = await this.#tasks.createWorktree(this.#caller(access), input);
    return this.#payload(access, bound);
  }

  #caller(access: Access): {
    taskId: string;
    launchCwd: string;
    authorized(): boolean;
  } {
    return {
      taskId: access.taskId,
      launchCwd: access.launchCwd,
      authorized: () => access.active && this.#byToken.get(access.token) === access,
    };
  }

  #payload(access: Access, bound: WorktreeBinding): WorktreeToolResult {
    return {
      workspacePath: bound.workspacePath,
      branch: bound.branch,
      ownsWorktree: bound.ownsWorktree,
      changed: bound.changed,
      sessionCwd: access.launchCwd,
      note: CWD_NOTE,
    };
  }

  #claudeConfigPath(sessionId: string): string {
    return join(this.#claudeConfigDir, `claude-${safeName(sessionId)}.json`);
  }

  /**
   * Claude Code expands `${VAR}` in `.mcp.json` headers, so the file never holds the token. The
   * 0600 file and 0700 directory are for the URL and server definition, not a secret.
   */
  #writeClaudeConfig(path: string, url: string): void {
    mkdirSync(this.#claudeConfigDir, { recursive: true, mode: 0o700 });
    chmodSync(this.#claudeConfigDir, 0o700);
    const config = {
      mcpServers: {
        corral: {
          type: "http",
          url,
          headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
        },
      },
    };
    writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  }
}

/**
 * One stateless MCP request. Authorization is checked before any JSON-RPC parsing, and every
 * request builds its own server because no session state is kept between calls. `GET` (the
 * optional server-push stream) is refused: the tools send no notifications.
 */
export async function handleMcpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  tools: AgentToolSessions,
): Promise<void> {
  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST" }).end();
    return;
  }
  const length = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(length) && length > 1_048_576) {
    response.writeHead(413, { connection: "close" }).end();
    return;
  }
  const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (token === undefined) {
    response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    return;
  }
  const access = tools.accessFor(token);
  if (access === undefined) {
    response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    return;
  }
  const server = new McpServer({ name: "corral", version: "1.0.0" });
  server.registerTool(
    CREATE_WORKTREE_TOOL,
    {
      description:
        "Create a Git worktree of this task's project under Corral's worktree root and use it for the task's changes and new terminals. The running agent's cwd does not change.",
      inputSchema: {
        branch: z
          .string()
          .min(1)
          .optional()
          .describe("New branch name; generated from the task title when omitted"),
        base: z
          .string()
          .min(1)
          .optional()
          .describe("Branch or commit to start from; the project's default base when omitted"),
      },
    },
    async ({ branch, base }) => {
      try {
        const result = await tools.create(access, {
          ...(branch === undefined ? {} : { branch }),
          ...(base === undefined ? {} : { base }),
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof GitError ? error.message : "could not create the worktree",
            },
          ],
        };
      }
    },
  );
  server.registerTool(
    ATTACH_WORKTREE_TOOL,
    {
      description:
        "Use an existing Git worktree of this task's project for the task's changes and new terminals. The running agent's cwd does not change.",
      inputSchema: { path: z.string().min(1).describe("Absolute path, or ~/ and relative paths") },
    },
    async ({ path }) => {
      try {
        const result = await tools.attach(access, path);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof GitError ? error.message : "could not attach the worktree",
            },
          ],
        };
      }
    },
  );
  const transport = new StreamableHTTPServerTransport({
    // No generator: stateless, so each POST is authorized by its token alone.
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

function safeName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
}

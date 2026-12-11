import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import {
  READ_HISTORY_MAX_CHARS,
  renderChatHistoryRead,
  type ChatHistoryPayload,
} from "../chat/chat-history-read.ts";
import { READ_HISTORY_TOOL } from "../chat/chat-handoff.ts";
import {
  CHAT_HISTORY_READ_MAX_LIMIT,
  type ChatHistoryReadQuery,
  type ChatHistoryReadResult,
} from "../chat/chat-timeline-store.ts";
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
 * A structured chat session's own persisted timeline, as the history tool sees it. The session id
 * is the caller's token scope, never an argument, so a read cannot name another task or session.
 */
export interface SessionHistoryAccess {
  /** True only for a structured chat session that has persisted rows to read back. */
  available(sessionId: string): boolean;
  read(sessionId: string, query: ChatHistoryReadQuery): ChatHistoryReadResult;
}

/**
 * The server side of the agents' worktree and history tools: a stateless MCP endpoint
 * authenticated by a per-launch token, never by the client access token and never by a URL
 * parameter. A session's identity comes from the registration `begin` wrote before the agent
 * process started, so the tools take no task id and cannot reach another task. Creating a
 * worktree writes Git through the task service; attaching only binds an existing one, which stays
 * external and unowned. History reads are scoped to the same session and only advertised when its
 * structured chat timeline has rows, so a new or terminal session carries no extra tool schema.
 */
export class AgentToolSessions implements SessionToolAccess {
  readonly #tasks: Pick<TaskService, "attachWorktree" | "createWorktree">;
  readonly #history: SessionHistoryAccess | undefined;
  readonly #home: string;
  readonly #mcpUrl: () => string;
  readonly #claudeConfigDir: string;
  readonly #byToken = new Map<string, Access>();
  readonly #bySession = new Map<string, Access>();

  constructor(options: {
    tasks: Pick<TaskService, "attachWorktree" | "createWorktree">;
    /** The chat timeline behind `corral_read_history`; omitted when the build has none. */
    history?: SessionHistoryAccess | undefined;
    dataDir: string;
    home: string;
    /** Resolved per launch; a start happens after the server listened. */
    mcpUrl: () => string;
  }) {
    this.#tasks = options.tasks;
    this.#history = options.history;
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
    // A second leg of a live session must keep the credential the running process already has;
    // only a launch after a stop registers anew.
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

  /** Whether this launch may be shown and may call `corral_read_history` at all. */
  readsHistory(access: Access): boolean {
    return access.active && this.#history?.available(access.sessionId) === true;
  }

  /**
   * Reads the caller's own history. A token from a revoked launch, a session without persisted
   * chat, and an unknown id all end as a refusal; a row of another session is merely absent.
   */
  readHistory(
    access: Access,
    input: {
      itemId?: string | undefined;
      fromSeq?: number | undefined;
      limit?: number | undefined;
      textOffset?: number | undefined;
      maxChars?: number | undefined;
    },
  ): ChatHistoryPayload {
    if (!access.active || this.#byToken.get(access.token) !== access) {
      throw new Error("the calling agent session is no longer active");
    }
    const history = this.#history;
    if (history === undefined || !history.available(access.sessionId)) {
      throw new Error("this session has no persisted chat history to read");
    }
    const result = history.read(access.sessionId, {
      ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
      ...(input.fromSeq === undefined ? {} : { fromSeq: input.fromSeq }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    });
    if (input.itemId !== undefined && result.items.length === 0) {
      throw new Error(`No active chat history item with id ${JSON.stringify(input.itemId)}.`);
    }
    return renderChatHistoryRead(result, {
      ...(input.textOffset === undefined ? {} : { textOffset: input.textOffset }),
      ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
    });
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
  if (tools.readsHistory(access)) {
    server.registerTool(
      READ_HISTORY_TOOL,
      {
        description:
          "Read this session's older chat messages and tool output that were omitted from the handoff summary. Read one item by itemId, or page forward from a seq. Returns redacted text in bounded chunks with the offset for the next chunk.",
        inputSchema: {
          itemId: z
            .string()
            .min(1)
            .optional()
            .describe("Item id from the handoff summary's omitted list"),
          fromSeq: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("Read active items forward from this seq"),
          limit: z
            .number()
            .int()
            .min(1)
            .max(CHAT_HISTORY_READ_MAX_LIMIT)
            .optional()
            .describe(`Items per page, at most ${CHAT_HISTORY_READ_MAX_LIMIT}`),
          textOffset: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Continue the first returned item from this character offset"),
          maxChars: z
            .number()
            .int()
            .min(200)
            .max(READ_HISTORY_MAX_CHARS)
            .optional()
            .describe(`Total text budget of this read, at most ${READ_HISTORY_MAX_CHARS}`),
        },
      },
      async (input) => {
        try {
          return {
            content: [{ type: "text", text: JSON.stringify(tools.readHistory(access, input)) }],
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : "could not read the chat history",
              },
            ],
          };
        }
      },
    );
  }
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

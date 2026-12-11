import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { SessionService } from "../sessions/session-service.ts";
import type { TuiIdentityReport } from "../sessions/session-runtime.ts";

const IDENTITY_PATH = /^\/sessions\/([^/]+)\/tui-identity$/;
const MAX_BODY_BYTES = 8 * 1024;
const BEARER = /^Bearer (.+)$/;

const Route = z.object({
  type: z.string().max(64),
  sessionID: z.string().max(256).optional(),
});
const Report = z.object({
  instance: z.string().max(256).optional(),
  pid: z.number().int().positive().optional(),
  route: Route,
});

export function tuiIdentityPath(sessionId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/tui-identity`;
}

/** The session id when `pathname` is a TUI identity report path. */
export function tuiIdentitySessionId(pathname: string): string | undefined {
  const match = IDENTITY_PATH.exec(pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
}

/**
 * `POST /sessions/:id/tui-identity` with the launch's bearer token: the route the TUI plugin sees.
 * The endpoint carries no command; a report only names an existing native conversation.
 */
export async function handleTuiIdentityReport(
  request: IncomingMessage,
  response: ServerResponse,
  sessionId: string,
  sessions: SessionService,
): Promise<void> {
  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST" }).end();
    return;
  }
  const token = BEARER.exec(request.headers.authorization ?? "")?.[1];
  if (token === undefined) {
    response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    return;
  }
  const body = await readBody(request);
  if (body === undefined) {
    response.writeHead(413, { connection: "close" }).end();
    return;
  }
  const report = parse(body);
  if (report === undefined) {
    response.writeHead(400).end();
    return;
  }
  const outcome = sessions.reportTuiIdentity(sessionId, token, report);
  response.writeHead(outcome === "accepted" ? 204 : outcome === "forbidden" ? 403 : 404).end();
}

function parse(body: string): TuiIdentityReport | undefined {
  try {
    const parsed = Report.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

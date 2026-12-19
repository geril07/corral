import { z } from "zod";

/**
 * Bump when an older peer would misread a reply or fail to decode one: this number is wire
 * compatibility only. Optional functionality travels in `server.info.features` (tolerant reads,
 * capability-gated writes) and authority in a principal's scopes; neither changes this number.
 *
 * 29 is the final keybinding-related break: configuration ownership moved to raw `keys` overrides
 * and the protocol no longer carries `ActionId` or the client defaults.
 * 34 adds `antigravity` to `AgentKind`, which an older peer cannot decode in a config or session.
 * 35 adds `provider-switch` items, `chat.switchProvider`, `chat.retrySwitch`, and `TASK_AGENT_EXISTS`.
 * 36 adds `acp` to `AgentKind` with `acpAgents` in the config and `acpAgentId` on sessions, tasks
 * and switch targets; an older peer cannot decode a custom ACP agent.
 * 37 adds child-scope `subagents` to snapshots and events, `chat.subagents`, and `subagentId` on
 * `chat.watch`: an older peer cannot decode them.
 * 38 adds optional `cwd`, `branch`, and `pendingRequestCount` on `ChatSubagentDescriptor`, and
 * optional `subagentId` on `chat.send`, `chat.abort`, and `chat.respond`.
 * 39 adds `chat.search`, `chat.fork`, `chat.rewind` and their `STALE_EPOCH` refusal; an older peer
 * cannot decode the task and session a fork returns.
 * 40 adds `attachmentIds` on `chat.send`/`chat.switchProvider`, attachment refs on user messages,
 * and the authenticated attachment HTTP routes: an older peer cannot decode or address them.
 * 41 adds `chat.stageSwitch`, `stagedSwitch` on the chat state, and a complete `ChatTurnChoice`
 * on staged targets and queued messages; an older server has no stage procedure.
 * 42 adds `attachmentIds` on `tasks.create` and the staged upload query: an older server's strict
 * create input rejects the field.
 * 43 adds `chat.retryFirstTurn` and the pending first turn on sessions: an older server has no
 * retry procedure.
 * 44 removes `Session.view`, the `view` on `sessions.start` and a task's agent, `tasks.view` and
 * `projects.<path>.view`, `ImportCandidate.view`, the `terminalChat` procedures and
 * `LAUNCH_VIEW_UNSUPPORTED`: an older peer sends or expects a view this server cannot honor.
 * 45 addresses fork and rewind by item id and returns the restored message on rewind.
 * 46 adds subagent results and waiting status, unknown to older timeline readers.
 * 47 adds shared model target order and provider display names on models.
 * 48 adds the stored next-turn selection to cold chat history.
 * 49 unifies task terminals into `Terminal` (`TerminalInfo` drops `sessionId`, `CreateTerminalInput`
 * adds `taskId`, `terminals.setLabel` drops `NOT_A_LOOSE_TERMINAL`), and makes `Session` chat-only
 * (`SessionKind` drops `"shell"`, `Session` drops `terminalId`).
 */
export const PROTOCOL_VERSION = 49;

/**
 * Every WebSocket URL carries the client's version as `?protocol=N`. The handshake lives in
 * the URL rather than in a first message because oRPC owns every message on the RPC socket.
 */
export const PROTOCOL_QUERY_PARAM = "protocol";

/**
 * On a mismatch the server completes the upgrade and closes with this code: browsers cannot
 * read an HTTP rejection of an upgrade, but they can read a close code and reason.
 */
export const PROTOCOL_MISMATCH_CLOSE_CODE = 4001;

/**
 * A request that presents the Corral marker with a wrong token is closed with this code after
 * the upgrade, so a client can name the refused access token and stop retrying. It is additive:
 * a peer from before the code existed treats it as an unknown close and retries, as it does
 * today. A request with no access token still gets an HTTP rejection before any routing.
 */
export const ACCESS_TOKEN_REFUSED_CLOSE_CODE = 4002;

/** Close reasons for a socket refused after the upgrade; the code alone cannot say which. */
export const WS_CLOSE_REASON_REVOKED = "revoked";
export const WS_CLOSE_REASON_TICKET_INVALID = "ticket-invalid";

export const ProtocolMismatchReason = z.object({ serverProtocolVersion: z.number().int() });
export type ProtocolMismatchReason = z.infer<typeof ProtocolMismatchReason>;

/**
 * The access token travels as a WebSocket subprotocol, never in the URL: browsers can set
 * subprotocols but not headers, and URLs end up in logs, diagnostics and Referer headers.
 * The marker is negotiated back so the token itself is not echoed in the response.
 */
export const ACCESS_TOKEN_SUBPROTOCOL = "corral.access-token";

/**
 * The same per-run token, for authenticated plain HTTP (`fetch`) routes that are not WebSockets.
 * A header, not the URL, for the same reason as the subprotocol: request URLs reach logs and
 * Referer headers.
 */
export const ACCESS_TOKEN_HEADER = "x-corral-access-token";

/**
 * A remote device presents a short-lived ticket the same way, so the pairing secret is never sent
 * again after it is redeemed. The ticket is refused by target when it does not match the route.
 */
export const TICKET_SUBPROTOCOL = "corral.ticket";

/**
 * A WebSocket subprotocol is an HTTP token (RFC 7230): an access token with a space or other
 * separator makes the browser's `WebSocket` constructor throw before any connection exists.
 */
const ACCESS_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isAccessToken(token: string): boolean {
  // `$` also matches before a final newline, so compare the whole match with the input.
  return ACCESS_TOKEN_PATTERN.exec(token)?.[0] === token;
}

/** What a client offers when it opens a socket to a server. */
export function accessTokenProtocols(accessToken: string): string[] {
  if (accessToken.length === 0) throw new Error("server access token is empty");
  if (!isAccessToken(accessToken)) {
    throw new TypeError("server access token is not a valid WebSocket token");
  }
  return [ACCESS_TOKEN_SUBPROTOCOL, accessToken];
}

/** What a client offers when it redeems a one-use ticket for a socket. */
export function ticketProtocols(ticket: string): string[] {
  if (ticket.length === 0) throw new Error("pairing ticket is empty");
  if (!isAccessToken(ticket)) {
    throw new TypeError("pairing ticket is not a valid WebSocket token");
  }
  return [TICKET_SUBPROTOCOL, ticket];
}

/** What a client offered: whether it named the marker, and the token after it when it did. */
export interface OfferedAccessToken {
  readonly hasMarker: boolean;
  readonly token: string | undefined;
}

/**
 * A marker with no token is still an offer of the access token: the server upgrades and refuses
 * it with a close code, so the client learns to stop retrying instead of seeing an unreadable
 * HTTP rejection. A missing marker stays a pre-upgrade rejection.
 */
export function parseOfferedAccessToken(protocols: Iterable<string>): OfferedAccessToken {
  const offered = [...protocols];
  const marker = offered.indexOf(ACCESS_TOKEN_SUBPROTOCOL);
  return { hasMarker: marker !== -1, token: marker === -1 ? undefined : offered[marker + 1] };
}

/** Server side: the access token offered after the marker, if a client offered one. */
export function accessTokenFromProtocols(protocols: Iterable<string>): string | undefined {
  return parseOfferedAccessToken(protocols).token;
}

/**
 * Which credential a client offered, and the token after its marker. A client offers exactly one;
 * the access-token marker wins when both appear so the local-bootstrap path behaves as before.
 */
export type OfferedCredential =
  | {
      readonly kind: "access-token";
      readonly hasMarker: true;
      readonly token: string | undefined;
    }
  | { readonly kind: "ticket"; readonly hasMarker: true; readonly token: string | undefined }
  | { readonly kind: null; readonly hasMarker: false; readonly token: undefined };

export function parseOfferedCredential(protocols: Iterable<string>): OfferedCredential {
  const offered = [...protocols];
  const accessToken = parseOfferedAccessToken(offered);
  if (accessToken.hasMarker) {
    return { kind: "access-token", hasMarker: true, token: accessToken.token };
  }
  const marker = offered.indexOf(TICKET_SUBPROTOCOL);
  if (marker !== -1) return { kind: "ticket", hasMarker: true, token: offered[marker + 1] };
  return { kind: null, hasMarker: false, token: undefined };
}

/** Adds the protocol version to a server URL and a path such as `/rpc`. */
export function protocolUrl(serverUrl: string, path: string): string {
  const url = new URL(path, serverUrl);
  url.searchParams.set(PROTOCOL_QUERY_PARAM, String(PROTOCOL_VERSION));
  return url.toString();
}

/** Server side: `null` when the client speaks our version, else the close reason to send. */
export function checkProtocolVersion(url: URL): ProtocolMismatchReason | null {
  return url.searchParams.get(PROTOCOL_QUERY_PARAM) === String(PROTOCOL_VERSION)
    ? null
    : { serverProtocolVersion: PROTOCOL_VERSION };
}

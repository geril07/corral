import { z } from "zod";

/**
 * Bump when an older peer would misread a reply or fail to decode one: this number is wire
 * compatibility only. Optional functionality travels in `server.info.features` (tolerant reads,
 * capability-gated writes) and authority in a principal's scopes; neither changes this number.
 */
export const PROTOCOL_VERSION = 29;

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
 * the upgrade, so a client can name the refused capability and stop retrying. It is additive:
 * a peer from before the code existed treats it as an unknown close and retries, as it does
 * today. A request with no capability still gets an HTTP rejection before any routing.
 */
export const CAPABILITY_REFUSED_CLOSE_CODE = 4002;

/** Close reasons for a socket refused after the upgrade; the code alone cannot say which. */
export const WS_CLOSE_REASON_REVOKED = "revoked";
export const WS_CLOSE_REASON_TICKET_INVALID = "ticket-invalid";

export const ProtocolMismatchReason = z.object({ serverProtocolVersion: z.number().int() });
export type ProtocolMismatchReason = z.infer<typeof ProtocolMismatchReason>;

/**
 * The capability travels as a WebSocket subprotocol, never in the URL: browsers can set
 * subprotocols but not headers, and URLs end up in logs, diagnostics and Referer headers.
 * The marker is negotiated back so the token itself is not echoed in the response.
 */
export const CAPABILITY_SUBPROTOCOL = "corral.capability";

/**
 * A remote device presents a short-lived ticket the same way, so the pairing secret is never sent
 * again after it is redeemed. The ticket is refused by target when it does not match the route.
 */
export const TICKET_SUBPROTOCOL = "corral.ticket";

/**
 * A WebSocket subprotocol is an HTTP token (RFC 7230): a capability with a space or other
 * separator makes the browser's `WebSocket` constructor throw before any connection exists.
 */
const CAPABILITY_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isCapabilityToken(capability: string): boolean {
  // `$` also matches before a final newline, so compare the whole match with the input.
  return CAPABILITY_TOKEN.exec(capability)?.[0] === capability;
}

/** What a client offers when it opens a socket to a server. */
export function capabilityProtocols(capability: string): string[] {
  if (capability.length === 0) throw new Error("server capability is empty");
  if (!isCapabilityToken(capability)) {
    throw new TypeError("server capability is not a valid WebSocket token");
  }
  return [CAPABILITY_SUBPROTOCOL, capability];
}

/** What a client offers when it redeems a one-use ticket for a socket. */
export function ticketProtocols(ticket: string): string[] {
  if (ticket.length === 0) throw new Error("pairing ticket is empty");
  if (!isCapabilityToken(ticket)) {
    throw new TypeError("pairing ticket is not a valid WebSocket token");
  }
  return [TICKET_SUBPROTOCOL, ticket];
}

/** What a client offered: whether it named the marker, and the token after it when it did. */
export interface OfferedCapability {
  readonly hasMarker: boolean;
  readonly token: string | undefined;
}

/**
 * A marker with no token is still an offer of the capability: the server upgrades and refuses it
 * with a close code, so the client learns to stop retrying instead of seeing an unreadable HTTP
 * rejection. A missing marker stays a pre-upgrade rejection.
 */
export function parseOfferedCapability(protocols: Iterable<string>): OfferedCapability {
  const offered = [...protocols];
  const marker = offered.indexOf(CAPABILITY_SUBPROTOCOL);
  return { hasMarker: marker !== -1, token: marker === -1 ? undefined : offered[marker + 1] };
}

/** Server side: the capability offered after the marker, if a client offered one. */
export function capabilityFromProtocols(protocols: Iterable<string>): string | undefined {
  return parseOfferedCapability(protocols).token;
}

/**
 * Which credential a client offered, and the token after its marker. A client offers exactly one;
 * the capability marker wins when both appear so the local-bootstrap path behaves as before.
 */
export type OfferedCredential =
  | { readonly kind: "capability"; readonly hasMarker: true; readonly token: string | undefined }
  | { readonly kind: "ticket"; readonly hasMarker: true; readonly token: string | undefined }
  | { readonly kind: null; readonly hasMarker: false; readonly token: undefined };

export function parseOfferedCredential(protocols: Iterable<string>): OfferedCredential {
  const offered = [...protocols];
  const capability = parseOfferedCapability(offered);
  if (capability.hasMarker) return { kind: "capability", hasMarker: true, token: capability.token };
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

import type { DesktopBridge } from "@corral/protocol/desktop-bridge";
import { isAccessToken } from "@corral/protocol/handshake";
import type { ServerTarget } from "@corral/protocol/server-target";
import { resolveServerUrl, type PageLocation } from "./server-url.ts";

/** Query parameter inside the hash route that carries an access token on a first load. */
export const ACCESS_TOKEN_HASH_PARAM = "accessToken";

/** Session storage key that keeps the server URL and access token paired across reloads. */
export const SERVER_TARGET_STORAGE_KEY = "corral.server-target";

/** Why a page could not resolve a server target; the message stays the detailed cause. */
export type ServerTargetFailure =
  | { kind: "desktop-endpoint" }
  | { kind: "invalid-url"; given: string | undefined }
  | { kind: "empty-access-token" }
  | { kind: "invalid-access-token" }
  | { kind: "no-access-token" }
  | { kind: "other-server"; storedUrl: string; url: string };

/** A bootstrap failure a surface can name, without parsing the sentence it shows. */
export class ServerTargetError extends Error {
  readonly failure: ServerTargetFailure;

  constructor(failure: ServerTargetFailure, message: string) {
    super(message);
    this.name = "ServerTargetError";
    this.failure = failure;
  }
}

/** The typed failure behind an error from `resolveServerTarget`, when it is one of ours. */
export function serverTargetFailure(error: unknown): ServerTargetFailure | undefined {
  return error instanceof ServerTargetError ? error.failure : undefined;
}

export interface ServerTargetStorage {
  /** Untrusted JSON from session storage; `resolveServerTarget` validates it. */
  read(): unknown;
  write(target: ServerTarget): void;
}

export interface ResolveServerTargetOptions {
  location: PageLocation & { hash: string };
  /** Present in the desktop app; its endpoint comes from the owner-only endpoint file. */
  bridge?: DesktopBridge | undefined;
  /** Browser/dev only: keeps the URL and access token paired without putting them in a request URL. */
  storage?: ServerTargetStorage | undefined;
  /** Browser/dev only: removes the access token from the visible hash before the router starts. */
  applyHash?: ((hash: string) => void) | undefined;
}

/**
 * Where this page connects and which access token it presents. Desktop mode uses the preload
 * bridge. Browser/dev mode takes an explicit access token from `#/route?accessToken=...`, stores
 * the target for reloads and strips it from the route. A stored access token is only reused for
 * the same server URL; an explicit new access token replaces the pair. A page with neither fails
 * instead of opening an unauthenticated socket or sending a token to another server.
 */
export async function resolveServerTarget(
  options: ResolveServerTargetOptions,
): Promise<ServerTarget> {
  if (options.bridge) {
    const target = await options.bridge.server();
    if (!isServerTarget(target)) {
      throw new ServerTargetError(
        { kind: "desktop-endpoint" },
        "The desktop app did not provide a usable server endpoint.",
      );
    }
    return target;
  }

  let url: string;
  try {
    url = resolveServerUrl(options.location);
  } catch (error) {
    throw new ServerTargetError(
      {
        kind: "invalid-url",
        given: new URLSearchParams(options.location.search).get("server") ?? undefined,
      },
      error instanceof Error ? error.message : String(error),
    );
  }
  const fromHash = takeAccessTokenFromHash(options.location.hash);
  if (fromHash.accessToken !== undefined) {
    if (fromHash.accessToken.length === 0) {
      throw new ServerTargetError(
        { kind: "empty-access-token" },
        "The server access token in the URL is empty. Open this page with the access token from endpoint.json.",
      );
    }
    if (!isAccessToken(fromHash.accessToken)) {
      throw new ServerTargetError(
        { kind: "invalid-access-token" },
        "The server access token in the URL is not a valid token. Paste the access token from endpoint.json.",
      );
    }
    const target = { url, accessToken: fromHash.accessToken };
    options.storage?.write(target);
    options.applyHash?.(fromHash.hash);
    return target;
  }

  const stored = options.storage?.read();
  if (!isServerTarget(stored)) {
    if (hasInvalidStoredAccessToken(stored)) {
      throw new ServerTargetError(
        { kind: "invalid-access-token" },
        "The saved server access token is not a valid token. Open this page with the access token " +
          "from endpoint.json.",
      );
    }
    throw new ServerTargetError(
      { kind: "no-access-token" },
      "No server access token. Start Corral from the desktop app, or open this page with " +
        `#/route?${ACCESS_TOKEN_HASH_PARAM}=<access token from endpoint.json>.`,
    );
  }
  if (stored.url !== url) {
    // Never offer a stored access token to a server the user was redirected to.
    throw new ServerTargetError(
      { kind: "other-server", storedUrl: stored.url, url },
      `The saved access token belongs to ${stored.url}, not ${url}. Open this page with that ` +
        `server's #/route?${ACCESS_TOKEN_HASH_PARAM}=<access token from endpoint.json>.`,
    );
  }
  return stored;
}

export function isServerTarget(value: unknown): value is ServerTarget {
  return (
    typeof value === "object" &&
    value !== null &&
    "url" in value &&
    typeof value.url === "string" &&
    "accessToken" in value &&
    typeof value.accessToken === "string" &&
    value.accessToken.length > 0 &&
    isAccessToken(value.accessToken)
  );
}

function hasInvalidStoredAccessToken(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "accessToken" in value &&
    typeof value.accessToken === "string" &&
    value.accessToken.length > 0 &&
    !isAccessToken(value.accessToken)
  );
}

/**
 * Hash history owns everything after `#`, so the access token is a query parameter of the route
 * rather than a second fragment. It is removed before the router sees the route.
 */
function takeAccessTokenFromHash(hash: string): {
  accessToken?: string;
  hash: string;
} {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const queryAt = raw.indexOf("?");
  if (queryAt === -1) return { hash };
  const route = raw.slice(0, queryAt) || "/";
  const params = new URLSearchParams(raw.slice(queryAt + 1));
  const accessToken = params.get(ACCESS_TOKEN_HASH_PARAM) ?? undefined;
  if (accessToken === undefined) return { hash };
  params.delete(ACCESS_TOKEN_HASH_PARAM);
  const query = params.toString();
  return { accessToken, hash: `#${route}${query.length > 0 ? `?${query}` : ""}` };
}

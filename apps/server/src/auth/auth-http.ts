import { OWNER_SCOPES } from "@corral/protocol/auth";
import type { Principal } from "@corral/protocol/auth";
import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { AdmissionService } from "./admission.ts";
import type { PairedDeviceStore } from "./paired-devices.ts";
import type { PairingCodeStore } from "./pairing-codes.ts";
import type { WsTicketStore, WsTicketTarget } from "./ws-tickets.ts";

const COOKIE_MAX_AGE_SECONDS = 31_536_000;
const MAX_JSON_BODY_BYTES = 8 * 1024;
const MAX_RATE_LIMIT_KEYS = 1024;
const DEFAULT_PAIR_RATE_LIMIT: PairRateLimitOptions = {
  maxAttempts: 10,
  windowMs: 5 * 60_000,
};

const PairBody = z.object({
  code: z.string().min(1).max(64),
  deviceName: z.string().trim().min(1).max(64).optional(),
});

const WsTicketBody = z.discriminatedUnion("target", [
  z.object({ target: z.literal("rpc") }),
  z.object({ target: z.literal("terminal"), terminalId: z.string().min(1).max(256) }),
]);

export interface PairRateLimitOptions {
  readonly maxAttempts: number;
  readonly windowMs: number;
}

export interface AuthHttpOptions {
  readonly serverId: string;
  /**
   * The HTTPS origins the server publishes right now. Read per request so a domain saved or removed
   * from the device list takes effect without a restart.
   */
  readonly publicUrls?: () => readonly URL[];
  readonly clientPort: () => number | undefined;
  readonly admission: AdmissionService;
  readonly devices: PairedDeviceStore;
  readonly pairingCodes: PairingCodeStore;
  readonly tickets: WsTicketStore;
  readonly pairRateLimit?: PairRateLimitOptions | undefined;
  readonly now?: () => number;
}

/**
 * The principal an ordinary HTTP request presents: the access token in its header, or a paired
 * device's session cookie. `null` when it presents neither a valid token nor a live cookie. The
 * same admission service and cookie mode the auth routes use, so an HTTP route cannot drift into
 * a second auth boundary.
 */
export function requestPrincipal(
  request: IncomingMessage,
  options: {
    readonly admission: AdmissionService;
    readonly publicUrls?: (() => readonly URL[]) | undefined;
    readonly clientPort: () => number | undefined;
  },
): Principal | null {
  const header = request.headers[ACCESS_TOKEN_HEADER];
  const token = Array.isArray(header) ? header[0] : header;
  if (typeof token === "string" && token.length > 0) {
    const principal = options.admission.admitAccessToken(token);
    if (principal !== null) return principal;
  }
  const mode = resolveCookieMode(request, options.publicUrls?.() ?? [], options.clientPort());
  const secret = readCookie(request.headers.cookie, mode.name);
  return secret === undefined ? null : options.admission.admitDeviceSecret(secret);
}

type CookieMode =
  | {
      readonly kind: "public-https";
      readonly name: string;
      readonly secure: true;
      readonly origin: string;
    }
  | { readonly kind: "http"; readonly name: string; readonly secure: false };

/**
 * Handles `/auth/pair`, `/auth/session`, `/auth/ws-ticket`, and `/auth/logout` on the client HTTP
 * listener. Returns `true` when the request path was handled, `false` to fall through to static
 * web serving.
 */
export function createAuthHttpHandler(
  options: AuthHttpOptions,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  const rateLimiter = new SlidingWindowRateLimiter(
    options.pairRateLimit ?? DEFAULT_PAIR_RATE_LIMIT,
    options.now ?? Date.now,
  );

  return (request, response) => {
    const pathname = requestPathname(request.url);
    if (
      pathname !== "/auth/pair" &&
      pathname !== "/auth/session" &&
      pathname !== "/auth/ws-ticket" &&
      pathname !== "/auth/logout"
    ) {
      return false;
    }
    void handleAuthRoute(pathname, request, response, options, rateLimiter).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "cache-control": "no-store" });
      }
      response.end();
    });
    return true;
  };
}

async function handleAuthRoute(
  pathname: "/auth/pair" | "/auth/session" | "/auth/ws-ticket" | "/auth/logout",
  request: IncomingMessage,
  response: ServerResponse,
  options: AuthHttpOptions,
  rateLimiter: SlidingWindowRateLimiter,
): Promise<void> {
  const mode = resolveCookieMode(request, options.publicUrls?.() ?? [], options.clientPort());

  if (pathname === "/auth/session") {
    if (request.method !== "GET") {
      sendMethodNotAllowed(response, "GET");
      return;
    }
    const secret = readCookie(request.headers.cookie, mode.name);
    const principal = secret === undefined ? null : options.admission.admitDeviceSecret(secret);
    if (principal === null) {
      sendJson(response, 200, { authenticated: false });
      return;
    }
    sendJson(response, 200, {
      authenticated: true,
      deviceId: principal.id,
      serverId: options.serverId,
    });
    return;
  }

  if (request.method !== "POST") {
    sendMethodNotAllowed(response, "POST");
    return;
  }

  if (pathname === "/auth/pair") {
    // Reject cross-origin and non-JSON probes before charging the rate limiter, so a hostile
    // webpage on another origin cannot exhaust a shared loopback/tunnel pairing window.
    if (request.headers.origin !== undefined && !isAllowedOrigin(request, mode)) {
      sendJson(response, 403, { error: "forbidden_origin" });
      return;
    }
    if (!isJsonContentType(request.headers["content-type"])) {
      sendJson(response, 415, { error: "unsupported_media_type" });
      return;
    }
    const key = request.socket.remoteAddress ?? "unknown";
    const limit = rateLimiter.check(key);
    if (!limit.allowed) {
      sendJson(
        response,
        429,
        { error: "rate_limited" },
        { "retry-after": String(limit.retryAfterSeconds) },
      );
      return;
    }
    const parsed = await readJsonBody(request, response, PairBody);
    if (parsed === null) return;
    if (!options.pairingCodes.consume(parsed.code)) {
      sendJson(response, 401, { error: "invalid_pairing_code" });
      return;
    }
    const deviceName = parsed.deviceName ?? defaultDeviceName(request.headers["user-agent"]);
    const { device, secret } = options.devices.create(deviceName, OWNER_SCOPES);
    sendJson(
      response,
      200,
      { deviceId: device.id, serverId: options.serverId },
      { "set-cookie": formatSetCookie(mode, secret) },
    );
    return;
  }

  if (!isAllowedOrigin(request, mode)) {
    sendJson(response, 403, { error: "forbidden_origin" });
    return;
  }

  if (pathname === "/auth/ws-ticket") {
    if (!isJsonContentType(request.headers["content-type"])) {
      sendJson(response, 415, { error: "unsupported_media_type" });
      return;
    }
    const secret = readCookie(request.headers.cookie, mode.name);
    const principal = secret === undefined ? null : options.admission.admitDeviceSecret(secret);
    if (principal === null) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    const parsed = await readJsonBody(request, response, WsTicketBody);
    if (parsed === null) return;
    const target: WsTicketTarget =
      parsed.target === "rpc" ? "rpc" : `terminal:${parsed.terminalId}`;
    const { ticket, expiresAt } = options.tickets.mint(principal.id, target);
    sendJson(response, 200, { ticket, expiresAt });
    return;
  }

  // POST /auth/logout
  const secret = readCookie(request.headers.cookie, mode.name);
  const principal = secret === undefined ? null : options.admission.admitDeviceSecret(secret);
  if (principal === null) {
    sendJson(response, 401, { error: "unauthorized" });
    return;
  }
  options.admission.revokePrincipal(principal.id);
  response.writeHead(204, {
    "cache-control": "no-store",
    "set-cookie": formatClearCookie(mode),
  });
  response.end();
}

/**
 * Raw origin-form pathname without `new URL(...)`: `llhttp` accepts targets like `//:` that make
 * WHATWG `URL` throw synchronously inside the HTTP request listener.
 */
function requestPathname(target: string | undefined): string | undefined {
  if (target === undefined || !target.startsWith("/")) return undefined;
  const query = target.indexOf("?");
  return query === -1 ? target : target.slice(0, query);
}

/**
 * Mode depends solely on the published HTTPS origins and `Host`: `X-Forwarded-*` headers are never
 * trusted, so a loopback or LAN peer cannot spoof HTTPS mode or cross-mode cookies. Normalizes the
 * default HTTPS port (`:443`) and IPv6 host formatting via `URL`.
 */
function resolveCookieMode(
  request: IncomingMessage,
  publicUrls: readonly URL[],
  clientPort: number | undefined,
): CookieMode {
  const normalizedHttpsHost = normalizeHost(request.headers.host, "https");
  if (normalizedHttpsHost !== undefined) {
    for (const url of publicUrls) {
      if (url.host.toLowerCase() === normalizedHttpsHost) {
        return {
          kind: "public-https",
          // A browser shares one cookie jar per host across ports, so two HTTPS deployments on
          // non-default ports would overwrite each other's `__Host-corral_session`. The port in
          // the name keeps those sessions apart.
          name: httpsCookieName(url),
          secure: true,
          origin: url.origin,
        };
      }
    }
  }
  return {
    kind: "http",
    name: `corral_session_${clientPort ?? 0}`,
    secure: false,
  };
}

function httpsCookieName(url: URL): string {
  // `URL.port` is empty for the scheme's default (443), so `https://host` and `https://host:443`
  // keep the shared name while a non-default port gets its own.
  return url.port === "" ? "__Host-corral_session" : `__Host-corral_session_${url.port}`;
}

function normalizeHost(host: string | undefined, scheme: "http" | "https"): string | undefined {
  if (host === undefined || host.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`${scheme}://${host}`);
  } catch {
    return undefined;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return undefined;
  }
  return parsed.host.toLowerCase();
}

function isAllowedOrigin(request: IncomingMessage, mode: CookieMode): boolean {
  const rawOrigin = request.headers.origin;
  if (rawOrigin === undefined) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (parsedOrigin.origin === "null") return false;
  if (mode.kind === "public-https") {
    return parsedOrigin.origin.toLowerCase() === mode.origin.toLowerCase();
  }
  const normalizedHttpHost = normalizeHost(request.headers.host, "http");
  if (normalizedHttpHost === undefined) return false;
  return parsedOrigin.origin.toLowerCase() === `http://${normalizedHttpHost}`;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || header.length === 0) return undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) !== name) continue;
    const value = trimmed.slice(eq + 1);
    if (value.length > 0) return value;
  }
  return undefined;
}

function formatSetCookie(mode: CookieMode, secret: string): string {
  const secure = mode.secure ? "; Secure" : "";
  return `${mode.name}=${secret}; HttpOnly${secure}; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
}

function formatClearCookie(mode: CookieMode): string {
  const secure = mode.secure ? "; Secure" : "";
  return `${mode.name}=; HttpOnly${secure}; SameSite=Lax; Path=/; Max-Age=0`;
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (contentType === undefined) return false;
  return contentType.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function readJsonBody<T extends z.ZodType>(
  request: IncomingMessage,
  response: ServerResponse,
  schema: T,
): Promise<z.infer<T> | null> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      sendJson(response, 413, { error: "payload_too_large" }, { connection: "close" });
      return null;
    }
    chunks.push(buf);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    sendJson(response, 400, { error: "invalid_json" });
    return null;
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    sendJson(response, 400, { error: "invalid_body" });
    return null;
  }
  return result.data;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  response.end(payload);
}

function sendMethodNotAllowed(response: ServerResponse, allow: string): void {
  response.writeHead(405, {
    allow,
    "cache-control": "no-store",
  });
  response.end();
}

function defaultDeviceName(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  let os = "";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "macOS";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/CriOS|Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  const combined = [os, browser].filter((part) => part.length > 0).join(" ");
  return (combined.length > 0 ? combined : "Browser").slice(0, 64);
}

class SlidingWindowRateLimiter {
  readonly #attempts = new Map<string, number[]>();
  readonly #maxAttempts: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(options: PairRateLimitOptions, now: () => number) {
    this.#maxAttempts = options.maxAttempts;
    this.#windowMs = options.windowMs;
    this.#now = now;
  }

  check(key: string): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    this.#prune(cutoff);
    const recent = (this.#attempts.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
    // Re-insert on touch so map iteration order stays oldest-first for bounded eviction.
    this.#attempts.delete(key);
    if (recent.length >= this.#maxAttempts) {
      this.#setBounded(key, recent);
      const retryAfterMs = Math.max(1000, recent[0]! + this.#windowMs - now);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
    }
    recent.push(now);
    this.#setBounded(key, recent);
    return { allowed: true };
  }

  #setBounded(key: string, timestamps: number[]): void {
    while (this.#attempts.size >= MAX_RATE_LIMIT_KEYS) {
      const oldest = this.#attempts.keys().next().value;
      if (oldest === undefined) break;
      this.#attempts.delete(oldest);
    }
    this.#attempts.set(key, timestamps);
  }

  #prune(cutoff: number): void {
    for (const [key, timestamps] of this.#attempts) {
      const latest = timestamps.at(-1);
      if (latest === undefined || latest <= cutoff) this.#attempts.delete(key);
    }
  }
}

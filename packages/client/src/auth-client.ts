import type { ServerTarget } from "@corral/protocol/server-target";

export interface TicketServerTarget {
  readonly url: string;
  readonly auth: {
    readonly kind: "ticket";
    readonly httpOrigin: string;
    readonly fetch?: typeof fetch | undefined;
  };
}

export type ClientServerTarget = ServerTarget | TicketServerTarget;

export function isTicketServerTarget(server: ClientServerTarget): server is TicketServerTarget {
  return "auth" in server && server.auth.kind === "ticket";
}

export class PairingRequiredError extends Error {
  readonly code = "pairing_required" as const;

  constructor(message = "pairing required") {
    super(message);
    this.name = "PairingRequiredError";
  }
}

export interface PairingErrorDetails {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number | undefined;
  readonly message?: string | undefined;
}

export class PairingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(details: PairingErrorDetails) {
    super(details.message ?? `pairing failed (${details.code}, HTTP ${details.status})`);
    this.name = "PairingError";
    this.status = details.status;
    this.code = details.code;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

export type AuthSessionResult =
  | { readonly authenticated: true; readonly deviceId: string; readonly serverId: string }
  | { readonly authenticated: false };

export interface RedeemPairingCodeInput {
  readonly code: string;
  readonly deviceName?: string | undefined;
}

export interface RedeemPairingCodeResult {
  readonly deviceId: string;
  readonly serverId: string;
}

export type WsTicketTargetInput =
  | { readonly target: "rpc" }
  | { readonly target: "terminal"; readonly terminalId: string };

export interface WsTicketResult {
  readonly ticket: string;
  readonly expiresAt: number;
}

export async function checkAuthSession(
  origin: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<AuthSessionResult> {
  const response = await fetchImpl(new URL("/auth/session", origin).toString(), {
    method: "GET",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new Error(`failed to check auth session (HTTP ${response.status})`);
  }
  const body = await readJsonObject(response);
  if (
    body !== null &&
    body["authenticated"] === true &&
    typeof body["deviceId"] === "string" &&
    typeof body["serverId"] === "string"
  ) {
    return {
      authenticated: true,
      deviceId: body["deviceId"],
      serverId: body["serverId"],
    };
  }
  return { authenticated: false };
}

export async function redeemPairingCode(
  origin: string,
  input: RedeemPairingCodeInput,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RedeemPairingCodeResult> {
  const deviceName = input.deviceName?.trim();
  const response = await fetchImpl(new URL("/auth/pair", origin).toString(), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      deviceName === undefined || deviceName === ""
        ? { code: input.code }
        : { code: input.code, deviceName },
    ),
  });
  if (!response.ok) {
    const code = await readErrorCode(response, "pairing_failed");
    const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
    throw new PairingError({
      status: response.status,
      code,
      retryAfterSeconds,
    });
  }
  const body = await readJsonObject(response);
  if (
    body === null ||
    typeof body["deviceId"] !== "string" ||
    typeof body["serverId"] !== "string"
  ) {
    throw new Error("invalid pairing response");
  }
  return {
    deviceId: body["deviceId"],
    serverId: body["serverId"],
  };
}

export async function requestWsTicket(
  origin: string,
  target: WsTicketTargetInput,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WsTicketResult> {
  const response = await fetchImpl(new URL("/auth/ws-ticket", origin).toString(), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(target),
  });
  if (response.status === 401) {
    throw new PairingRequiredError();
  }
  if (!response.ok) {
    throw new Error(`failed to mint WebSocket ticket (HTTP ${response.status})`);
  }
  const body = await readJsonObject(response);
  if (
    body === null ||
    typeof body["ticket"] !== "string" ||
    typeof body["expiresAt"] !== "number"
  ) {
    throw new Error("invalid WebSocket ticket response");
  }
  return {
    ticket: body["ticket"],
    expiresAt: body["expiresAt"],
  };
}

export async function logoutPairedDevice(
  origin: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  const response = await fetchImpl(new URL("/auth/logout", origin).toString(), {
    method: "POST",
    credentials: "same-origin",
  });
  if (response.status === 401) {
    throw new PairingRequiredError();
  }
  if (!response.ok) {
    throw new Error(`failed to log out paired device (HTTP ${response.status})`);
  }
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const value: unknown = await response.json();
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

async function readErrorCode(response: Response, fallback: string): Promise<string> {
  try {
    const body = await readJsonObject(response);
    return body !== null && typeof body["error"] === "string" && body["error"].length > 0
      ? body["error"]
      : fallback;
  } catch {
    return fallback;
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  const parsed = Number.parseInt(header, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

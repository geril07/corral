import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { startServer } from "../../../apps/server/src/transport/server.ts";
import {
  checkAuthSession,
  logoutPairedDevice,
  PairingError,
  PairingRequiredError,
  redeemPairingCode,
  requestWsTicket,
} from "./auth-client.ts";
import { createCorralClient } from "./corral-client.ts";
import { eventually, sh } from "../test/server-fixture.ts";
import { TestTerminal } from "../test/test-terminal.ts";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(JSON.stringify(body), {
    ...init,
    status: init.status ?? 200,
    headers,
  });
}

test("checkAuthSession returns authenticated and unauthenticated results", async () => {
  const authedFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ authenticated: true, deviceId: "dev-1", serverId: "srv-1" }),
  );
  await expect(checkAuthSession("http://127.0.0.1:4100", authedFetch)).resolves.toEqual({
    authenticated: true,
    deviceId: "dev-1",
    serverId: "srv-1",
  });
  expect(authedFetch).toHaveBeenCalledWith("http://127.0.0.1:4100/auth/session", {
    method: "GET",
    credentials: "same-origin",
  });

  const unauthedFetch = vi.fn<typeof fetch>(async () => jsonResponse({ authenticated: false }));
  await expect(checkAuthSession("http://127.0.0.1:4100", unauthedFetch)).resolves.toEqual({
    authenticated: false,
  });
});

test("redeemPairingCode sends a trimmed device name only when one is given", async () => {
  const bodies: unknown[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    const body = init?.body;
    bodies.push(JSON.parse(typeof body === "string" ? body : "{}"));
    return jsonResponse({ deviceId: "dev-1", serverId: "srv-1" });
  });

  await redeemPairingCode(
    "http://127.0.0.1:4100",
    { code: "CODE", deviceName: "  Phone  " },
    fetchImpl,
  );
  await redeemPairingCode("http://127.0.0.1:4100", { code: "CODE", deviceName: "   " }, fetchImpl);
  await redeemPairingCode("http://127.0.0.1:4100", { code: "CODE" }, fetchImpl);

  expect(bodies).toEqual([
    { code: "CODE", deviceName: "Phone" },
    { code: "CODE" },
    { code: "CODE" },
  ]);
});

test("redeemPairingCode surfaces structured PairingError for 401, 429, and 403", async () => {
  const invalidFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ error: "invalid_pairing_code" }, { status: 401 }),
  );
  await expect(
    redeemPairingCode("http://127.0.0.1:4100", { code: "BAD" }, invalidFetch),
  ).rejects.toMatchObject({
    name: "PairingError",
    status: 401,
    code: "invalid_pairing_code",
  });

  const rateLimitedFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "42" } }),
  );
  let caught: unknown;
  try {
    await redeemPairingCode("http://127.0.0.1:4100", { code: "BAD" }, rateLimitedFetch);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PairingError);
  expect(caught).toMatchObject({
    status: 429,
    code: "rate_limited",
    retryAfterSeconds: 42,
  });

  const forbiddenFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ error: "forbidden_origin" }, { status: 403 }),
  );
  await expect(
    redeemPairingCode("http://127.0.0.1:4100", { code: "BAD" }, forbiddenFetch),
  ).rejects.toMatchObject({
    status: 403,
    code: "forbidden_origin",
  });
});

test("requestWsTicket throws PairingRequiredError on 401 and returns ticket on 200", async () => {
  const unauthedFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ error: "unauthorized" }, { status: 401 }),
  );
  await expect(
    requestWsTicket("http://127.0.0.1:4100", { target: "rpc" }, unauthedFetch),
  ).rejects.toBeInstanceOf(PairingRequiredError);

  const okFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ ticket: "tk-123", expiresAt: 9_999 }),
  );
  await expect(
    requestWsTicket("http://127.0.0.1:4100", { target: "terminal", terminalId: "t-1" }, okFetch),
  ).resolves.toEqual({ ticket: "tk-123", expiresAt: 9_999 });
});

test("logoutPairedDevice succeeds on 204 and throws PairingRequiredError on 401", async () => {
  const okFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  await expect(logoutPairedDevice("http://127.0.0.1:4100", okFetch)).resolves.toBeUndefined();

  const unauthedFetch = vi.fn<typeof fetch>(async () =>
    jsonResponse({ error: "unauthorized" }, { status: 401 }),
  );
  await expect(logoutPairedDevice("http://127.0.0.1:4100", unauthedFetch)).rejects.toBeInstanceOf(
    PairingRequiredError,
  );
});

/** Minimal cookie-jar + Origin wrapper around Node's global fetch for integration testing. */
function createCookieFetch(origin: string): typeof fetch {
  let cookieHeader: string | undefined;
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    if (cookieHeader !== undefined) headers.set("cookie", cookieHeader);
    const response = await globalThis.fetch(input, { ...init, headers });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie !== null) {
      const pair = setCookie.split(";")[0]?.trim();
      cookieHeader = pair && !pair.endsWith("=") ? pair : undefined;
    }
    return response;
  };
}

test("createCorralClient in ticket mode pairs, runs RPC + terminal stream, and transitions to pairing-required on revoke", async () => {
  const scratchDir = await realpath(await mkdtemp(join(tmpdir(), "corral-ticket-client-")));
  vi.stubEnv("CORRAL_CONFIG_DIR", join(scratchDir, "config"));
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: join(scratchDir, "data"),
  });
  const ownerClient = createCorralClient({
    server: { url: server.url, accessToken: server.accessToken },
    backoff: { initialMs: 10, maxMs: 50 },
  });
  let ticketClient: ReturnType<typeof createCorralClient> | undefined;
  try {
    await eventually(() =>
      expect(ownerClient.connection.state.getSnapshot().status).toBe("connected"),
    );

    const httpOrigin = server.url.replace(/^ws:/, "http:");
    const cookieFetch = createCookieFetch(httpOrigin);

    expect(await checkAuthSession(httpOrigin, cookieFetch)).toEqual({ authenticated: false });

    const { code } = await ownerClient.connection.api.devices.createPairingCode();
    const paired = await redeemPairingCode(
      httpOrigin,
      { code, deviceName: "Test Phone" },
      cookieFetch,
    );
    expect(paired.deviceId).toBeTruthy();

    expect(await checkAuthSession(httpOrigin, cookieFetch)).toEqual({
      authenticated: true,
      deviceId: paired.deviceId,
      serverId: paired.serverId,
    });

    ticketClient = createCorralClient({
      server: {
        url: server.url,
        auth: { kind: "ticket", httpOrigin, fetch: cookieFetch },
      },
      backoff: { initialMs: 10, maxMs: 50 },
    });

    await eventually(() =>
      expect(ticketClient?.connection.state.getSnapshot().status).toBe("connected"),
    );

    const info = await ticketClient.connection.api.server.info();
    expect(info.protocolVersion).toBeGreaterThan(0);

    const created = await ticketClient.connection.api.terminals.create({
      ...sh("echo ticket-ok; read x"),
      cwd: scratchDir,
      size: { cols: 80, rows: 24 },
    });
    const terminal = new TestTerminal();
    const stream = ticketClient.attach(created.id, terminal);
    await eventually(() => expect(terminal.screen).toContain("ticket-ok"));

    // Revoking the paired device closes both RPC and terminal sockets with 4002 "revoked".
    await ownerClient.connection.api.devices.revoke({ id: paired.deviceId });
    await eventually(() =>
      expect(ticketClient?.connection.state.getSnapshot().status).toBe("pairing-required"),
    );
    await eventually(() => expect(stream.state.getSnapshot().status).toBe("pairing-required"));

    stream.close();
  } finally {
    ticketClient?.close();
    ownerClient.close();
    await server.close();
    vi.unstubAllEnvs();
    await rm(scratchDir, { recursive: true, force: true });
  }
});

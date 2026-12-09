import {
  ACCESS_TOKEN_REFUSED_CLOSE_CODE,
  protocolUrl,
  TICKET_SUBPROTOCOL,
  ticketProtocols,
  WS_CLOSE_REASON_REVOKED,
  WS_CLOSE_REASON_TICKET_INVALID,
} from "@corral/protocol/handshake";
import { RPC_PATH } from "@corral/protocol/rpc";
import { terminalStreamPath } from "@corral/protocol/terminal-stream";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { WebSocket as NodeWebSocket } from "ws";
import { sh } from "../../test/programs.ts";
import { connectRpc, type RpcClient } from "../../test/rpc-client.ts";
import { startServer, type RunningServer } from "./server.ts";
import type { createRpcRouter } from "./rpc-router.ts";

interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  json<T = unknown>(): T;
}

function sendHttp(
  serverUrl: string,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpResponse> {
  const url = new URL(path, serverUrl.replace(/^ws:/, "http:"));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T = unknown>() => JSON.parse(body) as T,
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function httpOriginOf(serverUrl: string): string {
  return new URL(serverUrl.replace(/^ws:/, "http:")).origin;
}

function portOf(serverUrl: string): string {
  return new URL(serverUrl.replace(/^ws:/, "http:")).port;
}

function cookiePairFrom(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(raw).toBeDefined();
  return raw!.split(";")[0]!;
}

async function connectRpcWithTicket(serverUrl: string, ticket: string): Promise<RpcClient> {
  const websocket = new WebSocket(protocolUrl(serverUrl, RPC_PATH), ticketProtocols(ticket));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    websocket.addEventListener(
      "close",
      (event) => resolve({ code: event.code, reason: event.reason }),
      { once: true },
    );
  });
  await new Promise<void>((resolve, reject) => {
    websocket.addEventListener("open", () => resolve(), { once: true });
    websocket.addEventListener(
      "error",
      () => reject(new Error("ticket rpc socket failed to open")),
      {
        once: true,
      },
    );
  });
  const link = new RPCLink({ websocket });
  return {
    api: createORPCClient<RouterClient<ReturnType<typeof createRpcRouter>>>(link),
    closed,
    close: () => websocket.close(),
  };
}

function openTicketSocket(
  serverUrl: string,
  path: string,
  ticket: string,
): Promise<{
  ws: NodeWebSocket;
  closed: Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new NodeWebSocket(protocolUrl(serverUrl, path), ticketProtocols(ticket));
    const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
      ws.once("close", (code, reason) => resolveClose({ code, reason: reason.toString("utf8") }));
    });
    ws.once("open", () => resolve({ ws, closed }));
    ws.once("error", reject);
  });
}

function expectUpgradeRejected(serverUrl: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new NodeWebSocket(protocolUrl(serverUrl, path));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("expected upgrade rejection"));
    });
    ws.once("error", () => {
      // `ws` emits error after `unexpected-response` if not handled; ignore.
    });
  });
}

describe("remote auth HTTP routes and ticket WebSockets", () => {
  const servers: RunningServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function spawnServer(options: Partial<Parameters<typeof startServer>[0]> = {}) {
    const running = await startServer({ host: "127.0.0.1", port: 0, ...options });
    servers.push(running);
    return running;
  }

  test("full pairing flow sets port-scoped HTTP cookie and authenticates /auth/session", async () => {
    const server = await spawnServer();
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();
      const pairRes = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: {
          "content-type": "application/json",
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
        },
        body: JSON.stringify({ code }),
      });

      expect(pairRes.status).toBe(200);
      expect(pairRes.headers["cache-control"]).toBe("no-store");
      const setCookie = String(pairRes.headers["set-cookie"]);
      expect(setCookie).toContain(`corral_session_${portOf(server.url)}=`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Path=/");
      expect(setCookie).toContain("Max-Age=31536000");
      expect(setCookie).not.toContain("Secure");

      const pairBody = pairRes.json<{ deviceId: string; serverId: string }>();
      expect(pairBody.deviceId).toMatch(/^dev_/);

      const sessionRes = await sendHttp(server.url, "GET", "/auth/session", {
        headers: { cookie: cookiePairFrom(pairRes.headers["set-cookie"]) },
      });
      expect(sessionRes.status).toBe(200);
      expect(sessionRes.headers["cache-control"]).toBe("no-store");
      expect(sessionRes.json()).toEqual({
        authenticated: true,
        deviceId: pairBody.deviceId,
        serverId: pairBody.serverId,
      });

      const unauthRes = await sendHttp(server.url, "GET", "/auth/session");
      expect(unauthRes.status).toBe(200);
      expect(unauthRes.json()).toEqual({ authenticated: false });

      const { devices: listed } = await desktop.api.devices.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.name).toBe("iPhone Safari");
    } finally {
      desktop.close();
    }
  });

  test("publicUrl mode sets __Host-corral_session Secure cookie when Host matches", async () => {
    const server = await spawnServer({ publicUrl: "https://corral.example.test" });
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();
      const pairRes = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: {
          host: "corral.example.test",
          origin: "https://corral.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ code, deviceName: "Phone" }),
      });

      expect(pairRes.status).toBe(200);
      const setCookie = String(pairRes.headers["set-cookie"]);
      expect(setCookie).toContain("__Host-corral_session=");
      expect(setCookie).toContain("Secure");
      expect(setCookie).toContain("HttpOnly");

      const cookie = cookiePairFrom(pairRes.headers["set-cookie"]);
      const sessionRes = await sendHttp(server.url, "GET", "/auth/session", {
        headers: { host: "corral.example.test", cookie },
      });
      expect(sessionRes.json()).toMatchObject({ authenticated: true });

      // Cookie from HTTPS mode must not be accepted on direct HTTP mode.
      const crossModeRes = await sendHttp(server.url, "GET", "/auth/session", {
        headers: { cookie },
      });
      expect(crossModeRes.json()).toEqual({ authenticated: false });
    } finally {
      desktop.close();
    }
  });

  test("WS ticket lifecycle: wrong target does not burn ticket; replay fails with 4002 ticket-invalid", async () => {
    const server = await spawnServer();
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();
      const pairRes = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Laptop" }),
      });
      const cookie = cookiePairFrom(pairRes.headers["set-cookie"]);

      const ticketRes = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "rpc" }),
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = ticketRes.json<{ ticket: string; expiresAt: number }>();

      // Presenting an RPC ticket to a terminal path closes 4002 "ticket-invalid" without burning it.
      const wrongTarget = await openTicketSocket(server.url, terminalStreamPath("term-1"), ticket);
      expect(await wrongTarget.closed).toEqual({
        code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
        reason: WS_CLOSE_REASON_TICKET_INVALID,
      });

      // The same ticket still succeeds on /rpc.
      const remoteRpc = await connectRpcWithTicket(server.url, ticket);
      const info = await remoteRpc.api.server.info();
      expect(info.principal.kind).toBe("paired-device");
      remoteRpc.close();
      await remoteRpc.closed;

      // Reusing the consumed ticket closes 4002 "ticket-invalid".
      const replay = await openTicketSocket(server.url, RPC_PATH, ticket);
      expect(await replay.closed).toEqual({
        code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
        reason: WS_CLOSE_REASON_TICKET_INVALID,
      });
    } finally {
      desktop.close();
    }
  });

  test("server.info reports paired-device principal and lastUsedAt updates only on connect", async () => {
    const server = await spawnServer();
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();
      const pairRes = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Tablet" }),
      });
      const { deviceId } = pairRes.json<{ deviceId: string }>();
      const cookie = cookiePairFrom(pairRes.headers["set-cookie"]);

      expect((await desktop.api.devices.list()).devices[0]!.lastUsedAt).toBeNull();

      const ticketRes = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "rpc" }),
      });
      const { ticket } = ticketRes.json<{ ticket: string }>();
      const remote = await connectRpcWithTicket(server.url, ticket);
      try {
        const info = await remote.api.server.info();
        expect(info.principal.id).toBe(deviceId);
        expect(info.principal.kind).toBe("paired-device");

        const firstLastUsed = (await desktop.api.devices.list()).devices[0]!.lastUsedAt;
        expect(firstLastUsed).not.toBeNull();

        await new Promise((resolve) => setTimeout(resolve, 15));
        await remote.api.server.info();
        const afterSecondRpc = (await desktop.api.devices.list()).devices[0]!.lastUsedAt;
        expect(afterSecondRpc).toBe(firstLastUsed);
      } finally {
        remote.close();
      }
    } finally {
      desktop.close();
    }
  });

  test("paired-device cookie survives server restart on the same dataDir", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "corral-remote-auth-"));
    tempDirs.push(dataDir);

    const server1 = await spawnServer({ dataDir });
    const port1 = Number(portOf(server1.url));
    const desktop1 = await connectRpc(server1.url, server1.accessToken);
    const { code } = await desktop1.api.devices.createPairingCode();
    const pairRes = await sendHttp(server1.url, "POST", "/auth/pair", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Persistent" }),
    });
    const { deviceId } = pairRes.json<{ deviceId: string }>();
    const cookie = cookiePairFrom(pairRes.headers["set-cookie"]);
    desktop1.close();
    await server1.close();
    servers.pop();

    // Rebind the same port so the port-scoped HTTP cookie name matches.
    const server2 = await spawnServer({ dataDir, port: port1 });
    const sessionRes = await sendHttp(server2.url, "GET", "/auth/session", {
      headers: { cookie },
    });
    expect(sessionRes.json()).toMatchObject({ authenticated: true, deviceId });

    const ticketRes = await sendHttp(server2.url, "POST", "/auth/ws-ticket", {
      headers: {
        origin: httpOriginOf(server2.url),
        cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ target: "rpc" }),
    });
    expect(ticketRes.status).toBe(200);
    const remote = await connectRpcWithTicket(
      server2.url,
      ticketRes.json<{ ticket: string }>().ticket,
    );
    try {
      expect((await remote.api.server.info()).principal.id).toBe(deviceId);
    } finally {
      remote.close();
    }
  });

  test("live revocation closes remote RPC and terminal sockets with 4002 revoked and keeps desktop connected", async () => {
    const server = await spawnServer();
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();
      const pairRes = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "RevokeMe" }),
      });
      const { deviceId } = pairRes.json<{ deviceId: string }>();
      const cookie = cookiePairFrom(pairRes.headers["set-cookie"]);

      const terminal = await desktop.api.terminals.create({
        ...sh("read x"),
        size: { cols: 80, rows: 24 },
      });

      const rpcTicketRes = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "rpc" }),
      });
      const termTicketRes = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "terminal", terminalId: terminal.id }),
      });

      const remoteRpc = await connectRpcWithTicket(
        server.url,
        rpcTicketRes.json<{ ticket: string }>().ticket,
      );
      const remoteTerm = await openTicketSocket(
        server.url,
        terminalStreamPath(terminal.id),
        termTicketRes.json<{ ticket: string }>().ticket,
      );

      await desktop.api.devices.revoke({ id: deviceId });

      expect(await remoteRpc.closed).toEqual({
        code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
        reason: WS_CLOSE_REASON_REVOKED,
      });
      expect(await remoteTerm.closed).toEqual({
        code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
        reason: WS_CLOSE_REASON_REVOKED,
      });

      // Local desktop remains connected and functional.
      expect((await desktop.api.server.info()).principal.kind).toBe("local-bootstrap");

      // Subsequent auth calls fail.
      const ticketAfter = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "rpc" }),
      });
      expect(ticketAfter.status).toBe(401);

      const sessionAfter = await sendHttp(server.url, "GET", "/auth/session", {
        headers: { cookie },
      });
      expect(sessionAfter.json()).toEqual({ authenticated: false });
    } finally {
      desktop.close();
    }
  });

  test("POST /auth/logout revokes device, closes live sockets with 4002 revoked, and clears cookie", async () => {
    const server = await spawnServer();
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();
      const pairRes = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "LogoutMe" }),
      });
      const cookie = cookiePairFrom(pairRes.headers["set-cookie"]);

      const ticketRes = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "rpc" }),
      });
      const remoteRpc = await connectRpcWithTicket(
        server.url,
        ticketRes.json<{ ticket: string }>().ticket,
      );

      const logoutRes = await sendHttp(server.url, "POST", "/auth/logout", {
        headers: {
          origin: httpOriginOf(server.url),
          cookie,
        },
      });
      expect(logoutRes.status).toBe(204);
      expect(logoutRes.headers["cache-control"]).toBe("no-store");
      expect(String(logoutRes.headers["set-cookie"])).toContain("Max-Age=0");

      expect(await remoteRpc.closed).toEqual({
        code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
        reason: WS_CLOSE_REASON_REVOKED,
      });
      expect((await desktop.api.devices.list()).devices).toEqual([]);
    } finally {
      desktop.close();
    }
  });

  test("security & CSRF invariants: Origin checks, spoofed forwarded headers, rate limit, and missing WS marker", async () => {
    const server = await spawnServer({
      publicUrl: "https://corral.example.test",
      pairRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    });
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      const { code } = await desktop.api.devices.createPairingCode();

      // Cross-origin 403 and non-JSON 415 on /auth/pair must NOT consume pairing rate-limit slots.
      for (let i = 0; i < 3; i++) {
        const badOriginPair = await sendHttp(server.url, "POST", "/auth/pair", {
          headers: {
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({ code }),
        });
        expect(badOriginPair.status).toBe(403);
      }
      const wrongContentType = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ code }),
      });
      expect(wrongContentType.status).toBe(415);

      // Spoofed X-Forwarded-Host / X-Forwarded-Proto do not switch cookie mode or bypass Origin.
      // (Attempt #1 of 2)
      const spoofedPair = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: {
          "x-forwarded-host": "corral.example.test",
          "x-forwarded-proto": "https",
          "content-type": "application/json",
        },
        body: JSON.stringify({ code, deviceName: "Local" }),
      });
      expect(spoofedPair.status).toBe(200);
      expect(String(spoofedPair.headers["set-cookie"])).toContain(
        `corral_session_${portOf(server.url)}=`,
      );
      expect(String(spoofedPair.headers["set-cookie"])).not.toContain("__Host-");
      const cookie = cookiePairFrom(spoofedPair.headers["set-cookie"]);

      // Attempt #2 (reused/invalid code -> 401) fills the 2-attempt window.
      const secondAttempt = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(secondAttempt.status).toBe(401);

      // Attempt #3 hits rate limit -> 429 with Retry-After.
      const rateLimited = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "0000-0000-0000" }),
      });
      expect(rateLimited.status).toBe(429);
      expect(rateLimited.headers["cache-control"]).toBe("no-store");
      expect(Number(rateLimited.headers["retry-after"])).toBeGreaterThanOrEqual(1);

      // Missing or mismatched Origin on /auth/ws-ticket and /auth/logout -> 403.
      expect(
        (
          await sendHttp(server.url, "POST", "/auth/ws-ticket", {
            headers: { cookie, "content-type": "application/json" },
            body: JSON.stringify({ target: "rpc" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await sendHttp(server.url, "POST", "/auth/ws-ticket", {
            headers: {
              origin: "https://evil.example",
              "x-forwarded-host": "corral.example.test",
              "x-forwarded-proto": "https",
              cookie,
              "content-type": "application/json",
            },
            body: JSON.stringify({ target: "rpc" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await sendHttp(server.url, "POST", "/auth/logout", {
            headers: { cookie },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await sendHttp(server.url, "POST", "/auth/logout", {
            headers: { origin: "https://evil.example", cookie },
          })
        ).status,
      ).toBe(403);

      // Missing Sec-WebSocket-Protocol marker gets HTTP 401.
      expect(await expectUpgradeRejected(server.url, RPC_PATH)).toBe(401);
    } finally {
      desktop.close();
    }
  });

  test("hardening: malformed URLs never crash, Host:443 normalizes, unknown ticket path hides route shape, and HTTP status codes hold", async () => {
    const server = await spawnServer({ publicUrl: "https://corral.example.test" });
    const desktop = await connectRpc(server.url, server.accessToken);
    try {
      // 1. Malformed origin-form targets (`//:`) must not crash the HTTP or WS upgrade listener.
      const rawHttpHead = await sendRawTcp(
        server.url,
        "GET //: HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      expect(rawHttpHead).toMatch(/^HTTP\/1\.1 404 /);

      const rawWsHead = await sendRawTcp(
        server.url,
        [
          "GET //: HTTP/1.1",
          "Host: 127.0.0.1",
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          `Sec-WebSocket-Protocol: ${TICKET_SUBPROTOCOL}, bogus`,
          "",
          "",
        ].join("\r\n"),
      );
      expect(rawWsHead).toMatch(/^HTTP\/1\.1 400 /);

      // 2. Host with explicit default HTTPS port (:443) still selects public-https mode.
      const { code } = await desktop.api.devices.createPairingCode();
      const pair443 = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: {
          host: "corral.example.test:443",
          origin: "https://corral.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ code, deviceName: "Proxy443" }),
      });
      expect(pair443.status).toBe(200);
      expect(String(pair443.headers["set-cookie"])).toContain("__Host-corral_session=");
      expect(String(pair443.headers["set-cookie"])).toContain("Secure");
      const hostCookie = cookiePairFrom(pair443.headers["set-cookie"]);

      // Duplicate empty cookie before valid cookie still authenticates.
      const sessionDup = await sendHttp(server.url, "GET", "/auth/session", {
        headers: {
          host: "corral.example.test:443",
          cookie: `__Host-corral_session=; ${hostCookie}`,
        },
      });
      expect(sessionDup.json()).toMatchObject({ authenticated: true });

      // 3. Method / media-type / body-size / JSON validation responses.
      const methodNotAllowed = await sendHttp(server.url, "POST", "/auth/session");
      expect(methodNotAllowed.status).toBe(405);
      expect(methodNotAllowed.headers["allow"]).toBe("GET");

      const malformedJson = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: "{not-json",
      });
      expect(malformedJson.status).toBe(400);

      const oversized = await sendHttp(server.url, "POST", "/auth/pair", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "A".repeat(9_000) }),
      });
      expect(oversized.status).toBe(413);
      expect(oversized.headers["connection"]).toBe("close");

      // 4. Unknown WS path with corral.ticket closes 4002 (no 404 route-shape oracle) and never
      // burns a valid ticket; valid upgrade negotiates only `corral.ticket` (never echoes secret).
      const ticketRes = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
        headers: {
          host: "corral.example.test:443",
          origin: "https://corral.example.test",
          cookie: hostCookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "rpc" }),
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = ticketRes.json<{ ticket: string }>();

      const unknownPathSocket = await openTicketSocket(server.url, "/not-a-ws-route", ticket);
      expect(await unknownPathSocket.closed).toEqual({
        code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
        reason: WS_CLOSE_REASON_TICKET_INVALID,
      });

      const negotiatedProtocol = await new Promise<string | undefined>((resolve, reject) => {
        const ws = new NodeWebSocket(protocolUrl(server.url, RPC_PATH), ticketProtocols(ticket));
        ws.once("upgrade", (res) => {
          const proto = res.headers["sec-websocket-protocol"];
          ws.close();
          resolve(Array.isArray(proto) ? proto.join(",") : proto);
        });
        ws.once("error", reject);
      });
      expect(negotiatedProtocol).toBe(TICKET_SUBPROTOCOL);
      expect(negotiatedProtocol).not.toContain(ticket);
    } finally {
      desktop.close();
    }
  });
});

function sendRawTcp(serverUrl: string, payload: string): Promise<string> {
  const parsed = new URL(serverUrl);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: parsed.hostname, port: Number(parsed.port) }, () => {
      socket.write(payload);
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
    });
    socket.once("end", () => resolve(data));
    socket.once("error", reject);
  });
}

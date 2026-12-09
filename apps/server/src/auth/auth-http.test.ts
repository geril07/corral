import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { connectRpc, type RpcClient } from "../../test/rpc-client.ts";
import { startServer, type RunningServer } from "../transport/server.ts";

interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  json(): unknown;
}

function sendHttp(
  serverUrl: string,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: string } = {},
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
            json: () => JSON.parse(body) as unknown,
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

function pairRequest(
  serverUrl: string,
  code: string,
  headers: Record<string, string>,
): Promise<HttpResponse> {
  return sendHttp(serverUrl, "POST", "/auth/pair", {
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ code }),
  });
}

const servers: RunningServer[] = [];
const tempDirs: string[] = [];
const clients: RpcClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function spawnServer(): Promise<RunningServer> {
  const dir = mkdtempSync(join(tmpdir(), "corral-auth-http-"));
  tempDirs.push(dir);
  vi.stubEnv("CORRAL_CONFIG_DIR", join(dir, "config"));
  const server = await startServer({ host: "127.0.0.1", port: 0, dataDir: join(dir, "data") });
  servers.push(server);
  return server;
}

async function desktopClient(server: RunningServer): Promise<RpcClient> {
  const client = await connectRpc(server.url, server.accessToken);
  clients.push(client);
  return client;
}

test("a saved domain immediately switches its Host to the Secure cookie and accepts its origin", async () => {
  const server = await spawnServer();
  const desktop = await desktopClient(server);
  const domain = "live.example.test";
  const origin = `https://${domain}`;

  const before = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    {
      host: domain,
      origin,
    },
  );
  expect(before.status).toBe(403);

  await desktop.api.devices.addDomain({ domain });

  const paired = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: domain, origin },
  );
  expect(paired.status).toBe(200);
  const setCookie = String(paired.headers["set-cookie"]);
  expect(setCookie).toContain("__Host-corral_session=");
  expect(setCookie).toContain("Secure");
  const cookie = cookiePairFrom(paired.headers["set-cookie"]);

  const session = await sendHttp(server.url, "GET", "/auth/session", {
    headers: { host: domain, cookie },
  });
  expect(session.json()).toMatchObject({ authenticated: true });

  // The same secret under the HTTP listener's own Host stays an HTTP cookie: modes do not leak.
  const direct = await sendHttp(server.url, "GET", "/auth/session", { headers: { cookie } });
  expect(direct.json()).toEqual({ authenticated: false });

  const ticket = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
    headers: { host: domain, origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({ target: "rpc" }),
  });
  expect(ticket.status).toBe(200);

  const wrongOrigin = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
    headers: {
      host: domain,
      origin: "https://other.example.test",
      cookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({ target: "rpc" }),
  });
  expect(wrongOrigin.status).toBe(403);
});

test("removing a domain stops accepting its HTTPS origin at once", async () => {
  const server = await spawnServer();
  const desktop = await desktopClient(server);
  const domain = "gone.example.test";
  const origin = `https://${domain}`;
  await desktop.api.devices.addDomain({ domain });

  const paired = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: domain, origin },
  );
  expect(paired.status).toBe(200);
  const cookie = cookiePairFrom(paired.headers["set-cookie"]);

  await desktop.api.devices.removeDomain({ origin });

  const afterRemove = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: domain, origin },
  );
  expect(afterRemove.status).toBe(403);

  const session = await sendHttp(server.url, "GET", "/auth/session", {
    headers: { host: domain, cookie },
  });
  expect(session.json()).toEqual({ authenticated: false });
});

test("two saved domains accept only their own origin", async () => {
  const server = await spawnServer();
  const desktop = await desktopClient(server);
  await desktop.api.devices.addDomain({ domain: "one.example.test" });
  await desktop.api.devices.addDomain({ domain: "two.example.test" });

  const crossOne = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: "one.example.test", origin: "https://two.example.test" },
  );
  expect(crossOne.status).toBe(403);

  const crossTwo = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: "two.example.test", origin: "https://one.example.test" },
  );
  expect(crossTwo.status).toBe(403);

  const ownOne = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: "one.example.test", origin: "https://one.example.test" },
  );
  expect(ownOne.status).toBe(200);
  expect(String(ownOne.headers["set-cookie"])).toContain("__Host-corral_session=");

  const ownTwo = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: "two.example.test", origin: "https://two.example.test" },
  );
  expect(ownTwo.status).toBe(200);
  expect(String(ownTwo.headers["set-cookie"])).toContain("__Host-corral_session=");
});

test("non-default HTTPS ports get distinct __Host cookies while 443 keeps the shared name", async () => {
  const server = await spawnServer();
  const desktop = await desktopClient(server);
  await desktop.api.devices.addDomain({ domain: "port.example.test:8443" });
  await desktop.api.devices.addDomain({ domain: "port.example.test:9443" });
  await desktop.api.devices.addDomain({ domain: "default.example.test" });

  // Each pairing attempt needs its own fresh code.
  const pair8443 = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: "port.example.test:8443", origin: "https://port.example.test:8443" },
  );
  expect(pair8443.status).toBe(200);
  expect(String(pair8443.headers["set-cookie"])).toContain("__Host-corral_session_8443=");

  const pair9443 = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    { host: "port.example.test:9443", origin: "https://port.example.test:9443" },
  );
  expect(pair9443.status).toBe(200);
  expect(String(pair9443.headers["set-cookie"])).toContain("__Host-corral_session_9443=");
  expect(String(pair9443.headers["set-cookie"])).not.toContain("_8443=");

  for (const host of ["default.example.test", "default.example.test:443"]) {
    const paired = await pairRequest(
      server.url,
      (await desktop.api.devices.createPairingCode()).code,
      { host, origin: "https://default.example.test" },
    );
    expect(paired.status).toBe(200);
    expect(String(paired.headers["set-cookie"])).toContain("__Host-corral_session=");
    expect(String(paired.headers["set-cookie"])).not.toContain("__Host-corral_session_");
  }

  // The port-scoped cookie is the one the session endpoint reads back.
  const cookie = cookiePairFrom(pair8443.headers["set-cookie"]);
  const session = await sendHttp(server.url, "GET", "/auth/session", {
    headers: { host: "port.example.test:8443", cookie },
  });
  expect(session.json()).toMatchObject({ authenticated: true });
});

test("X-Forwarded-Proto and X-Forwarded-Host never choose the cookie or the allowed origin", async () => {
  const server = await spawnServer();
  const desktop = await desktopClient(server);
  await desktop.api.devices.addDomain({ domain: "live.example.test" });

  // No Origin: the pairing body is enough, and the forwarded headers must not turn it into an
  // HTTPS cookie. A proxy's headers are client-controllable on a direct connection.
  const paired = await pairRequest(
    server.url,
    (await desktop.api.devices.createPairingCode()).code,
    {
      "x-forwarded-host": "live.example.test",
      "x-forwarded-proto": "https",
    },
  );
  expect(paired.status).toBe(200);
  const setCookie = String(paired.headers["set-cookie"]);
  expect(setCookie).toContain(`corral_session_${portOf(server.url)}=`);
  expect(setCookie).not.toContain("__Host-");

  const spoofedOrigin = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
    headers: {
      origin: "https://live.example.test",
      "x-forwarded-host": "live.example.test",
      "x-forwarded-proto": "https",
      cookie: cookiePairFrom(paired.headers["set-cookie"]),
      "content-type": "application/json",
    },
    body: JSON.stringify({ target: "rpc" }),
  });
  expect(spoofedOrigin.status).toBe(403);

  // The real HTTP origin still works, forwarding headers or not.
  const realOrigin = await sendHttp(server.url, "POST", "/auth/ws-ticket", {
    headers: {
      origin: httpOriginOf(server.url),
      cookie: cookiePairFrom(paired.headers["set-cookie"]),
      "content-type": "application/json",
    },
    body: JSON.stringify({ target: "rpc" }),
  });
  expect(realOrigin.status).toBe(200);
});

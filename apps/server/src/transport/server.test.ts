import type { ConnectionState } from "@corral/client/connection-state";
import { ReconnectingSocket } from "@corral/client/reconnecting-socket";
import {
  ACCESS_TOKEN_REFUSED_CLOSE_CODE,
  ACCESS_TOKEN_SUBPROTOCOL,
  accessTokenProtocols,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  PROTOCOL_VERSION,
  ProtocolMismatchReason,
  protocolUrl,
} from "@corral/protocol/handshake";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { WebSocket as WsWebSocket } from "ws";
import { FAKE_BIN } from "../../test/fake-agents.ts";
import { sh } from "../../test/programs.ts";
import { connectRpc } from "../../test/rpc-client.ts";
import { StreamClient } from "../../test/stream-client.ts";
import { startServer, type RunningServer } from "./server.ts";

const DEADLINE_MS = 10_000;
const SENTINEL = "CORRAL_NONSECRET_SENTINEL_7f3a9c";

let server: RunningServer;
let configDir: string;
beforeEach(async () => {
  // The server reads $CORRAL_CONFIG_DIR; never the developer's own ~/.config/corral.
  configDir = await mkdtemp(join(tmpdir(), "corral-config-"));
  vi.stubEnv("CORRAL_CONFIG_DIR", configDir);
  server = await startServer({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => {
  await server.close();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

/** Opens a socket and reports whether the upgrade completed, or the handshake error. */
function handshake(
  url: string,
  protocols: string[] = [],
  origin?: string,
): Promise<{ opened: boolean; error?: string }> {
  const socket = new WsWebSocket(url, protocols, origin === undefined ? {} : { origin });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`timed out waiting for the handshake of ${url}`));
    }, DEADLINE_MS);
    socket.once("open", () => {
      clearTimeout(timer);
      socket.close();
      resolve({ opened: true });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve({ opened: false, error: error.message });
    });
  });
}

/** Opens a socket and resolves with how it ended, so a post-upgrade refusal is observable. */
function closeOf(
  url: string,
  protocols: string[],
): Promise<{ opened: boolean; code?: number; reason?: string; protocol?: string; error?: string }> {
  const socket = new WsWebSocket(url, protocols);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`timed out waiting for ${url} to close`));
    }, DEADLINE_MS);
    let opened = false;
    socket.once("open", () => {
      opened = true;
    });
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({
        opened,
        code,
        reason: reason.toString("utf8"),
        protocol: socket.protocol,
      });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve({ opened: false, error: error.message });
    });
  });
}

test("a socket without the access token is refused before any route is chosen", async () => {
  for (const path of ["/rpc", "/terminals/anything", "/not-a-route"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- paths are checked one at a time
    const missing = await handshake(`${server.url}${path}?protocol=${PROTOCOL_VERSION}`);
    expect(missing.opened).toBe(false);
    expect(missing.error).toContain("401");

    // oxlint-disable-next-line eslint/no-await-in-loop -- paths are checked one at a time
    const wrong = await closeOf(
      `${server.url}${path}?protocol=${PROTOCOL_VERSION}`,
      accessTokenProtocols("not-the-access-token"),
    );
    expect(wrong.opened).toBe(true);
    expect(wrong.code).toBe(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
    // Only the marker is echoed, never the offered token.
    expect(wrong.protocol).toBe(ACCESS_TOKEN_SUBPROTOCOL);
  }

  // With the access token, routing still distinguishes a real path from an unknown one.
  const unknown = await handshake(
    `${server.url}/not-a-route?protocol=${PROTOCOL_VERSION}`,
    accessTokenProtocols(server.accessToken),
  );
  expect(unknown.opened).toBe(false);
  expect(unknown.error).toContain("404");
});

test("a marker with a missing token upgrades only to close 4002 before any route", async () => {
  const missingToken = await closeOf(
    `${server.url}/terminals/does-not-exist?protocol=${PROTOCOL_VERSION}`,
    [ACCESS_TOKEN_SUBPROTOCOL],
  );

  expect(missingToken.opened).toBe(true);
  expect(missingToken.code).toBe(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
  expect(missingToken.protocol).toBe(ACCESS_TOKEN_SUBPROTOCOL);
});

test("a hostile page origin is not the gate: no access token is refused, an access token is accepted", async () => {
  const rpcUrl = `${server.url}/rpc?protocol=${PROTOCOL_VERSION}`;

  const without = await handshake(rpcUrl, [], "http://hostile.example");
  expect(without.opened).toBe(false);
  expect(without.error).toContain("401");

  // Origin is not proof of trust; the access token is. A holder may connect from anywhere.
  const withAccessToken = await handshake(
    rpcUrl,
    accessTokenProtocols(server.accessToken),
    "http://hostile.example",
  );
  expect(withAccessToken).toEqual({ opened: true });
});

test("a stale access token against a real server becomes access-token-refused", async () => {
  let socket: ReconnectingSocket | undefined;
  try {
    const state = await new Promise<ConnectionState>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("timed out waiting for access-token-refused"));
      }, DEADLINE_MS);
      socket = new ReconnectingSocket({
        url: protocolUrl(server.url, "/rpc"),
        protocols: accessTokenProtocols("stale-access-token"),
        backoff: { initialMs: 10, maxMs: 10 },
        onState: (next) => {
          if (next.status !== "access-token-refused") return;
          clearTimeout(timer);
          resolve(next);
        },
        onOpen: () => undefined,
        onClose: () => "retry",
      });
    });
    expect(state).toMatchObject({ status: "access-token-refused", attempt: 1 });
  } finally {
    socket?.close();
  }
});

test("a trusted client keeps command, args and env, and both channels deliver output", async () => {
  const sentinel = `${SENTINEL}_trusted`;
  const rpc = await connectRpc(server.url, server.accessToken);
  try {
    const info = await rpc.api.terminals.create({
      command: "/bin/sh",
      args: ["-c", `printf '%s\\n' "$CORRAL_NONSECRET_SENTINEL"; read x`],
      env: { CORRAL_NONSECRET_SENTINEL: sentinel },
      size: { cols: 80, rows: 24 },
    });
    expect(info.command).toBe("/bin/sh");

    const stream = await StreamClient.connect(server.url, info.id, {
      accessToken: server.accessToken,
    });
    try {
      await stream.waitForScreen(sentinel);
    } finally {
      stream.close();
    }
  } finally {
    rpc.close();
  }
});

test("a missing or wrong access token cannot attach a terminal stream either", async () => {
  const rpc = await connectRpc(server.url, server.accessToken);
  try {
    const info = await rpc.api.terminals.create({
      ...sh(`printf '${SENTINEL}\\n'; read x`),
      size: { cols: 80, rows: 24 },
    });
    const path = `/terminals/${encodeURIComponent(info.id)}?protocol=${PROTOCOL_VERSION}`;

    const missing = await handshake(`${server.url}${path}`);
    expect(missing.opened).toBe(false);
    expect(missing.error).toContain("401");

    const wrong = await closeOf(
      `${server.url}${path}`,
      accessTokenProtocols("not-the-access-token"),
    );
    expect(wrong.opened).toBe(true);
    expect(wrong.code).toBe(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
    expect(wrong.protocol).toBe(ACCESS_TOKEN_SUBPROTOCOL);
  } finally {
    rpc.close();
  }
});

test("the pre-fix attack cannot run a command or read its environment output", async () => {
  // This is the exact shape of the hostile-page attack: no access token, arbitrary command/env.
  // It must be refused before terminals.create can run anything.
  const rpc = await closeOf(
    `${server.url}/rpc?protocol=${PROTOCOL_VERSION}`,
    accessTokenProtocols("not-the-access-token"),
  );
  expect(rpc.opened).toBe(true);
  expect(rpc.code).toBe(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
});

test("a client on another protocol version is told the server's version and disconnected", async () => {
  const socket = new WsWebSocket(
    `${server.url}/rpc?protocol=${PROTOCOL_VERSION + 1}`,
    accessTokenProtocols(server.accessToken),
  );
  const closed = await new Promise<{ code: number; reason: string }>((resolve) =>
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
  );

  expect(closed.code).toBe(PROTOCOL_MISMATCH_CLOSE_CODE);
  expect(ProtocolMismatchReason.parse(JSON.parse(closed.reason))).toEqual({
    serverProtocolVersion: PROTOCOL_VERSION,
  });
});

test("a version mismatch without the access token is an upgrade rejection, not a close code", async () => {
  const socket = new WsWebSocket(`${server.url}/rpc?protocol=${PROTOCOL_VERSION + 1}`);
  const error = await new Promise<string>((resolve) =>
    socket.once("error", (event) => resolve(event.message)),
  );
  expect(error).toContain("401");
});

test.for([
  ["a running shell", "read x"],
  ["a process that ignores SIGHUP", "trap '' HUP; read x"],
])("closing the server kills the PTY of %s", async ([, script]) => {
  const dir = await mkdtemp(join(tmpdir(), "corral-close-"));
  try {
    const pidFile = join(dir, "pid");
    const rpc = await connectRpc(server.url, server.accessToken);
    const info = await rpc.api.terminals.create({
      ...sh(`echo $$ > ${pidFile}; echo started; ${script}`),
      size: { cols: 80, rows: 24 },
    });
    const client = await StreamClient.connect(server.url, info.id, {
      accessToken: server.accessToken,
    });
    await client.waitForScreen("started");
    const pid = Number(await readFile(pidFile, "utf8"));
    rpc.close();
    client.close();

    await server.close();

    expect(processExists(pid)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("prewarmModelCatalog warms enabled found agents after listen without blocking startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "corral-prewarm-"));
  const marker = join(dir, "pi-started");
  const wrapper = join(dir, "slow-pi");
  const dataDir = join(dir, "data");
  let prewarmServer: RunningServer | undefined;
  try {
    await writeFile(
      wrapper,
      `#!/bin/sh\necho "$$" > "${marker}"\nsleep 0.5\nexec "${join(FAKE_BIN, "pi")}" "$@"\n`,
    );
    await chmod(wrapper, 0o700);
    const settings = {
      agents: {
        claude: { enabled: false },
        codex: { enabled: false },
        opencode: { enabled: false },
        antigravity: { enabled: false },
        pi: { enabled: true, command: wrapper },
      },
    };
    await writeFile(join(dir, "settings.json"), JSON.stringify(settings));
    vi.stubEnv("CORRAL_CONFIG_DIR", dir);

    const startedAt = Date.now();
    prewarmServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      prewarmModelCatalog: true,
      modelCatalogTimeoutMs: 2_000,
    });
    expect(Date.now() - startedAt).toBeLessThan(400);

    await expect.poll(() => readFile(marker, "utf8").catch(() => "")).not.toBe("");
    const pid = Number((await readFile(marker, "utf8")).trim());
    await prewarmServer.close();
    prewarmServer = undefined;
    expect(processExists(pid)).toBe(false);
  } finally {
    await prewarmServer?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("prewarmModelCatalog() does not spawn a probe after close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "corral-prewarm-closed-"));
  const marker = join(dir, "pi-started");
  const wrapper = join(dir, "pi");
  const dataDir = join(dir, "data");
  let closedServer: RunningServer | undefined;
  try {
    await writeFile(
      wrapper,
      `#!/bin/sh\necho "$$" > "${marker}"\nexec "${join(FAKE_BIN, "pi")}" "$@"\n`,
    );
    await chmod(wrapper, 0o700);
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({
        agents: {
          claude: { enabled: false },
          codex: { enabled: false },
          opencode: { enabled: false },
          antigravity: { enabled: false },
          pi: { enabled: true, command: wrapper },
        },
      }),
    );
    vi.stubEnv("CORRAL_CONFIG_DIR", dir);

    closedServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      modelCatalogTimeoutMs: 2_000,
    });
    await closedServer.close();
    closedServer.prewarmModelCatalog();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(readFile(marker, "utf8")).rejects.toThrow(/ENOENT/);
  } finally {
    await closedServer?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

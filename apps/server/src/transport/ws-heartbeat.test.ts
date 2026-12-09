import {
  ACCESS_TOKEN_SUBPROTOCOL,
  accessTokenProtocols,
  PROTOCOL_VERSION,
  protocolUrl,
} from "@corral/protocol/handshake";
import { RPC_PATH } from "@corral/protocol/rpc";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { startServer, type RunningServer } from "./server.ts";

const PING_MS = 40;
const DEADLINE_MS = 3_000;

let server: RunningServer;
let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "corral-config-"));
  vi.stubEnv("CORRAL_CONFIG_DIR", configDir);
  server = await startServer({ host: "127.0.0.1", port: 0, wsPingIntervalMs: PING_MS });
});
afterEach(async () => {
  await server.close();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

test("a socket that answers the protocol ping stays connected", async () => {
  const socket = new WebSocket(
    protocolUrl(server.url, RPC_PATH),
    accessTokenProtocols(server.accessToken),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    // `ws` answers the protocol ping itself; several missed ones would terminate the socket.
    await sleep(PING_MS * 5);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  } finally {
    socket.terminate();
  }
});

test("a socket that ignores pings is terminated by the next interval", async () => {
  const target = new URL(server.url);
  const socket = connect(Number(target.port), target.hostname);
  try {
    const terminated = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("timed out waiting for the server to terminate an unresponsive socket"));
      }, DEADLINE_MS);
      let upgraded = false;
      // A raw TCP socket never answers the ping frame, so the second tick terminates it.
      socket.write(
        `GET ${RPC_PATH}?protocol=${PROTOCOL_VERSION} HTTP/1.1\r\n` +
          `Host: ${target.host}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
          "Sec-WebSocket-Version: 13\r\n" +
          `Sec-WebSocket-Protocol: ${ACCESS_TOKEN_SUBPROTOCOL}, ${server.accessToken}\r\n` +
          "\r\n",
      );
      socket.on("data", (chunk: Buffer) => {
        if (chunk.toString("latin1").startsWith("HTTP/1.1 101")) upgraded = true;
      });
      socket.once("close", () => {
        clearTimeout(timer);
        resolve(upgraded);
      });
      socket.once("error", (error) => {
        // An abrupt terminate can surface as ECONNRESET after the upgrade.
        clearTimeout(timer);
        if (upgraded) resolve(true);
        else reject(error);
      });
    });
    expect(terminated).toBe(true);
  } finally {
    socket.destroy();
  }
});

test("the ping interval must be positive", () => {
  expect(() => startServer({ host: "127.0.0.1", port: 0, wsPingIntervalMs: 0 })).toThrow(
    /positive/,
  );
});

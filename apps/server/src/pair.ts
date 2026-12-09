import { accessTokenProtocols, protocolUrl } from "@corral/protocol/handshake";
import type { PairingCodeInfo, ServerAccessInfo } from "@corral/protocol/rpc";
import { RPC_PATH } from "@corral/protocol/rpc";
import {
  endpointFilePath,
  resolveStateDir,
  ServerEndpoint,
} from "@corral/protocol/server-endpoint";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { encodeQrMatrix, renderTerminalQr } from "./pair-qr.ts";
import type { createRpcRouter } from "./transport/rpc-router.ts";

const PREFIX = "corral pair:";
const CONNECT_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 1_000;

export interface PairCliOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly argv: readonly string[];
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly now?: () => number;
}

/**
 * The lines the CLI prints for one minted code; the QR is omitted when no device can open a link.
 * Every reachable origin beyond the primary one is printed so the user can pick the network that
 * fits the device in hand, without re-running the command with another `--host`.
 */
export function formatPairingOutput(
  info: PairingCodeInfo,
  access: ServerAccessInfo | undefined,
  now: number,
): string {
  const expires = new Date(info.expiresAt).toISOString();
  const lines = [
    `Pairing code: ${info.code}`,
    info.url === null
      ? [
          "Pairing URL:  unavailable; this server is reachable only from this machine.",
          "Start it with --public-url <https origin> or --host 0.0.0.0 to publish a link",
          "another device can open.",
        ].join("\n")
      : `Pairing URL:  ${info.url}`,
  ];
  if (access !== undefined && access.endpoints.length > 1) {
    const primaryOrigin = info.url === null ? null : new URL(info.url).origin;
    for (const endpoint of access.endpoints) {
      if (endpoint.origin === primaryOrigin) continue;
      lines.push(`Alternate:    ${endpoint.origin}/#/pair?code=${info.code}`);
    }
  }
  lines.push(`Expires:      ${expires} (${formatRemaining(info.expiresAt - now)})`);
  if (info.url !== null) lines.push("", renderTerminalQr(encodeQrMatrix(info.url)));
  return lines.join("\n");
}

/**
 * An older server advertises `devices.pairing.v1` without `devices.access.v1`. The CLI then prints
 * the code, primary URL and QR, and simply has no alternate endpoints to list.
 */
export function pairingAccessSupported(features: readonly string[]): boolean {
  return features.includes("devices.access.v1");
}

function formatRemaining(milliseconds: number): string {
  if (milliseconds <= 0) return "expired";
  const minutes = Math.ceil(milliseconds / 60_000);
  return minutes === 1 ? "about 1 minute left" : `about ${minutes} minutes left`;
}

export async function runPairCli(options: PairCliOptions): Promise<number> {
  const now = options.now ?? Date.now;
  let stateDir: string;
  try {
    const { values } = parseArgs({
      args: [...options.argv],
      options: { "state-dir": { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    stateDir = values["state-dir"] ?? resolveStateDir(options.env, options.homeDir);
  } catch (error) {
    options.stderr(`${PREFIX} ${messageOf(error)}\n`);
    return 1;
  }

  const endpoint = readEndpoint(stateDir);
  if (endpoint instanceof Error) {
    options.stderr(`${PREFIX} ${endpoint.message}\n`);
    return 1;
  }
  const accessToken = endpoint.accessToken;
  if (accessToken === undefined) {
    options.stderr(
      `${PREFIX} ${endpointFilePath(stateDir)} has no access token; restart the server\n`,
    );
    return 1;
  }

  let socket: WebSocket;
  try {
    socket = new WebSocket(protocolUrl(endpoint.url, RPC_PATH), accessTokenProtocols(accessToken));
  } catch (error) {
    options.stderr(`${PREFIX} invalid endpoint (${endpoint.url}): ${messageOf(error)}\n`);
    return 1;
  }
  let opened = false;
  try {
    await waitForOpen(socket);
    opened = true;
    const api = createORPCClient<RouterClient<ReturnType<typeof createRpcRouter>>>(
      new RPCLink({ websocket: socket }),
    );
    const info = await api.devices.createPairingCode();
    const serverInfo = await api.server.info();
    const access = pairingAccessSupported(serverInfo.features)
      ? await api.devices.access()
      : undefined;
    options.stdout(`${formatPairingOutput(info, access, now())}\n`);
    return 0;
  } catch (error) {
    options.stderr(
      `${PREFIX} cannot create a pairing code at ${endpoint.url}: ${messageOf(error)}\n`,
    );
    return 1;
  } finally {
    if (opened || socket.readyState === WebSocket.CONNECTING) socket.close();
    await waitForClose(socket);
  }
}

function readEndpoint(stateDir: string): ServerEndpoint | Error {
  const path = endpointFilePath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return new Error(
      `no running Corral server found (${path} does not exist); start the server or pass ` +
        "--state-dir <path>",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Error(`${path} is not valid JSON; restart the Corral server`);
  }
  const endpoint = ServerEndpoint.safeParse(parsed);
  if (!endpoint.success) {
    return new Error(`${path} is not a Corral endpoint file; restart the Corral server`);
  }
  if (endpoint.data.accessToken === undefined) {
    return new Error(`${path} has no access token; restart the Corral server`);
  }
  return endpoint.data;
}

function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    // Not unref'd: the CLI must stay alive until this settles, or Node exits on an unsettled
    // top-level await when the socket never reports open or close.
    const timer = setTimeout(
      () => reject(new Error(`connection timed out after ${CONNECT_TIMEOUT_MS} ms`)),
      CONNECT_TIMEOUT_MS,
    );
    const settle = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      settle();
      resolve();
    };
    const onError = () => {
      settle();
      reject(new Error("the server refused the connection"));
    };
    const onClose = (event: CloseEvent) => {
      settle();
      reject(new Error(`the server closed the connection (${event.code})`));
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}

function waitForClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
    socket.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
  process.exitCode = await runPairCli({
    env: process.env,
    homeDir: homedir(),
    argv: process.argv.slice(2),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}

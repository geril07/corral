import { mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "@corral/protocol/handshake";
import {
  resolveDataDir,
  resolveStateDir,
  SERVER_LOCK_REFUSED_EXIT_CODE,
} from "@corral/protocol/server-endpoint";
import { publishEndpoint, type PublishedEndpoint } from "./lifecycle/endpoint.ts";
import { acquireLock } from "./lifecycle/lock.ts";
import { parsePublicUrl } from "./transport/public-url.ts";
import { startServer, type RunningServer } from "./transport/server.ts";

const LOCK_CHECK_INTERVAL_MS = 2000;

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "0" },
    "public-url": { type: "string" },
    "web-dir": { type: "string" },
  },
});

const publicUrl = values["public-url"] ?? process.env["CORRAL_PUBLIC_URL"];
const webDir = values["web-dir"] ?? process.env["CORRAL_WEB_DIR"];
if (publicUrl !== undefined) {
  try {
    parsePublicUrl(publicUrl);
  } catch (error) {
    console.error(`corral-server: ${messageOf(error)}`);
    process.exit(1);
  }
}

const stateDir = resolveStateDir(process.env, homedir());
try {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // The endpoint file carries the access token, so an existing state dir must not stay group/world readable.
  chmodSync(stateDir, 0o700);
} catch (error) {
  console.error(`corral-server: cannot use state directory ${stateDir}: ${messageOf(error)}`);
  process.exit(1);
}

const acquired = acquireLock(stateDir);
if (acquired.status === "refused") {
  console.error(`corral-server: not starting: ${acquired.reason}`);
  process.exit(SERVER_LOCK_REFUSED_EXIT_CODE);
}
const { lock } = acquired;

let server: RunningServer | undefined;
let endpoint: PublishedEndpoint | undefined;

// Runs on every way out (signals, uncaught errors); SIGKILL leaves a lock the next start recovers.
process.once("exit", () => {
  endpoint?.remove();
  lock.release();
});

function shutdown(exitCode: number) {
  endpoint?.remove();
  void (server?.close() ?? Promise.resolve()).then(() => process.exit(exitCode));
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => shutdown(0));

server = await startServer({
  host: values.host,
  port: Number(values.port),
  dataDir: resolveDataDir(process.env, homedir()),
  probeAgentVersions: true,
  ...(publicUrl === undefined ? {} : { publicUrl }),
  ...(webDir === undefined ? {} : { webDir }),
});

// Two starters that both proved a dead lock dead can replace each other's file; the one whose
// file is gone stands down, and no server keeps running without the lock.
function standDownIfLockLost() {
  if (lock.ownership() !== "lost") return false;
  console.error("corral-server: lost the single-instance lock; exiting");
  shutdown(1);
  return true;
}

if (!standDownIfLockLost()) {
  try {
    endpoint = publishEndpoint(stateDir, {
      pid: process.pid,
      url: server.url,
      accessToken: server.accessToken,
      protocolVersion: PROTOCOL_VERSION,
      startedAt: Date.now(),
    });
  } catch (error) {
    console.error(
      `corral-server: cannot publish the endpoint file in ${stateDir}: ${messageOf(error)}`,
    );
    shutdown(1);
  }
  if (endpoint !== undefined) {
    // Parents (desktop app, tests) wait for this line to learn the URL.
    console.log(`corral-server listening ${server.url}`);
    if (process.env["CORRAL_PREWARM_MODEL_CATALOG"] !== "0") {
      server.prewarmModelCatalog();
    }
    setInterval(standDownIfLockLost, LOCK_CHECK_INTERVAL_MS).unref();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

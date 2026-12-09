import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { connectRpc } from "../../test/rpc-client.ts";
import { loopbackHost, startServer, type RunningServer } from "./server.ts";

let root: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "corral-foundation-"));
  home = join(root, "home");
  await mkdir(home);
  vi.stubEnv("CORRAL_CONFIG_DIR", join(root, "config"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function start(dataDir = join(root, "data")): Promise<RunningServer> {
  return startServer({ host: "127.0.0.1", port: 0, dataDir, home });
}

async function serverIdOf(server: RunningServer): Promise<string> {
  const client = await connectRpc(server.url, server.accessToken);
  try {
    return (await client.api.server.info()).serverId;
  } finally {
    client.close();
  }
}

test("the serverId survives a restart on one data directory while the access token rotates", async () => {
  const dataDir = join(root, "persistent");
  const first = await start(dataDir);
  const firstId = await serverIdOf(first);
  await first.close();

  const second = await start(dataDir);
  try {
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(await serverIdOf(second)).toBe(firstId);
  } finally {
    await second.close();
  }
});

test("two data directories have different serverIds", async () => {
  const first = await start(join(root, "data-a"));
  const second = await start(join(root, "data-b"));
  try {
    expect(await serverIdOf(first)).not.toBe(await serverIdOf(second));
  } finally {
    await first.close();
    await second.close();
  }
});

test("a wildcard bind publishes a dialable loopback URL", async () => {
  const server = await startServer({
    host: "0.0.0.0",
    port: 0,
    dataDir: join(root, "wildcard"),
    home,
  });
  try {
    const url = new URL(server.url);
    expect(url.hostname).toBe("127.0.0.1");
    const client = await connectRpc(server.url, server.accessToken);
    client.close();
  } finally {
    await server.close();
  }
});

test("loopbackHost normalizes wildcard and IPv6 bind hosts", () => {
  expect(loopbackHost("")).toBe("127.0.0.1");
  expect(loopbackHost("0.0.0.0")).toBe("127.0.0.1");
  expect(loopbackHost("::")).toBe("[::1]");
  expect(loopbackHost("::1")).toBe("[::1]");
  expect(loopbackHost("127.0.0.1")).toBe("127.0.0.1");
  expect(loopbackHost("localhost")).toBe("localhost");
  for (const host of ["0.0.0.0", "::", "::1", "127.0.0.1", "localhost"]) {
    expect(() => new URL(`ws://${loopbackHost(host)}:4000`)).not.toThrow();
  }
});

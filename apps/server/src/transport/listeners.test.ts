import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { startServer, type RunningServer } from "./server.ts";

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

function clientUrl(): string {
  return server.url.replace(/^ws/, "http");
}

test("the agent listener runs on its own loopback port, never the client's", () => {
  expect(new URL(server.agentUrl).hostname).toBe("127.0.0.1");
  expect(new URL(server.agentUrl).port).not.toBe(new URL(server.url).port);
});

test("an invalid public URL is refused before anything binds", () => {
  expect(() =>
    startServer({ host: "127.0.0.1", port: 0, publicUrl: "http://corral.example" }),
  ).toThrow(/https/);
});

test("the client listener serves the configured web directory", async () => {
  const webDir = await mkdtemp(join(tmpdir(), "corral-web-"));
  await writeFile(join(webDir, "index.html"), "<!doctype html><title>Corral</title>");
  const webServer = await startServer({ host: "127.0.0.1", port: 0, webDir });
  try {
    const response = await fetch(`${webServer.url.replace(/^ws/, "http")}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(await response.text()).toContain("<title>Corral</title>");
  } finally {
    await webServer.close();
    await rm(webDir, { recursive: true, force: true });
  }
});

test("the client listener refuses every agent callback path", async () => {
  const statuses = await Promise.all(
    (
      [
        ["/mcp", "POST"],
        ["/sessions/some-session/status", "POST"],
        ["/sessions/some-session/tui-identity", "POST"],
      ] as const
    ).map(async ([path, method]) => {
      const response = await fetch(`${clientUrl()}${path}`, { method });
      await response.body?.cancel();
      return response.status;
    }),
  );
  expect(statuses).toEqual([404, 404, 404]);
});

test("the agent listener routes the callback paths and nothing else", async () => {
  const answers = await Promise.all(
    ["/mcp", "/sessions/some-session/status", "/sessions/some-session/tui-identity"].map(
      async (path) => {
        const response = await fetch(`${server.agentUrl}${path}`, { method: "POST" });
        const answer = {
          status: response.status,
          authenticate: response.headers.get("www-authenticate"),
        };
        await response.body?.cancel();
        return answer;
      },
    ),
  );
  // Without a bearer token the handler, not the router, refuses each call.
  expect(answers).toEqual([
    { status: 401, authenticate: "Bearer" },
    { status: 401, authenticate: "Bearer" },
    { status: 401, authenticate: "Bearer" },
  ]);

  const unknown = await fetch(`${server.agentUrl}/`, { method: "GET" });
  expect(unknown.status).toBe(404);
  await unknown.body?.cancel();
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { AcpClient, AcpUnavailableError, type AcpClientOptions } from "./acp-client.ts";

const SCRIPT = join(import.meta.dirname, "../../test/fake-agents/acp-agent.mjs");
const PROCESS_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

interface Harness {
  client: AcpClient;
  cwd: string;
  notifications: { method: string; params: unknown }[];
  exited: Promise<string | null>;
  requests: { method: string; params: unknown }[];
  stop(): Promise<void>;
}

async function harness(
  options: {
    env?: Record<string, string>;
    onRequest?: AcpClientOptions["onRequest"];
    command?: string;
    args?: string[];
  } = {},
): Promise<Harness> {
  const cwd = await mkdtemp(join(tmpdir(), "corral-acp-"));
  const notifications: { method: string; params: unknown }[] = [];
  const requests: { method: string; params: unknown }[] = [];
  const exit = Promise.withResolvers<string | null>();
  const client = new AcpClient({
    command: options.command ?? process.execPath,
    args: options.args ?? [SCRIPT],
    cwd,
    env: { ...PROCESS_ENV, ...options.env },
    exitGraceMs: 500,
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: (method, params) => {
      requests.push({ method, params });
      return options.onRequest?.(method, params);
    },
    onExit: (reason) => exit.resolve(reason),
  });
  return {
    client,
    cwd,
    notifications,
    exited: exit.promise,
    requests,
    async stop() {
      await client.stop();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}

test("initialize and session/new answer across split stdout chunks", async () => {
  const h = await harness({ env: { FAKE_ACP_CHUNK_WRITES: "1" } });
  try {
    h.client.start();
    const initialized = await h.client.request<{ protocolVersion: number }>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "corral", version: "1.0.0" },
    });
    expect(initialized).toMatchObject({ protocolVersion: 1 });
    const created = await h.client.request<{ sessionId: string }>("session/new", {
      cwd: h.cwd,
      mcpServers: [],
    });
    expect(created.sessionId).toBe("acp-session-new");
  } finally {
    await h.stop();
  }
});

test("an agent request is answered with the handler's JSON-RPC result", async () => {
  const answer = Promise.withResolvers<unknown>();
  const h = await harness({
    onRequest: (method) => {
      if (method !== "session/request_permission") throw new Error(`unexpected ${method}`);
      return answer.promise;
    },
  });
  try {
    h.client.start();
    await h.client.request("initialize", { protocolVersion: 1 });
    await h.client.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const prompt = h.client.request<{ stopReason: string }>("session/prompt", {
      sessionId: "acp-session-new",
      prompt: [{ type: "text", text: "permission please" }],
    });
    await until(() => h.requests.length === 1, "the permission request");
    expect(h.requests[0]?.method).toBe("session/request_permission");
    answer.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
    await expect(prompt).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(
      h.notifications.some(
        (entry) =>
          entry.method === "session/update" &&
          JSON.stringify(entry.params).includes("selected:allow-once"),
      ),
    ).toBe(true);
  } finally {
    await h.stop();
  }
});

test("a JSON-RPC error rejects with its code and method", async () => {
  const h = await harness();
  try {
    h.client.start();
    await h.client.request("initialize", { protocolVersion: 1 });
    await h.client.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await expect(
      h.client.request("session/set_config_option", {
        sessionId: "acp-session-new",
        configId: "model",
        value: "missing",
      }),
    ).rejects.toMatchObject({ method: "session/set_config_option", code: -32602 });
  } finally {
    await h.stop();
  }
});

test("stop rejects a request the agent never answered", async () => {
  const h = await harness({ env: { FAKE_ACP_HANG_PROMPT: "1" } });
  try {
    h.client.start();
    await h.client.request("initialize", { protocolVersion: 1 });
    await h.client.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const prompt = h.client.request("session/prompt", {
      sessionId: "acp-session-new",
      prompt: [{ type: "text", text: "hang" }],
    });
    await until(
      () => h.notifications.some((entry) => entry.method === "session/update"),
      "the running prompt",
    );
    // Handle the rejection before stop settles it, so the test never owns an unhandled rejection
    // even for one tick.
    const outcome = prompt.then(
      () => undefined,
      (error: unknown) => error,
    );
    await h.client.stop();
    await expect(outcome).resolves.toBeInstanceOf(AcpUnavailableError);
  } finally {
    await h.stop();
  }
});

test("a malformed stdout line ends the client with a visible reason", async () => {
  const h = await harness({
    command: process.execPath,
    args: ["-e", "process.stdout.write('nonsense\\n'); setInterval(() => {}, 1000)"],
  });
  try {
    h.client.start();
    await expect(h.exited).resolves.toContain("not JSON");
    expect(h.client.closed).toBe(true);
  } finally {
    await h.stop();
  }
});

test("a request timeout is reported as such", async () => {
  const h = await harness({ env: { FAKE_ACP_HANG_PROMPT: "1" } });
  try {
    h.client.start();
    await h.client.request("initialize", { protocolVersion: 1 });
    await h.client.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await expect(
      h.client.request(
        "session/prompt",
        { sessionId: "acp-session-new", prompt: [{ type: "text", text: "hang" }] },
        50,
      ),
    ).rejects.toMatchObject({ name: "AcpTimeoutError" });
  } finally {
    await h.stop();
  }
});

async function until(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    // oxlint-disable-next-line no-await-in-loop -- one poll per tick until the signal arrives
    await new Promise((settle) => setTimeout(settle, 5));
  }
}

import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { ConfigState } from "@corral/protocol/config";
import { createAdmissionService } from "../auth/admission.ts";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";
import { FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";
import { connectRpc } from "../../test/rpc-client.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { boundedJson } from "./catalog-json.ts";
import { CommandCatalogService } from "./command-catalog.ts";
import { pollOpenCodeCommandsCatalog } from "./native-commands-catalog.ts";

useFakeAgents();

const READ_ONLY_TOKEN = "read-only-catalog-token";
const claudeSdk = new FakeClaudeSdk({
  commands: [{ name: "default-cmd", description: "Default", argumentHint: "" }],
});
const server = useServer({
  commandCatalogTimeoutMs: 4000,
  claudeSdk,
  admissionFactory: ({ accessToken, registry }) => {
    const bootstrap = createAdmissionService({ accessToken, registry });
    const readOnly = {
      id: READ_ONLY_TOKEN,
      kind: "local-bootstrap" as const,
      scopes: ["read" as const],
    };
    return {
      ...bootstrap,
      admitAccessToken: (token) =>
        token === READ_ONLY_TOKEN ? readOnly : bootstrap.admitAccessToken(token),
      resolvePrincipal: (id) =>
        id === READ_ONLY_TOKEN ? readOnly : bootstrap.resolvePrincipal(id),
      hasScope: (caller, scope) => bootstrap.hasScope(caller, scope),
    };
  },
});

async function writeSkill(root: string, name: string, description: string): Promise<void> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`,
  );
}

test("chat.commandsCatalog isolates Claude CLAUDE_CONFIG_DIR, Antigravity GEMINI_HOME, and Pi PI_CODING_AGENT_DIR profiles, redacts secrets, and supports interim reads", async () => {
  const claudeA = join(server.scratchDir, "claude-a");
  const claudeB = join(server.scratchDir, "claude-b");
  const geminiA = join(server.scratchDir, "gemini-a");
  const geminiB = join(server.scratchDir, "gemini-b");
  const piDir = join(server.scratchDir, "pi-dir");
  const piHome = join(server.scratchDir, "pi-home");
  await mkdir(piHome, { recursive: true });
  await mkdir(piDir, { recursive: true });

  await writeSkill(join(claudeA, "skills"), "alpha", "Alpha skill with super-secret-value");
  await writeSkill(join(claudeB, "skills"), "beta", "Beta skill");
  await writeSkill(join(geminiA, "config", "skills"), "gem-alpha", "Gem A");
  await writeSkill(join(geminiB, "config", "skills"), "gem-beta", "Gem B");
  await writeFile(
    join(piDir, "commands.json"),
    JSON.stringify([
      { name: "pi-cmd", description: "Pi command", source: "prompt" },
      {
        name: "skill:pi-skill",
        description: "Pi skill",
        source: "skill",
        sourceInfo: { path: join(piDir, "skills", "pi-skill", "SKILL.md"), scope: "global" },
      },
    ]),
  );

  vi.stubEnv("CLAUDE_A_DIR", claudeA);
  vi.stubEnv("CLAUDE_B_DIR", claudeB);
  vi.stubEnv("GEMINI_A_DIR", geminiA);
  vi.stubEnv("GEMINI_B_DIR", geminiB);
  vi.stubEnv("PI_DIR", piDir);
  vi.stubEnv("FAKE_PI_RPC_HOME", piHome);
  vi.stubEnv("LEAK_SECRET", "super-secret-value");

  const agyWrapper = join(server.scratchDir, "fake-agy");
  await writeFile(
    agyWrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "../../test/fake-agents/acp-agent.mjs")}" "$@"\n`,
  );
  await chmod(agyWrapper, 0o700);

  await mkdir(server.configDir, { recursive: true });
  // Use a read-only principal to verify RPC_REQUIRED_SCOPES grants "read" to chat.commandsCatalog.
  const api = await server.rpc();
  const configStream = await api.config.watch();
  const configIter = configStream[Symbol.asyncIterator]();
  await configIter.next();
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({
      agents: {
        claude: { command: join(FAKE_BIN, "claude") },
        pi: { command: join(FAKE_BIN, "pi") },
        antigravity: {
          command: agyWrapper,
        },
      },
      profiles: {
        "claude-a": {
          name: "Claude A",
          agent: "claude",
          env: [
            { targetName: "CLAUDE_CONFIG_DIR", fromEnv: "CLAUDE_A_DIR" },
            { targetName: "API_TOKEN", fromEnv: "LEAK_SECRET" },
          ],
        },
        "claude-b": {
          name: "Claude B",
          agent: "claude",
          env: [{ targetName: "CLAUDE_CONFIG_DIR", fromEnv: "CLAUDE_B_DIR" }],
        },
        "gemini-a": {
          name: "Gemini A",
          agent: "antigravity",
          env: [{ targetName: "GEMINI_HOME", fromEnv: "GEMINI_A_DIR" }],
        },
        "gemini-b": {
          name: "Gemini B",
          agent: "antigravity",
          env: [{ targetName: "GEMINI_HOME", fromEnv: "GEMINI_B_DIR" }],
        },
        "pi-custom": {
          name: "Pi Custom",
          agent: "pi",
          env: [{ targetName: "PI_CODING_AGENT_DIR", fromEnv: "PI_DIR" }],
        },
      },
    }),
  );
  ConfigState.parse((await within(configIter.next(), "command catalog config")).value);
  await configIter.return?.();

  const { project } = await addProject(server, "cmd-catalog");
  const context = { projectId: project.id };
  const [catClaudeA, catClaudeB, catGeminiA, catGeminiB, catPi, catAcp] = await Promise.all([
    api.chat.commandsCatalog({ scope: { kind: "claude", profileId: "claude-a" }, context }),
    api.chat.commandsCatalog({ scope: { kind: "claude", profileId: "claude-b" }, context }),
    api.chat.commandsCatalog({
      scope: { kind: "antigravity", profileId: "gemini-a" },
      context,
    }),
    api.chat.commandsCatalog({
      scope: { kind: "antigravity", profileId: "gemini-b" },
      context,
    }),
    api.chat.commandsCatalog({ scope: { kind: "pi", profileId: "pi-custom" }, context }),
    api.chat.commandsCatalog({ scope: { kind: "acp", profileId: null }, context }),
  ]);

  expect(catClaudeA.status).toBe("ready");
  expect(catClaudeA.skills).toEqual([
    { name: "alpha", description: "Alpha skill with [redacted]", scope: "user" },
  ]);
  expect(catClaudeB.skills).toEqual([{ name: "beta", description: "Beta skill", scope: "user" }]);

  expect(catGeminiA.skills.map((s) => s.name)).toEqual(["gem-alpha"]);
  expect(catGeminiB.skills.map((s) => s.name)).toEqual(["gem-beta"]);

  expect(catPi).toMatchObject({
    status: "ready",
    commands: [{ name: "pi-cmd", description: "Pi command" }],
    skills: [{ name: "pi-skill", description: "Pi skill", scope: "user" }],
  });

  expect(catAcp).toMatchObject({ status: "unsupported", commands: [], skills: [] });

  // Interim refresh returns the previous snapshot immediately with checking: true.
  const interim = await api.chat.commandsCatalog({
    scope: { kind: "claude", profileId: "claude-a" },
    context,
    refresh: true,
    interim: true,
  });
  expect(interim.checking).toBe(true);
  expect(interim.skills).toEqual(catClaudeA.skills);

  // Verify feature flag and read-only scope access for chat.commandsCatalog.
  const reader = await connectRpc(server.url, READ_ONLY_TOKEN);
  try {
    expect((await reader.api.server.info()).features).toContain("composer.commands.v1");
    const roCatalog = await reader.api.chat.commandsCatalog({
      scope: { kind: "claude", profileId: "claude-b" },
      context: {},
    });
    expect(roCatalog.status).toBe("ready");
    expect(roCatalog.skills.map((s) => s.name)).toEqual(["beta"]);
  } finally {
    reader.close();
  }
});

test("pollOpenCodeCommandsCatalog waits for built-ins, plugin activation, and large skill payloads", async () => {
  let phase = 0;
  const bigContent = "x".repeat(350_000);
  let commands: { name: string; description: string }[] = [];
  let skills: { id: string; name: string; description: string; content: string }[] = [];
  let plugins: { id: string; state: { status: string } }[] = [];

  const stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/api/command") {
      phase += 1;
      if (phase === 2) {
        commands = [{ name: "init", description: "Init" }];
        skills = [{ id: "opencode", name: "opencode", description: "Core", content: "core" }];
      } else if (phase === 4) {
        plugins = [{ id: "plugin-a", state: { status: "active" } }];
        commands = [
          { name: "init", description: "Init" },
          { name: "deploy", description: "Deploy" },
        ];
        skills = [
          { id: "opencode", name: "opencode", description: "Core", content: "core" },
          { id: "big-skill", name: "Big Skill", description: "Large body", content: bigContent },
        ];
      }
      res.end(JSON.stringify({ data: commands }));
      return;
    }
    if (url.pathname === "/api/skill") {
      res.end(JSON.stringify({ data: skills }));
      return;
    }
    if (url.pathname === "/api/plugin") {
      res.end(JSON.stringify({ data: plugins }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address() as AddressInfo;
  try {
    const result = await pollOpenCodeCommandsCatalog(
      { url: `http://127.0.0.1:${address.port}`, password: "pw" },
      "/work/repo",
      {
        pollIntervalMs: 25,
        settleMs: 120,
        pluginWaitMs: 500,
        deadline: Date.now() + 3_000,
      },
    );
    expect(result.partial).toBe(false);
    expect(result.commands.map((c) => c.name)).toEqual(["init", "deploy"]);
    expect(result.skills).toEqual([
      { name: "opencode", description: "Core" },
      { name: "big-skill", displayName: "Big Skill", description: "Large body" },
    ]);
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

test("pollOpenCodeCommandsCatalog tolerates 404 /api/plugin and returns partial when empty at deadline", async () => {
  let emptyMode = false;
  let pluginCalls = 0;
  const stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/plugin") {
      pluginCalls += 1;
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/api/command") {
      res.end(
        JSON.stringify({ data: emptyMode ? [] : [{ name: "review", description: "Review" }] }),
      );
      return;
    }
    if (url.pathname === "/api/skill") {
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address() as AddressInfo;
  try {
    const settled = await pollOpenCodeCommandsCatalog(
      { url: `http://127.0.0.1:${address.port}`, password: "pw" },
      "/work/repo",
      {
        pollIntervalMs: 20,
        settleMs: 80,
        pluginWaitMs: 300,
        deadline: Date.now() + 2_000,
      },
    );
    expect(settled.partial).toBe(false);
    expect(settled.commands).toEqual([{ name: "review", description: "Review" }]);
    expect(pluginCalls).toBe(1);

    emptyMode = true;
    const empty = await pollOpenCodeCommandsCatalog(
      { url: `http://127.0.0.1:${address.port}`, password: "pw" },
      "/work/repo",
      {
        pollIntervalMs: 20,
        settleMs: 60,
        pluginWaitMs: 120,
        deadline: Date.now() + 140,
      },
    );
    expect(empty).toEqual({ commands: [], skills: [], partial: true });
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

test("boundedJson respects custom byte limit", async () => {
  const payload = JSON.stringify({ data: "a".repeat(2_000) });
  await expect(boundedJson(new Response(payload), 1_024)).rejects.toThrow(
    "model response too large",
  );
  await expect(boundedJson(new Response(payload), 4_096)).resolves.toEqual({
    data: "a".repeat(2_000),
  });
});

test("CommandCatalogService skips persisting empty snapshots and ignores poisoned empty disk cache", async () => {
  const fakeOpenCodeScript = join(server.scratchDir, "fake-empty-opencode.mjs");
  const modeFile = join(server.scratchDir, "fake-opencode-mode");
  await writeFile(modeFile, "empty");
  await writeFile(
    fakeOpenCodeScript,
    `import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const mode = () => readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode() === "fail") process.exit(1);
const srv = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  res.writeHead(200, { "content-type": "application/json" });
  if (url.pathname === "/api/command") {
    res.end(JSON.stringify({ data: mode() === "ready" ? [{ name: "init", description: "Init" }] : [] }));
    return;
  }
  if (url.pathname === "/api/skill" || url.pathname === "/api/plugin") {
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  res.writeHead(404);
  res.end("{}");
});
srv.listen(0, "127.0.0.1", () => {
  const addr = srv.address();
  console.log("server listening on http://127.0.0.1:" + addr.port);
  console.log("server password test-pw");
});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
  );
  const fakeOpenCode = join(server.scratchDir, "fake-empty-opencode");
  await writeFile(
    fakeOpenCode,
    `#!/bin/sh\nexec "${process.execPath}" "${fakeOpenCodeScript}" "$@"\n`,
  );
  await chmod(fakeOpenCode, 0o700);

  const isolatedDataDir = join(server.scratchDir, "cmd-cache-isolated");
  const fakeConfig = {
    state: () => ({
      profiles: [],
      config: {
        agents: {
          opencode: {
            enabled: { value: true },
            command: { value: fakeOpenCode },
          },
        },
      },
    }),
    resolveInstance: () => undefined,
  } as unknown as ConstructorParameters<typeof CommandCatalogService>[0]["config"];
  const emptyProjects = {
    get: (id: string) => (id === "p1" ? { id: "p1", path: server.scratchDir } : undefined),
  } as unknown as ConstructorParameters<typeof CommandCatalogService>[0]["projects"];
  const emptyTasks = { get: () => undefined } as unknown as ConstructorParameters<
    typeof CommandCatalogService
  >[0]["tasks"];

  const serviceA = new CommandCatalogService({
    config: fakeConfig,
    projects: emptyProjects,
    tasks: emptyTasks,
    dataDir: isolatedDataDir,
    timeoutMs: 600,
  });
  const cacheDir = join(isolatedDataDir, "command-catalog-cache");
  try {
    const emptyResult = await serviceA.catalog({
      scope: { kind: "opencode", profileId: null },
      context: { projectId: "p1" },
    });
    expect(emptyResult.status).toBe("partial");
    expect(emptyResult.commands).toEqual([]);
    expect(emptyResult.skills).toEqual([]);
    expect(await readdir(cacheDir)).toEqual([]);

    // Populate a non-empty entry on disk, then poison it to empty and restart with a fresh service.
    await writeFile(modeFile, "ready");
    const populated = await serviceA.catalog({
      scope: { kind: "opencode", profileId: null },
      context: { projectId: "p1" },
      refresh: true,
    });
    expect(populated.commands).toEqual([{ name: "init", description: "Init" }]);
    const files = await readdir(cacheDir);
    expect(files.length).toBe(1);
    const cacheFile = join(cacheDir, files[0]!);
    const saved = JSON.parse(await readFile(cacheFile, "utf8")) as Record<string, unknown>;
    expect(saved["commands"]).toEqual([{ name: "init", description: "Init" }]);

    await writeFile(
      cacheFile,
      JSON.stringify({
        commands: [],
        skills: [],
        status: "ready",
        fetchedAt: Date.now(),
        message: null,
      }),
    );
  } finally {
    await serviceA.close();
  }

  await writeFile(modeFile, "fail");
  const serviceB = new CommandCatalogService({
    config: fakeConfig,
    projects: emptyProjects,
    tasks: emptyTasks,
    dataDir: isolatedDataDir,
    timeoutMs: 600,
  });
  try {
    // If #readDisk accepted the poisoned empty file, this failure would degrade to "stale".
    const afterPoison = await serviceB.catalog({
      scope: { kind: "opencode", profileId: null },
      context: { projectId: "p1" },
    });
    expect(afterPoison.status).toBe("error");
    expect(afterPoison.commands).toEqual([]);
    expect(afterPoison.skills).toEqual([]);
  } finally {
    await serviceB.close();
  }
});

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vite-plus/test";
import { OpenCodeDriver } from "./opencode-driver.ts";
import { parseOpenCodeCommands, parseOpenCodeSkills } from "./opencode-commands.ts";
import { ChatTimeline } from "./timeline.ts";

interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

async function startStubOpenCodeServer() {
  const requests: RecordedRequest[] = [];
  const sseClients = new Set<ServerResponse>();
  let commands = [{ name: "deploy", description: "Deploy the app" }];
  let skills = [
    {
      id: "review-pr",
      name: "Review PR",
      description: "Review pull requests",
      autoinvoke: false,
    },
    {
      id: "lint",
      name: "lint",
      description: "Run linter",
    },
  ];

  const writeSse = (res: ServerResponse, event: unknown) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const readJson = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return undefined;
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/event") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      sseClients.add(res);
      req.once("close", () => sseClients.delete(res));
      writeSse(res, { type: "server.connected", data: {} });
      return;
    }

    const body = req.method === "POST" ? await readJson(req) : undefined;
    requests.push({ method: req.method ?? "GET", path: url.pathname, query: url.search, body });

    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && url.pathname === "/api/command") {
      json(200, { data: commands });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/skill") {
      json(200, { data: skills });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/model") {
      json(200, {
        data: [
          {
            providerID: "acme",
            id: "fast",
            name: "Fast",
            enabled: true,
          },
        ],
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session/ses_1") {
      json(200, {
        data: { id: "ses_1", model: { providerID: "acme", id: "fast" }, time: { idle: 1 } },
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session/ses_1/message") {
      json(200, { data: [], cursor: { next: null } });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session/ses_1/permission") {
      json(200, { data: [] });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/session/ses_1/prompt") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/session/ses_1/command") {
      res.writeHead(204);
      res.end();
      return;
    }
    json(404, { error: "not found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    password: "secret",
    requests,
    setCommands(next: typeof commands, emitEvent = true) {
      commands = next;
      if (emitEvent) {
        for (const client of sseClients) writeSse(client, { type: "command.updated", data: {} });
      }
    },
    setSkills(next: typeof skills, emitEvent = true) {
      skills = next;
      if (emitEvent) {
        for (const client of sseClients) writeSse(client, { type: "skill.updated", data: {} });
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of sseClients) client.end();
        server.close(() => resolve());
      }),
  };
}

test("parseOpenCodeCommands and parseOpenCodeSkills normalize v2 payloads", () => {
  expect(
    parseOpenCodeCommands({
      data: [
        { name: "deploy", description: "Deploy" },
        { name: "deploy", description: "Dup" },
      ],
    }),
  ).toEqual([{ name: "deploy", description: "Deploy" }]);

  expect(
    parseOpenCodeSkills({
      data: [
        { id: "review-pr", name: "Review PR", description: "PR review", autoinvoke: false },
        { id: "lint", name: "lint", description: "Lint" },
      ],
    }),
  ).toEqual([
    {
      name: "review-pr",
      displayName: "Review PR",
      description: "PR review",
      userInvocationOnly: true,
    },
    { name: "lint", description: "Lint" },
  ]);
});

test("OpenCodeDriver discovers commands/skills, refreshes on SSE, routes /command, and sends structured skills on prompt & steer", async () => {
  const server = await startStubOpenCodeServer();
  const timeline = new ChatTimeline(0);
  const driver = new OpenCodeDriver({
    sessionId: "s1",
    agentSessionId: "ses_1",
    timeline,
    command: "opencode",
    args: [],
    cwd: "/work/repo",
    env: {},
    model: null,
    how: "resume",
    prompt: null,
    server: { url: server.url, password: server.password },
    writer: { record: () => undefined, release: () => undefined },
    dialogTimeoutMs: 2000,
    readyTimeoutMs: 5000,
    exitGraceMs: 300,
    onStatus: () => undefined,
    onExit: () => undefined,
  });

  driver.start();
  try {
    await driver.whenReady();
    expect(driver.state.commands).toEqual([{ name: "deploy", description: "Deploy the app" }]);
    expect(driver.state.skills).toEqual([
      {
        name: "review-pr",
        displayName: "Review PR",
        description: "Review pull requests",
        userInvocationOnly: true,
      },
      { name: "lint", description: "Run linter" },
    ]);

    // SSE command.updated / skill.updated refresh live state even without sessionID.
    server.setCommands([{ name: "release", description: "Cut release" }]);
    server.setSkills([{ id: "audit", name: "Audit", description: "Audit deps" }]);
    await expect.poll(() => driver.state.commands?.map((c) => c.name)).toEqual(["release"]);
    await expect.poll(() => driver.state.skills?.map((s) => s.name)).toEqual(["audit"]);

    // Leading advertised command routes to POST /api/session/:id/command.
    const cmdReceipt = driver.send("/release --dry-run $audit", "prompt");
    expect(await cmdReceipt.outcome).toBeNull();
    const cmdRequest = server.requests.find((r) => r.path === "/api/session/ses_1/command");
    expect(cmdRequest?.body).toEqual({
      name: "release",
      text: "--dry-run $audit",
      delivery: "queue",
      skills: [{ id: "audit" }],
    });
    expect(timeline.item(cmdReceipt.id)).toMatchObject({
      kind: "user-message",
      text: "/release --dry-run $audit",
    });

    // Prompt with validated skill mention passes structured skills: [{ id }].
    const promptReceipt = driver.send("please $audit for $20k risk", "prompt");
    expect(await promptReceipt.outcome).toBeNull();
    const promptReq = server.requests.find((r) => r.path === "/api/session/ses_1/prompt");
    expect(promptReq?.body).toMatchObject({
      text: "please $audit for $20k risk",
      delivery: "queue",
      skills: [{ id: "audit" }],
    });

    // Steer with validated skill mention also passes structured skills: [{ id }].
    const steerReceipt = driver.send("also check $audit", "steer");
    expect(await steerReceipt.outcome).toBeNull();
    const promptRequests = server.requests.filter((r) => r.path === "/api/session/ses_1/prompt");
    expect(promptRequests.at(-1)?.body).toMatchObject({
      text: "also check $audit",
      delivery: "steer",
      skills: [{ id: "audit" }],
    });
    expect(timeline.item(steerReceipt.id)).toMatchObject({
      kind: "user-message",
      text: "also check $audit",
      steer: true,
    });
  } finally {
    await driver.stop();
    await server.close();
  }
});

test("OpenCodeDriver picks up delayed commands and skills without SSE update events", async () => {
  const server = await startStubOpenCodeServer();
  server.setCommands([], false);
  server.setSkills([], false);
  const timeline = new ChatTimeline(0);
  const driver = new OpenCodeDriver({
    sessionId: "s-delayed",
    agentSessionId: "ses_1",
    timeline,
    command: "opencode",
    args: [],
    cwd: "/work/repo",
    env: {},
    model: null,
    how: "resume",
    prompt: null,
    server: { url: server.url, password: server.password },
    writer: { record: () => undefined, release: () => undefined },
    dialogTimeoutMs: 2000,
    readyTimeoutMs: 5000,
    exitGraceMs: 300,
    onStatus: () => undefined,
    onExit: () => undefined,
  });

  driver.start();
  try {
    // Initial hydrate resolves immediately even when commands/skills are still empty.
    await driver.whenReady();
    expect(driver.state.commands).toEqual([]);
    expect(driver.state.skills).toEqual([]);

    // Populate built-ins, then plugin commands/skills, with no SSE command.updated/skill.updated.
    server.setCommands([{ name: "init", description: "Init" }], false);
    server.setSkills([{ id: "opencode", name: "opencode", description: "Core" }], false);
    await expect.poll(() => driver.state.commands?.map((c) => c.name)).toEqual(["init"]);
    await expect.poll(() => driver.state.skills?.map((s) => s.name)).toEqual(["opencode"]);

    server.setCommands(
      [
        { name: "init", description: "Init" },
        { name: "goal", description: "Goal" },
      ],
      false,
    );
    server.setSkills(
      [
        { id: "opencode", name: "opencode", description: "Core" },
        { id: "plugin-skill", name: "Plugin Skill", description: "Plugin" },
      ],
      false,
    );
    await expect.poll(() => driver.state.commands?.map((c) => c.name)).toEqual(["init", "goal"]);
    await expect
      .poll(() => driver.state.skills?.map((s) => s.name))
      .toEqual(["opencode", "plugin-skill"]);
  } finally {
    await driver.stop();
    await server.close();
  }
});

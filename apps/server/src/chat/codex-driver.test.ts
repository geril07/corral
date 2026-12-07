import type { ChatItem } from "@corral/protocol/chat";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { resetCodexVersionCache } from "../agents/codex-version.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { isRecord } from "../../test/json.ts";
import { CodexDriver, type CodexDriverRequest } from "./codex-driver.ts";
import { CodexServers } from "./codex-server.ts";
import { ChatTimeline } from "./timeline.ts";

// The fake agents go first on PATH and CODEX_HOME is a temp directory for this file.
const agents = useFakeAgents();
// The version is cached per executable for the server's lifetime; a test may swap it.
resetCodexVersionCache();
const FAKE_CODEX = join(import.meta.dirname, "../../test/fake-agents/bin/codex");

interface Harness {
  root: string;
  dataDir: string;
  servers: CodexServers;
  drivers: CodexDriver[];
  statuses: string[];
  /** A driver on the session's app-server; `stop()` leaves the server for the next one. */
  open(options?: {
    prompt?: string | null;
    model?: string | null;
    provider?: string | null;
    terminalLive?: boolean;
    agentSessionId?: string | null;
    existingConversation?: boolean;
    onAgentSessionId?: (id: string) => void;
  }): Promise<{
    driver: CodexDriver;
    timeline: ChatTimeline;
    /** Resolves once the frontend reported its first state (or exited). */
    ready: Promise<void>;
    exited: Promise<string | null>;
  }>;
  /** Stops every driver and the server, and removes the data directory. */
  close(): Promise<void>;
}

/** One pool on a fresh data directory; each `open` is a frontend of the same session. */
async function harness(sessionId = "corral-codex-session"): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "corral-codex-"));
  const dataDir = join(root, "data");
  const servers = new CodexServers({ dataDir, readyTimeoutMs: 10_000, exitGraceMs: 500 });
  const drivers: CodexDriver[] = [];
  const statuses: string[] = [];
  return {
    root,
    dataDir,
    servers,
    drivers,
    statuses,
    async open(options = {}) {
      // A test may swap the fake executable's version; the cache is per executable.
      resetCodexVersionCache();
      const server = await servers.acquire("chat", {
        sessionId,
        command: FAKE_CODEX,
        cwd: root,
        env: processEnv(),
      });
      const timeline = new ChatTimeline(0);
      let resolveExit: (reason: string | null) => void = noop;
      const exited = new Promise<string | null>((resolve) => (resolveExit = resolve));
      let resolveReady: () => void = noop;
      const ready = new Promise<void>((resolve) => (resolveReady = resolve));
      const request: CodexDriverRequest = {
        sessionId,
        timeline,
        command: FAKE_CODEX,
        args: [],
        cwd: root,
        env: processEnv(),
        prompt: options.prompt ?? null,
        how: options.agentSessionId === undefined ? "start" : "resume",
        existingConversation: options.existingConversation ?? false,
        model: options.model ?? null,
        provider: options.provider ?? null,
        terminalLive: options.terminalLive ?? false,
        agentSessionId: options.agentSessionId ?? null,
        socket: server.socketPath,
        writer: { record: () => {}, release: () => {} },
        ...(options.onAgentSessionId === undefined
          ? {}
          : { onAgentSessionId: options.onAgentSessionId }),
        dialogTimeoutMs: 3000,
        readyTimeoutMs: 8000,
        exitGraceMs: 500,
        onStatus: (status) => {
          statuses.push(status.state);
          resolveReady();
        },
        onExit: (reason) => {
          resolveReady();
          resolveExit(reason);
        },
      };
      const driver = new CodexDriver(request);
      drivers.push(driver);
      driver.start();
      return { driver, timeline, ready, exited };
    },
    async close() {
      await Promise.all(drivers.map((driver) => driver.stop().catch(() => undefined)));
      await servers.closeAll();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function processEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function items(timeline: ChatTimeline): ChatItem[] {
  return timeline.snapshot().items;
}

function textOf(timeline: ChatTimeline): string {
  return items(timeline)
    .flatMap((item) => (item.kind === "assistant-message" ? [item.text] : []))
    .join("");
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling the driver's observable state is the point
    if (await predicate()) return;
    // oxlint-disable-next-line no-await-in-loop -- polling one condition at a time is the point
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function journal(path: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as unknown)
    .filter(isRecord);
}

test("a successful catalog without the configured model is not a catalog failure", async () => {
  const h = await harness();
  try {
    const { timeline } = await h.open({ model: "custom-model", provider: "stub" });
    await until(() => timeline.state.modelsStatus === "ready", "the catalog");
    expect(timeline.state.model?.id).toBe("custom-model");
    expect(timeline.state.models.some((model) => model.id === "custom-model")).toBe(false);
    expect(timeline.state.reasoningStatus).toBe("error");
  } finally {
    await h.close();
  }
});

test("reconcileNativeSelection re-reads the thread instead of keeping a stale chat model", async () => {
  const h = await harness();
  try {
    const { driver, timeline } = await h.open({ model: "stub-model", provider: "stub" });
    await until(() => timeline.state.modelsStatus === "ready", "the catalog");
    const catalog = timeline.state.models;
    expect(catalog.length).toBeGreaterThan(1);
    // Chat had been showing another model's levels before the terminal changed the thread's model.
    timeline.setState({
      model: { provider: "stub", id: "stub-two", name: "Stub Two" },
      reasoningLevels: ["low", "high"],
      reasoningStatus: "ready",
    });
    await driver.reconcileNativeSelection();
    expect(timeline.state.model).toMatchObject({ provider: "stub", id: "stub-model" });
    // The catalog is the picker's list, not one row for the thread's model.
    expect(timeline.state.models).toEqual(catalog);
    expect(timeline.state.models.some((model) => model.id === "stub-two")).toBe(true);
    // Levels come from the model the thread reports, not the one chat showed before.
    expect(timeline.state.reasoningLevels).toEqual(["low", "medium", "high"]);
    expect(timeline.state.reasoningStatus).toBe("ready");
  } finally {
    await h.close();
  }
});

test("reconcileNativeSelection keeps the catalog when the thread's model is not in it", async () => {
  const h = await harness();
  try {
    const { driver, timeline } = await h.open({ model: "custom-model", provider: "stub" });
    await until(() => timeline.state.modelsStatus === "ready", "the catalog");
    const catalog = timeline.state.models;
    timeline.setState({
      model: { provider: "stub", id: "stub-model", name: "Stub Model" },
      reasoningLevels: ["low", "medium", "high"],
      reasoningStatus: "ready",
      reasoning: "high",
    });
    await driver.reconcileNativeSelection();
    expect(timeline.state.model).toMatchObject({ provider: "stub", id: "custom-model" });
    expect(timeline.state.models).toEqual(catalog);
    expect(timeline.state.models.length).toBeGreaterThan(1);
    // An unlisted model has no known levels, so the previous model's are not kept.
    expect(timeline.state.reasoningLevels).toEqual([]);
    expect(timeline.state.reasoningStatus).toBe("error");
    expect(timeline.state.reasoning).toBeNull();
  } finally {
    await h.close();
  }
});

test("a successful empty catalog is ready and keeps the configured model", async () => {
  const h = await harness();
  const emptyFile = join(agents.codexHome, "catalog-empty");
  try {
    await mkdir(agents.codexHome, { recursive: true });
    await writeFile(emptyFile, "");
    const { driver, timeline } = await h.open({ model: "custom-model", provider: "stub" });
    await until(() => timeline.state.modelsStatus === "ready", "the empty catalog");
    expect(timeline.state.models).toEqual([]);
    expect(timeline.state.model?.id).toBe("custom-model");
    expect(timeline.state.reasoningStatus).toBe("error");
    await driver.refreshModels();
    expect(timeline.state.modelsStatus).toBe("ready");
    expect(timeline.state.models).toEqual([]);
  } finally {
    await rm(emptyFile, { force: true });
    await h.close();
  }
});

test("concurrent catalog refreshes share one fake server request and later refreshes run again", async () => {
  const h = await harness();
  const journalPath = join(h.root, "server.jsonl");
  vi.stubEnv("FAKE_CODEX_SERVER_LOG", journalPath);
  const requests = async () =>
    (await journal(journalPath)).filter((entry) => entry["action"] === "model/list").length;
  try {
    const { driver, timeline } = await h.open();
    await until(() => timeline.state.modelsStatus === "ready", "the initial catalog");
    const before = await requests();
    await Promise.all([driver.refreshModels(), driver.refreshModels(), driver.refreshModels()]);
    expect(await requests()).toBe(before + 1);
    await mkdir(agents.codexHome, { recursive: true });
    const errorFile = join(agents.codexHome, "catalog-error");
    await writeFile(errorFile, "");
    const failures = await Promise.allSettled([driver.refreshModels(), driver.refreshModels()]);
    expect(failures.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(await requests()).toBe(before + 2);
    expect(timeline.state.modelsStatus).toBe("error");
    await rm(errorFile);
    await driver.refreshModels();
    expect(await requests()).toBe(before + 3);
    expect(timeline.state.modelsStatus).toBe("ready");
  } finally {
    await h.close();
  }
});

test("a confirmed selection refreshes the catalog after a failed refresh", async () => {
  const h = await harness();
  const errorFile = join(agents.codexHome, "catalog-error");
  try {
    const { driver, timeline } = await h.open();
    await until(() => timeline.state.modelsStatus === "ready", "the catalog");
    const original = timeline.state.models;
    await mkdir(agents.codexHome, { recursive: true });
    await writeFile(errorFile, "");
    await expect(driver.refreshModels()).rejects.toThrow("Codex could not load its model list.");
    expect(timeline.state.modelsStatus).toBe("error");
    expect(timeline.state.models).toEqual(original);
    await rm(errorFile, { force: true });
    await driver.prepareSelection(
      { model: { provider: "stub", id: "stub-two" }, level: "high" },
      { forDispatch: false },
    );
    expect(timeline.state.modelsStatus).toBe("ready");
    expect(timeline.state.models.some((model) => model.id === "stub-two")).toBe(true);
  } finally {
    await rm(errorFile, { force: true });
    await h.close();
  }
});

test("Codex correlates an early completion and ignores completions for other turns and threads", async () => {
  const test1 = await harness();
  try {
    const { driver, timeline, ready } = await test1.open();
    await ready;
    const early = driver.send("EARLY_COMPLETION", "prompt");
    expect(await early.outcome).toBeNull();
    expect(await early.boundary).toBe("settled");
    const current = driver.send("SLOW FOREIGN_COMPLETION", "prompt");
    expect(await current.outcome).toBeNull();
    let outcome: string | undefined;
    void current.boundary?.then((value) => (outcome = value));
    await until(() => textOf(timeline).includes("part 0"), "the current streaming turn");
    expect(timeline.state.turn).toBe("working");
    expect(outcome).toBeUndefined();
    await driver.abort();
    expect(await current.boundary).toBe("aborted");
  } finally {
    await test1.close();
  }
});

test(
  "a turn streams text, reports the assigned thread id and settles",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness();
    const journalPath = join(test1.root, "server.jsonl");
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      const reported: string[] = [];
      const { driver, timeline } = await test1.open({
        prompt: "stream please",
        onAgentSessionId: (id) => reported.push(id),
      });
      await until(() => textOf(timeline).includes("the stub answer"), "the streamed answer");
      await until(() => timeline.state.turn === "settled", "the settled turn");

      // The id is the server's (thread/start takes none), and the session row learns it here.
      expect(reported).toHaveLength(1);
      expect(reported[0]).toMatch(/^thr-/);
      expect(timeline.state.model).toMatchObject({ id: "stub-model", provider: "stub" });
      expect(items(timeline).find((item) => item.kind === "user-message")).toMatchObject({
        text: "stream please",
      });
      expect(test1.statuses).toContain("working");
      expect(test1.statuses).toContain("done");
      expect(driver.closed).toBe(false);
    } finally {
      await test1.close();
    }
  },
);

test(
  "a resume rebuilds the transcript and never resends the task prompt",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-resume");
    const journalPath = join(test1.root, "server.jsonl");
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      let threadId = "";
      const first = await test1.open({
        prompt: "do the thing",
        onAgentSessionId: (id) => (threadId = id),
      });
      await until(() => first.timeline.state.turn === "settled", "the first settled turn");
      await first.driver.stop();
      await test1.servers.release("chat", "corral-codex-resume");

      // A second frontend on the same session id and the same candidate prompt.
      const second = await test1.open({ prompt: "do the thing", agentSessionId: threadId });
      await until(() => second.timeline.state.turn !== "idle", "the resumed conversation");
      await until(() => textOf(second.timeline).includes("the stub answer"), "the rebuilt answer");

      // Exactly one user message: the prompt that was already in the conversation (C1's P0).
      const userMessages = items(second.timeline).filter((item) => item.kind === "user-message");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]).toMatchObject({ text: "do the thing" });
      const threads = (await journal(journalPath)).map((entry) => entry["thread"]).filter(isRecord);
      // The journal has one line per saved snapshot; the same turn appears in more than one.
      const turns = new Set(
        threads.flatMap((thread) =>
          Array.isArray(thread["turns"])
            ? thread["turns"].filter(isRecord).map((turn) => turn["id"])
            : [],
        ),
      );
      expect(turns.size).toBe(1);
    } finally {
      await test1.close();
    }
  },
);

test(
  "the launch's model and provider open the thread, not the app-server's default",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-model");
    const journalPath = join(test1.root, "server.jsonl");
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      await test1.open({ model: "stub-alt", provider: "work" });
      await until(async () => {
        const threads = (await journal(journalPath))
          .map((entry) => entry["thread"])
          .filter(isRecord);
        return threads.some((thread) => thread["model"] === "stub-alt");
      }, "the thread to carry the launch's model");
      const thread = (await journal(journalPath)).map((entry) => entry["thread"]).find(isRecord);
      expect(thread).toMatchObject({ model: "stub-alt", modelProvider: "work" });
    } finally {
      await test1.close();
    }
  },
);

test(
  "a thread the terminal started is adopted instead of starting a second one",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-adopt");
    const journalPath = join(test1.root, "server.jsonl");
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      // What a terminal leg leaves behind: a thread in the app-server, before any chat frontend.
      const server = await test1.servers.acquire("terminal", {
        sessionId: "corral-codex-adopt",
        command: FAKE_CODEX,
        cwd: test1.root,
        env: processEnv(),
      });
      expect(server.socketPath).toContain("corral-codex-adopt.sock");
      const terminalThread = await seedThread(server.socketPath, test1.root);
      await test1.servers.release("terminal", "corral-codex-adopt");

      const reported: string[] = [];
      const { timeline } = await test1.open({
        prompt: "continue",
        onAgentSessionId: (id) => reported.push(id),
      });
      await until(() => timeline.state.turn !== "idle", "the adopted conversation");
      expect(reported).toEqual([terminalThread]);
    } finally {
      await test1.close();
    }
  },
);

test(
  "a handoff attach refuses rather than starting a conversation the app-server does not hold",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-attach");
    const journalPath = join(test1.root, "server.jsonl");
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      const { exited } = await test1.open({
        agentSessionId: "thr-not-on-this-server",
        existingConversation: true,
      });
      expect(await exited).toContain("no conversation to attach");
      // Nothing was started: the terminal's conversation is untouched for a retry.
      expect((await journal(journalPath)).filter((entry) => isRecord(entry["thread"]))).toEqual([]);
    } finally {
      await test1.close();
    }
  },
);

test(
  "steer reaches the running turn and interrupt leaves it aborted",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness();
    process.env["FAKE_CODEX_SERVER_LOG"] = join(test1.root, "server.jsonl");
    try {
      const { driver, timeline, ready } = await test1.open();
      await ready;
      driver.send("SLOW turn", "prompt");
      await until(() => timeline.state.turn === "working", "the working turn");
      driver.send("steer this way", "steer");
      await until(
        () =>
          items(timeline).some(
            (item) => item.kind === "user-message" && item.text === "steer this way",
          ),
        "the steered message",
      );
      // A follow-up is declared off: it is refused visibly and is not added as a sent message.
      const refused = driver.send("a follow-up", "follow-up");
      expect(refused.id).toMatch(/^error:send:/);
      expect(await refused.outcome).toBeInstanceOf(Error);
      expect(
        items(timeline).some((item) => item.kind === "user-message" && item.text === "a follow-up"),
      ).toBe(false);

      await driver.abort();
      await until(() => timeline.state.turn === "aborted", "the aborted turn");
      // The text that streamed before the interrupt stayed in the timeline.
      expect(textOf(timeline)).toContain("part 0");
    } finally {
      await test1.close();
    }
  },
);

test(
  "an approval is answered once, and a second frontend cannot answer it again",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-approval");
    const journalPath = join(test1.root, "server.jsonl");
    const decisionsPath = `${journalPath}.decisions`;
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      const writer = await test1.open();
      // The writer's thread exists before the second frontend opens, so it adopts that one: two
      // concurrent starts would race `thread/list` and could open two threads.
      await writer.ready;
      const observer = await test1.open();
      await observer.ready;
      writer.driver.send("APPROVE please", "prompt");
      await until(
        () => items(writer.timeline).some((item) => item.kind === "user-request"),
        "the approval request",
      );

      // The terminal view is a second client of the same app-server and sees the same request.
      await until(
        () => items(observer.timeline).some((item) => item.kind === "user-request"),
        "the approval on the second frontend",
      );
      const writerRequest = items(writer.timeline).find((item) => item.kind === "user-request")!;
      const observerRequest = items(observer.timeline).find(
        (item) => item.kind === "user-request",
      )!;
      // Only what the server offered: the real request carried an object-valued decision too,
      // which has no plain-string form in the contract and is not offered.
      expect(
        writerRequest.kind === "user-request" &&
          writerRequest.options.map((option) => option.value),
      ).toEqual(["accept", "cancel"]);
      writer.driver.respond(writerRequest.id, "accept");
      // The server received exactly the decision it offered.
      await until(async () => {
        const log = await readFile(decisionsPath, "utf8").catch(() => "");
        return (
          log.includes('"decision":"accept"') || log.includes('"result":{"decision":"accept"}')
        );
      }, "the decision the server received");
      await until(
        () => writer.timeline.state.turn === "settled",
        `the approved turn (state ${writer.timeline.state.turn}; items ${JSON.stringify(items(writer.timeline))})`,
      );
      // The first answer wins: the other frontend's item is resolved and answering it is refused.
      await until(() => {
        const item = observer.timeline.item(observerRequest.id);
        return item?.kind === "user-request" && item.status === "answered";
      }, "the resolved request on the second frontend");
      expect(() => observer.driver.respond(observerRequest.id, "decline")).toThrow(
        /not waiting for an answer/,
      );
    } finally {
      await test1.close();
    }
  },
);

test(
  "an untested codex version is a visible refusal, not a frontend",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness();
    process.env["FAKE_CODEX_VERSION"] = "0.165.0";
    resetCodexVersionCache();
    try {
      const { driver, exited } = await test1.open();
      const reason = await Promise.race([
        exited,
        new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), 8000).unref();
        }),
      ]);
      // A driver that accepts an untested version never exits, and that is what this fails on.
      expect(reason, "an untested version was accepted as a chat frontend").not.toBeNull();
      expect(reason).toContain("0.165.0");
      expect(reason).toContain("0.166.0");
      expect(reason).toContain("terminal");
      expect(driver.closed).toBe(true);
    } finally {
      delete process.env["FAKE_CODEX_VERSION"];
      await test1.close();
    }
  },
);

test("a server that dies closes the frontend with its reason", { timeout: 20_000 }, async () => {
  const test1 = await harness("corral-codex-crash");
  process.env["FAKE_CODEX_SERVER_LOG"] = join(test1.root, "server.jsonl");
  try {
    const { driver, ready, exited } = await test1.open();
    await ready;
    driver.send("CRASH now", "prompt");
    expect(await exited).not.toBeNull();
    expect(driver.closed).toBe(true);
  } finally {
    await test1.close();
  }
});

test(
  "requests chat cannot render are refused visibly with no terminal live, and left alone when one is",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-unmapped");
    const journalPath = join(test1.root, "server.jsonl");
    const decisionsPath = `${journalPath}.decisions`;
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      // Chat-only: the fake asks for tool input and extra permissions on `thread/start`; the driver
      // answers both with an error result and a visible line, so nothing waits for an answer.
      const alone = await test1.open();
      await until(async () => {
        const log = await readFile(decisionsPath, "utf8").catch(() => "");
        return (log.match(/unexpectedAnswer/g) ?? []).length >= 2;
      }, "the chat-only refusals");
      const texts = items(alone.timeline)
        .flatMap((item) => (item.kind === "error" ? [item.text] : []))
        .join("\n");
      expect(texts).toMatch(/permissions/);
      expect(texts).toMatch(/answer from you/);
      const refused =
        (await readFile(decisionsPath, "utf8")).match(/unexpectedAnswer/g)?.length ?? 0;
      await alone.driver.stop();

      // Both-live: the terminal's dialog is the answer, and the first answer wins, so a chat driver
      // must not send one of its own.
      const both = await test1.open({ terminalLive: true });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const after = (await readFile(decisionsPath, "utf8")).match(/unexpectedAnswer/g)?.length ?? 0;
      expect(after).toBe(refused);
      expect(items(both.timeline).some((item) => item.kind === "error")).toBe(false);
    } finally {
      await test1.close();
    }
  },
);

test(
  "an approval with no plain-string decision is refused visibly rather than parking the turn",
  { timeout: 20_000 },
  async () => {
    const test1 = await harness("corral-codex-objects");
    const journalPath = join(test1.root, "server.jsonl");
    const decisionsPath = `${journalPath}.decisions`;
    process.env["FAKE_CODEX_SERVER_LOG"] = journalPath;
    try {
      const { driver, timeline, ready } = await test1.open();
      await ready;
      driver.send("OBJECTS please", "prompt");
      await until(
        () =>
          items(timeline).some(
            (item) =>
              item.kind === "error" && item.text.includes("an approval with no plain choice"),
          ),
        "the visible refusal",
      );
      await until(async () => {
        const log = await readFile(decisionsPath, "utf8").catch(() => "");
        return log.includes("unexpectedAnswer");
      }, "the refusal reaching the server");
      await until(() => timeline.state.turn !== "working", "the turn to finish");
      expect(timeline.state.turn).toBe("settled");
    } finally {
      await test1.close();
    }
  },
);

/** A thread created by a "terminal" frontend, through the same fake app-server. */
async function seedThread(socketPath: string, cwd: string): Promise<string> {
  const WebSocket = (await import("ws")).default;
  const socket = new WebSocket(`ws+unix://${socketPath}:/`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  const answer = await new Promise<Record<string, unknown>>((resolve) => {
    socket.on("message", (data: Buffer) => {
      const frame: unknown = JSON.parse(String(data));
      if (isRecord(frame) && frame["id"] === 1) resolve(frame);
    });
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "thread/start",
        params: { cwd },
      }),
    );
  });
  socket.close();
  const thread = recordOf(answer["result"])?.["thread"];
  const id = recordOf(thread)?.["id"];
  return typeof id === "string" ? id : "";
}

/** The one no-op the harness's deferreds start as; a closure here would capture nothing. */
function noop(): void {}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

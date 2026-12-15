import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { isRecord } from "../../test/json.ts";
import { OpenCodeDriver, type OpenCodeDriverRequest } from "./opencode-driver.ts";
import { OpenCodeServers, type OpenCodeServerAddress } from "./opencode-server.ts";
import { ChatTimeline } from "./timeline.ts";

const agents = useFakeAgents();

interface Harness {
  driver: OpenCodeDriver;
  timeline: ChatTimeline;
  statuses: string[];
  exited: Promise<string | null>;
  server: OpenCodeServerAddress;
  servers: OpenCodeServers;
  root: string;
  stop(): Promise<void>;
}

function noop(): void {}

/** A pool on a fresh data directory, one driver on it, and what it reported. */
async function harness(
  options: {
    prompt?: string | null;
    sessionId?: string;
    awaitStatus?: boolean;
    expectedModel?: { provider: string | null; id: string };
    how?: "start" | "resume";
    strictResume?: boolean;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "corral-opencode-"));
  const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000, exitGraceMs: 500 });
  const server = await servers.acquire("chat:test", {
    command: join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode"),
    cwd: root,
    env: processEnv(),
  });
  const timeline = new ChatTimeline({ startAt: 0, hotTailLimit: 500, snapshotTailLimit: 500 });
  const statuses: string[] = [];
  let resolveExit: (reason: string | null) => void = noop;
  const exited = new Promise<string | null>((resolve) => (resolveExit = resolve));
  const sessionId = options.sessionId ?? "ses_driver0000000000000000000";
  const request: OpenCodeDriverRequest = {
    sessionId: "corral-session-1",
    timeline,
    command: "opencode",
    args: [],
    cwd: root,
    env: processEnv(),
    model: null,
    how: options.how ?? "start",
    ...(options.strictResume === undefined ? {} : { strictResume: options.strictResume }),
    prompt: options.prompt ?? null,
    ...(options.expectedModel === undefined ? {} : { expectedModel: options.expectedModel }),
    agentSessionId: sessionId,
    server,
    writer: { record: () => {}, release: () => {} },
    dialogTimeoutMs: 3000,
    readyTimeoutMs: 5000,
    exitGraceMs: 500,
    onStatus: (status) => statuses.push(status.state),
    onExit: (reason) => resolveExit(reason),
  };
  const driver = new OpenCodeDriver(request);
  driver.start();
  if (options.awaitStatus !== false)
    await until(() => statuses.length > 0, "the frontend to report its first state");
  return {
    driver,
    timeline,
    statuses,
    exited,
    server,
    servers,
    root,
    stop: async () => {
      await driver.stop();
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

async function journal(): Promise<Record<string, unknown>[]> {
  const text = await readFile(agents.openCodeLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as unknown)
    .filter(isRecord);
}

async function prompts(): Promise<Record<string, unknown>[]> {
  return (await journal()).filter((entry) => entry["action"] === "prompt");
}

async function modelSwitches(): Promise<Record<string, unknown>[]> {
  // The terminal is another client of the same server; its own switch is journaled with `tui`
  // and is not the driver's, which is what these tests count.
  return (await journal()).filter(
    (entry) => entry["action"] === "model-switch" && entry["tui"] !== true,
  );
}

/** A switch the terminal leg makes through the same API, as the TUI would. */
async function terminalSwitchModel(
  server: OpenCodeServerAddress,
  sessionId: string,
  model: Record<string, unknown>,
): Promise<void> {
  const response = await fetch(`${server.url}/api/session/${sessionId}/model`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
      "content-type": "application/json",
      "x-fake-client": "tui",
    },
    body: JSON.stringify({ model }),
  });
  expect(response.status).toBe(204);
}

/** The model the session reports through `GET /api/session/:id`, variant included. */
async function sessionModel(
  server: OpenCodeServerAddress,
  sessionId: string,
): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(`${server.url}/api/session/${sessionId}`, {
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
    },
  });
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  const data = isRecord(body) && isRecord(body["data"]) ? body["data"] : body;
  const model = isRecord(data) ? data["model"] : undefined;
  return isRecord(model) ? model : undefined;
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling the driver's observable state is the point
    if (await predicate()) return;
    // oxlint-disable-next-line no-await-in-loop -- see above
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${description}`);
}

function items(timeline: ChatTimeline) {
  return timeline.snapshot().items.map((entry) => entry.item);
}

function textOf(timeline: ChatTimeline): string {
  return items(timeline)
    .flatMap((item) => (item.kind === "assistant-message" ? [item.text] : []))
    .join("");
}

function usersOf(timeline: ChatTimeline) {
  return items(timeline).flatMap((item) => (item.kind === "user-message" ? [item] : []));
}

function answersOf(timeline: ChatTimeline) {
  return items(timeline).flatMap((item) => (item.kind === "assistant-message" ? [item] : []));
}

function noticeOf(timeline: ChatTimeline) {
  return items(timeline).find((item) => item.kind === "notice");
}

/** Writes one of the fake's persisted sessions into its data directory before the server starts. */
function seedHistory(sessionId: string, turns: number): void {
  const messages: Record<string, unknown>[] = [];
  for (let turn = 1; turn <= turns; turn += 1) {
    const model =
      turn % 2 === 0
        ? { id: "other-model", providerID: "other" }
        : { id: "stub-model", providerID: "stub" };
    messages.push({
      id: `msg_seeduser${turn}`,
      type: "user",
      text: `question ${turn}`,
      time: { created: turn * 10 },
    });
    messages.push({
      id: `msg_seedassistant${turn}`,
      type: "assistant",
      agent: "build",
      model,
      time: { created: turn * 10 + 1 },
      content: [{ type: "text", text: `answer ${turn}` }],
    });
    messages.push({ id: `msg_seedidle${turn}`, type: "idle", outcome: "succeeded" });
  }
  writeFakeState(
    `${sessionId}.json`,
    JSON.stringify({
      id: sessionId,
      title: "seeded history",
      directory: "/tmp",
      messages,
      permissions: [],
      busy: false,
      outcome: "succeeded",
    }),
  );
}

/** The fake's paging behaviour for the next `/message` requests (see `messageMode` in it). */
function setMessageMode(mode: string): void {
  writeFakeState("message-mode", mode);
}

function writeFakeState(name: string, content: string): void {
  mkdirSync(agents.openCodeState, { recursive: true });
  writeFileSync(join(agents.openCodeState, name), content);
}

async function messagePages(): Promise<Record<string, unknown>[]> {
  return (await journal()).filter((entry) => entry["action"] === "message-list");
}

test("a turn streams text and a tool call into the timeline, with the diff the tool carried", async () => {
  const test1 = await harness();
  try {
    test1.driver.send("stream please", "prompt");
    await until(() => textOf(test1.timeline).includes("Hello world"), "the streamed text");
    await until(
      () =>
        items(test1.timeline).some((item) => item.kind === "tool-call" && item.status === "done"),
      "the finished tool call",
    );
    await until(() => test1.timeline.state.turn === "settled", "the settled turn");

    const tool = items(test1.timeline).find((item) => item.kind === "tool-call");
    expect(tool).toMatchObject({
      name: "edit",
      status: "done",
      output: "edit done",
      diff: {
        path: "src/app.ts",
        text: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
      },
    });
    expect(items(test1.timeline).find((item) => item.kind === "user-message")).toMatchObject({
      text: "stream please",
    });
    expect(test1.statuses).toContain("working");
    expect(test1.statuses).toContain("done");
  } finally {
    await test1.stop();
  }
}, 20_000);

test("an answer that arrives while a turn runs is a steer; a prompt then is refused, visibly", async () => {
  const test1 = await harness();
  try {
    test1.driver.send("hold", "prompt");
    await until(() => test1.timeline.state.turn === "working", "the working turn");
    test1.driver.send("more context", "steer");
    await until(async () => (await prompts()).length === 2, "the steer");
    expect((await prompts())[1]).toMatchObject({ text: "more context", delivery: "steer" });

    test1.driver.send("a second prompt", "prompt");
    await until(
      () =>
        items(test1.timeline).some(
          (item) => item.kind === "error" && item.text.includes("a turn is running"),
        ),
      "the refused prompt",
    );
    // Only the first prompt and the steer reached the server, and the refusal left no user item
    // for a message that never left the driver.
    expect(await prompts()).toHaveLength(2);
    expect(items(test1.timeline).filter((item) => item.kind === "user-message")).toHaveLength(2);

    await test1.driver.abort();
    await until(() => test1.timeline.state.turn === "aborted", "the interrupted turn");
    expect((await journal()).some((entry) => entry["action"] === "interrupt")).toBe(true);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a prepared selection switches the model before its prompt, and the catalog is the offer", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    expect(test1.timeline.state.models).toEqual([
      {
        provider: "stub",
        providerName: "Stub Provider",
        id: "stub-model",
        name: "Stub Model",
        variants: ["balanced", "high", "custom", "Default"],
      },
      {
        provider: "other",
        providerName: "Other Provider",
        id: "other-model",
        name: "Other Model",
        variants: [],
      },
    ]);
    expect(JSON.stringify(test1.timeline.state)).not.toContain("overlay-secret");

    const selection = { model: { provider: "other", id: "other-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    test1.driver.send("stream please", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");

    const entries = await journal();
    const switched = entries.findIndex((entry) => entry["action"] === "model-switch");
    const prompted = entries.findIndex(
      (entry) => entry["action"] === "prompt" && entry["text"] === "stream please",
    );
    expect(switched).toBeGreaterThanOrEqual(0);
    expect(entries[switched]).toMatchObject({
      sessionID: "ses_driver0000000000000000000",
      model: { id: "other-model", providerID: "other" },
    });
    expect(switched).toBeLessThan(prompted);
    expect(test1.timeline.state.model).toMatchObject({ provider: "other", id: "other-model" });
  } finally {
    await test1.stop();
  }
}, 20_000);

test("an empty partial variant offer leaves a named choice unconfirmed without sending", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    await expect(
      test1.driver.prepareSelection(
        {
          model: { provider: "other", id: "other-model" },
          level: null,
          variant: { kind: "named", name: "high" },
        },
        { forDispatch: true },
      ),
    ).rejects.toMatchObject({ name: "ChatVariantUnconfirmedError" });
    expect(await modelSwitches()).toEqual([]);
    expect(await prompts()).toEqual([]);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a malformed live variant list stays unknown rather than rejecting a missing name as removed", async () => {
  writeFakeState("catalog-mode", "malformed-variants");
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    expect(test1.timeline.state.models[0]?.variants).toBeUndefined();
    await expect(
      test1.driver.prepareSelection(
        {
          model: { provider: "stub", id: "stub-model" },
          level: null,
          variant: { kind: "named", name: "balanced" },
        },
        { forDispatch: true },
      ),
    ).rejects.toMatchObject({ name: "ChatVariantUnconfirmedError" });
    expect(await modelSwitches()).toEqual([]);
    expect(await prompts()).toEqual([]);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a startup-only model missing from the live pair refreshes before one explicit prompt", async () => {
  // The metadata/startup list named the model, but the launched server's first live list is still
  // settling and omits it. It appears on the next live read.
  writeFakeState("catalog-mode", "delayed:1");
  const test1 = await harness();
  try {
    await until(() => test1.statuses.length > 0, "the frontend to report its first state");
    expect(test1.timeline.state.models.some((model) => model.id === "other-model")).toBe(false);
    expect(await prompts()).toEqual([]);

    await test1.driver.refreshModels();
    expect(test1.timeline.state.models.some((model) => model.id === "other-model")).toBe(true);

    const selection = { model: { provider: "other", id: "other-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    test1.driver.send("send once", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");
    expect(await prompts()).toHaveLength(1);
  } finally {
    await test1.stop();
  }
});

test("an unconfirmed send refreshes automatically, then a manual refresh and explicit resend sends once", async () => {
  writeFakeState("catalog-mode", "delayed:99");
  const test1 = await harness();
  try {
    await until(() => test1.statuses.length > 0, "the frontend to report its first state");
    const selection = { model: { provider: "other", id: "other-model" }, level: null };
    const receipt = test1.driver.send("too early", "prompt", selection);
    const failure = await receipt.outcome;
    expect(failure?.name).toBe("ChatRefusalError");
    expect(await prompts()).toEqual([]);
    expect(usersOf(test1.timeline)).toHaveLength(0);

    writeFakeState("catalog-mode", "normal");
    await test1.driver.refreshModels();
    expect(test1.timeline.state.models.some((model) => model.id === "other-model")).toBe(true);
    test1.driver.send("send now", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");
    expect(await prompts()).toHaveLength(1);
  } finally {
    await test1.stop();
  }
});

test("a later successful list that omits a known pair marks it stale, not removed", async () => {
  writeFakeState("catalog-mode", "omits-after:2");
  const test1 = await harness();
  try {
    await until(
      () => test1.timeline.state.models.some((model) => model.id === "other-model"),
      "the first complete list",
    );
    await test1.driver.refreshModels();
    expect(
      test1.timeline.state.models.some(
        (model) => model.id === "other-model" && model.stale !== true,
      ),
    ).toBe(true);

    await test1.driver.refreshModels();
    expect(test1.timeline.state.models).toContainEqual(
      expect.objectContaining({ provider: "other", id: "other-model", stale: true }),
    );
    expect(test1.timeline.state.modelsStatus).toBe("ready");
  } finally {
    await test1.stop();
  }
});

test("a failed live refresh keeps previous rows and reports the failure", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length === 2, "the model catalog");
    writeFakeState("catalog-mode", "error");
    await expect(test1.driver.refreshModels()).rejects.toMatchObject({
      name: "ChatUnavailableError",
    });
    expect(test1.timeline.state.models).toHaveLength(2);
    expect(test1.timeline.state.modelsStatus).toBe("error");
  } finally {
    await test1.stop();
  }
});

test("the same model id under another provider is not the selected model", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    await expect(
      test1.driver.prepareSelection(
        { model: { provider: "wrong", id: "other-model" }, level: null },
        { forDispatch: true },
      ),
    ).rejects.toMatchObject({ name: "ChatUnavailableError" });
    expect(await prompts()).toEqual([]);
  } finally {
    await test1.stop();
  }
});

test("a named variant missing from an incomplete live list is refreshed before the prompt", async () => {
  writeFakeState("catalog-mode", "delayed-variants:1");
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    expect(test1.timeline.state.models[0]?.variants).toEqual([]);
    const selection = {
      model: { provider: "stub", id: "stub-model" },
      level: null,
      variant: { kind: "named" as const, name: "high" },
    };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    test1.driver.send("named after refresh", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");
    expect(await prompts()).toHaveLength(1);
    expect(test1.timeline.state.models[0]?.variants).toContain("high");
  } finally {
    await test1.stop();
  }
});

test("a custom variant literally named Default stays named; explicit Default sends no variant", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const model = { provider: "stub", id: "stub-model" };
    const custom = { model, level: null, variant: { kind: "named" as const, name: "Default" } };
    await test1.driver.prepareSelection(custom, { forDispatch: true });
    test1.driver.send("custom default", "prompt", custom);
    await until(() => test1.timeline.state.turn === "settled", "the custom turn");
    expect(test1.timeline.state.variant).toBe("Default");
    expect((await modelSwitches())[0]).toMatchObject({
      model: { id: "stub-model", providerID: "stub", variant: "Default" },
    });

    const reset = { model, level: null, variant: { kind: "default" as const } };
    await test1.driver.prepareSelection(reset, { forDispatch: true });
    test1.driver.send("native default", "prompt", reset);
    await until(async () => (await prompts()).length === 2, "the reset prompt");
    await until(() => test1.timeline.state.turn === "settled", "the reset turn");
    const switches = await modelSwitches();
    const sent = isRecord(switches[1]?.model) ? switches[1].model : undefined;
    expect(sent?.["variant"]).toBeUndefined();
    expect(test1.timeline.state.variant).toBeNull();
  } finally {
    await test1.stop();
  }
});

test("a selection with no offered model never reaches the session and leaves no user item", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const receipt = test1.driver.send("keep these words", "prompt", {
      model: { provider: "stub", id: "missing-model" },
      level: null,
    });
    const failure = await receipt.outcome;
    expect(failure?.name).toBe("ChatRefusalError");
    expect(failure?.message).toContain("The selected model was not confirmed by the running agent");
    await until(
      () =>
        items(test1.timeline).some(
          (item) => item.kind === "error" && item.text.includes("did not switch the model"),
        ),
      "the visible refusal",
    );
    expect(usersOf(test1.timeline)).toHaveLength(0);
    expect(await prompts()).toEqual([]);
    expect(await modelSwitches()).toEqual([]);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a steer keeps the running turn's model and a selection chosen meanwhile does not switch it", async () => {
  const test1 = await harness();
  try {
    test1.driver.send("hold", "prompt");
    await until(() => test1.timeline.state.turn === "working", "the working turn");
    await test1.driver.prepareSelection(
      { model: { provider: "other", id: "other-model" }, level: null },
      { forDispatch: false },
    );
    test1.driver.send("more context", "steer");
    await until(async () => (await prompts()).length === 2, "the steer");

    expect(await modelSwitches()).toEqual([]);
    expect(test1.timeline.state.model).toMatchObject({ provider: "stub", id: "stub-model" });
    expect((await prompts())[1]).toMatchObject({ text: "more context", delivery: "steer" });
    await test1.driver.abort();
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a new conversation starts on its chosen model without a redundant switch", async () => {
  const test1 = await harness({
    prompt: "stream please",
    expectedModel: { provider: "other", id: "other-model" },
  });
  try {
    await until(() => test1.timeline.state.turn === "settled", "the first turn");
    const entries = await journal();
    const created = entries.findIndex((entry) => entry["action"] === "session-create");
    const prompted = entries.findIndex(
      (entry) => entry["action"] === "prompt" && entry["text"] === "stream please",
    );
    expect(entries[created]).toMatchObject({
      model: { id: "other-model", providerID: "other" },
    });
    expect(created).toBeLessThan(prompted);
    // The creation already carries the model, and the prompt's own read confirms it, so no switch
    // is sent for a model the session already has.
    expect(await modelSwitches()).toEqual([]);
    expect(test1.timeline.state.model).toMatchObject({ provider: "other", id: "other-model" });
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a resumed conversation keeps the model its session recorded without a redundant switch", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-opencode-"));
  const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000 });
  const command = join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode");
  const server = await servers.acquire("chat:first", { command, cwd: root, env: processEnv() });
  const sessionId = "ses_resume000000000000000000";
  try {
    const first = new ChatTimeline(0);
    const started = driverOn(server, sessionId, {
      timeline: first,
      expectedModel: { provider: "other", id: "other-model" },
    });
    started.start();
    await until(() => first.state.model !== null, "the created session's model");
    expect(first.state.model).toMatchObject({ provider: "other", id: "other-model" });
    await started.stop();

    const resumedTimeline = new ChatTimeline(0);
    const resumed = driverOn(server, sessionId, { timeline: resumedTimeline, how: "resume" });
    resumed.start();
    await until(() => resumedTimeline.state.model !== null, "the resumed model");
    expect(resumedTimeline.state.model).toMatchObject({ provider: "other", id: "other-model" });
    const selection = { model: { provider: "other", id: "other-model" }, level: null };
    await resumed.prepareSelection(selection, { forDispatch: true });
    resumed.send("after resume", "prompt", selection);
    await until(() => resumedTimeline.state.turn === "settled", "the resumed turn");
    expect((await prompts())[0]).toMatchObject({ text: "after resume" });
    expect(await modelSwitches()).toEqual([]);
    await resumed.stop();
  } finally {
    await servers.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("a prompt on the model the session already has keeps the terminal's variant", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const sessionId = "ses_driver0000000000000000000";
    // The terminal picks a variant of the same model; a switch for an equal id+provider would
    // replace the ref and drop it.
    await terminalSwitchModel(test1.server, sessionId, {
      id: "stub-model",
      providerID: "stub",
      variant: "high",
    });
    const selection = { model: { provider: "stub", id: "stub-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    test1.driver.send("stream please", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");

    expect(await prompts()).toHaveLength(1);
    expect(await modelSwitches()).toEqual([]);
    expect(test1.timeline.state.variant).toBe("high");
    expect(await sessionModel(test1.server, sessionId)).toMatchObject({
      id: "stub-model",
      providerID: "stub",
      variant: "high",
    });
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a named variant is applied on the same model and an explicit Default removes it", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const sessionId = "ses_driver0000000000000000000";
    const model = { provider: "stub", id: "stub-model" };

    const named = { model, level: null, variant: { kind: "named" as const, name: "high" } };
    await test1.driver.prepareSelection(named, { forDispatch: true });
    test1.driver.send("named variant", "prompt", named);
    await until(() => test1.timeline.state.turn === "settled", "the named-variant turn");
    expect(await modelSwitches()).toMatchObject([
      { model: { id: "stub-model", providerID: "stub", variant: "high" } },
    ]);
    expect(test1.timeline.state.variant).toBe("high");

    const reset = { model, level: null, variant: { kind: "default" as const } };
    await test1.driver.prepareSelection(reset, { forDispatch: true });
    test1.driver.send("native default", "prompt", reset);
    await until(
      () =>
        test1.timeline.state.turn === "settled" &&
        items(test1.timeline).some(
          (item) => item.kind === "user-message" && item.text === "native default",
        ),
      "the default turn",
    );
    const switches = await modelSwitches();
    expect(switches).toHaveLength(2);
    expect(isRecord(switches[1]?.model) ? switches[1].model["variant"] : "named").toBeUndefined();
    expect(test1.timeline.state.variant).toBeNull();
    expect(await sessionModel(test1.server, sessionId)).toMatchObject({
      id: "stub-model",
      providerID: "stub",
    });
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a named variant the model does not offer is refused before the prompt", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const selection = {
      model: { provider: "stub", id: "stub-model" },
      level: null,
      variant: { kind: "named" as const, name: "not-offered" },
    };
    await expect(test1.driver.prepareSelection(selection, { forDispatch: true })).rejects.toThrow(
      "opencode has not confirmed this model's variants",
    );
    expect(await prompts()).toEqual([]);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a model the terminal moved is corrected to the chat's choice before the prompt", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const sessionId = "ses_driver0000000000000000000";
    await terminalSwitchModel(test1.server, sessionId, {
      id: "other-model",
      providerID: "other",
      variant: "high",
    });

    const selection = { model: { provider: "stub", id: "stub-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    test1.driver.send("stream please", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");

    const entries = await journal();
    const switched = entries.findIndex(
      (entry) => entry["action"] === "model-switch" && entry["tui"] !== true,
    );
    const prompted = entries.findIndex(
      (entry) => entry["action"] === "prompt" && entry["text"] === "stream please",
    );
    expect(switched).toBeGreaterThanOrEqual(0);
    expect(entries[switched]).toMatchObject({ model: { id: "stub-model", providerID: "stub" } });
    expect(switched).toBeLessThan(prompted);
    const switchedModel = isRecord(entries[switched]?.["model"]) ? entries[switched]["model"] : {};
    expect(switchedModel["variant"]).toBeUndefined();
    const corrected = await sessionModel(test1.server, sessionId);
    expect(corrected).toMatchObject({ id: "stub-model", providerID: "stub" });
    expect(corrected?.["variant"]).toBeUndefined();
  } finally {
    await test1.stop();
  }
}, 20_000);

test("choosing another model switches to it without carrying the session model's variant", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const sessionId = "ses_driver0000000000000000000";
    await terminalSwitchModel(test1.server, sessionId, {
      id: "stub-model",
      providerID: "stub",
      variant: "high",
    });

    const selection = { model: { provider: "other", id: "other-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    test1.driver.send("stream please", "prompt", selection);
    await until(() => test1.timeline.state.turn === "settled", "the turn");

    const switches = await modelSwitches();
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({ model: { id: "other-model", providerID: "other" } });
    const switchedModel = isRecord(switches[0]) ? switches[0]["model"] : undefined;
    expect(isRecord(switchedModel) ? switchedModel["variant"] : undefined).toBeUndefined();
    const chosen = await sessionModel(test1.server, sessionId);
    expect(chosen).toMatchObject({ id: "other-model", providerID: "other" });
    expect(chosen?.["variant"]).toBeUndefined();
    expect(test1.timeline.state.model).toMatchObject({ provider: "other", id: "other-model" });
    expect((await prompts())[0]).toMatchObject({ text: "stream please" });
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a session whose model cannot be read refuses the prompt and keeps the words", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const selection = { model: { provider: "stub", id: "stub-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    writeFakeState("session-read-mode", "fail");

    const receipt = test1.driver.send("keep these words", "prompt", selection);
    const failure = await receipt.outcome;
    expect(failure?.name).toBe("ChatRefusalError");
    expect(failure?.message).toContain("could not confirm the session's model");
    await until(
      () =>
        items(test1.timeline).some(
          (item) => item.kind === "error" && item.text.includes("did not switch the model"),
        ),
      "the visible refusal",
    );
    expect(usersOf(test1.timeline)).toHaveLength(0);
    expect(await prompts()).toEqual([]);
    expect(await modelSwitches()).toEqual([]);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a refused switch refuses the prompt and keeps the words", async () => {
  const test1 = await harness();
  try {
    await until(() => test1.timeline.state.models.length > 0, "the model catalog");
    const selection = { model: { provider: "other", id: "other-model" }, level: null };
    await test1.driver.prepareSelection(selection, { forDispatch: true });
    writeFakeState("model-switch-mode", "fail");

    const receipt = test1.driver.send("keep these words", "prompt", selection);
    const failure = await receipt.outcome;
    expect(failure?.name).toBe("ChatRefusalError");
    expect(failure?.message).toContain("the model was refused");
    await until(
      () =>
        items(test1.timeline).some(
          (item) => item.kind === "error" && item.text.includes("did not switch the model"),
        ),
      "the visible refusal",
    );
    expect(usersOf(test1.timeline)).toHaveLength(0);
    expect(await prompts()).toEqual([]);
    expect(await modelSwitches()).toEqual([
      expect.objectContaining({
        model: { id: "other-model", providerID: "other" },
        mode: "fail",
      }),
    ]);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("a permission request is answered from chat once, and reaches the server as its decision", async () => {
  const test1 = await harness();
  try {
    test1.driver.send("ask", "prompt");
    await until(
      () =>
        items(test1.timeline).some(
          (item) => item.kind === "user-request" && item.status === "pending",
        ),
      "the permission request",
    );
    const request = items(test1.timeline).find((item) => item.kind === "user-request");
    expect(request).toMatchObject({
      request: "select",
      title: "Allow editing src/app.ts?",
      body: "src/app.ts",
      options: [
        { value: "once", label: "Allow once" },
        expect.objectContaining({ value: "always" }),
        { value: "reject", label: "Reject" },
      ],
      status: "pending",
    });
    await until(() => (test1.statuses.at(-1) ?? "") === "blocked", "the blocked status");

    test1.driver.respond(request!.id, "once");
    await until(() => test1.timeline.state.turn === "settled", "the settled turn");
    expect(test1.timeline.item(request!.id)).toMatchObject({
      status: "answered",
      answer: "once",
    });
    const reply = (await journal()).find((entry) => entry["action"] === "permission-reply");
    expect(reply).toMatchObject({ decision: "once" });
    expect(test1.statuses).toContain("working");
  } finally {
    await test1.stop();
  }
}, 20_000);

test("an answer from the terminal frontend resolves the same request once, without a chat reply", async () => {
  const test1 = await harness();
  try {
    test1.driver.send("ask", "prompt");
    await until(
      () =>
        items(test1.timeline).some(
          (item) => item.kind === "user-request" && item.status === "pending",
        ),
      "the permission request",
    );
    const request = items(test1.timeline).find((item) => item.kind === "user-request");
    const requestId = request!.id.replace(/^permission:/, "");
    // The other frontend answers through the same API; the driver only sees the event.
    const response = await fetch(
      `${test1.server.url}/api/session/ses_driver0000000000000000000/permission/${requestId}/reply`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${test1.server.password}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "always" }),
      },
    );
    expect(response.status).toBe(204);
    await until(() => {
      const item = test1.timeline.item(request!.id);
      return item?.kind === "user-request" && item.status === "answered";
    }, "the answered request");
    await until(() => test1.timeline.state.turn === "settled", "the settled turn");
    // Chat sent no reply of its own: the journal has exactly the terminal's decision.
    const replies = (await journal()).filter((entry) => entry["action"] === "permission-reply");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ decision: "always" });
  } finally {
    await test1.stop();
  }
}, 20_000);

test(
  "a stopped frontend rebuilds the same transcript from the server's messages",
  { timeout: 20_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "corral-opencode-"));
    const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000 });
    const command = join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode");
    const server = await servers.acquire("chat:first", { command, cwd: root, env: processEnv() });
    const first = new ChatTimeline(0);
    const driver = new OpenCodeDriver({
      sessionId: "corral-session-1",
      timeline: first,
      command: "opencode",
      args: [],
      cwd: root,
      env: processEnv(),
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: "ses_rebuild000000000000000000",
      server,
      writer: { record: () => {}, release: () => {} },
      dialogTimeoutMs: 3000,
      readyTimeoutMs: 5000,
      exitGraceMs: 500,
      onStatus: () => {},
      onExit: () => {},
    });
    try {
      driver.start();
      await until(
        async () => (await journal()).some((entry) => entry["action"] === "session-create"),
        "the session the driver creates",
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      driver.send("stream", "prompt");
      await until(() => first.state.turn === "settled", "the first turn");
      await driver.stop();

      const second = new ChatTimeline(0);
      const rebuilt = new OpenCodeDriver({
        sessionId: "corral-session-1",
        timeline: second,
        command: "opencode",
        args: [],
        cwd: root,
        env: processEnv(),
        model: null,
        how: "start",
        prompt: null,
        agentSessionId: "ses_rebuild000000000000000000",
        server,
        writer: { record: () => {}, release: () => {} },
        dialogTimeoutMs: 3000,
        readyTimeoutMs: 5000,
        exitGraceMs: 500,
        onStatus: () => {},
        onExit: () => {},
      });
      rebuilt.start();
      await until(() => second.state.turn === "settled", "the rebuilt transcript");
      // The rebuilt text is exact: no duplicated replay, no lost delta at a boundary.
      expect(textOf(second)).toBe("Hello world");
      expect(
        items(second).find((item) => item.kind === "tool-call" && item.status === "done"),
      ).toMatchObject({ name: "edit", diff: { path: "src/app.ts" } });
      expect(items(second).find((item) => item.kind === "user-message")).toMatchObject({
        text: "stream",
      });
      // The rebuild did not duplicate what the stream had already produced.
      expect(items(second).filter((item) => item.kind === "assistant-message")).toHaveLength(1);
      await rebuilt.stop();
    } finally {
      await servers.closeAll();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "history is complete below, at and above the native page size, newest last",
  { timeout: 60_000 },
  async () => {
    /* oxlint-disable no-await-in-loop -- one native history read per size, then its reconnect */
    for (const count of [199, 200, 201]) {
      const root = await mkdtemp(join(tmpdir(), "corral-opencode-pages-"));
      const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000 });
      const command = join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode");
      const server = await servers.acquire("chat:pages", {
        command,
        cwd: root,
        env: processEnv(),
      });
      const sessionId = `ses_pages${count}000000000000000`;
      const first = new ChatTimeline(0);
      const driver = new OpenCodeDriver({
        sessionId: "corral-pages",
        timeline: first,
        command: "opencode",
        args: [],
        cwd: root,
        env: processEnv(),
        model: null,
        how: "start",
        prompt: null,
        agentSessionId: sessionId,
        server,
        writer: { record: () => {}, release: () => {} },
        dialogTimeoutMs: 3000,
        readyTimeoutMs: 5000,
        exitGraceMs: 500,
        onStatus: () => {},
        onExit: () => {},
      });
      try {
        driver.start();
        await driver.whenReady();
        await seedMessages(server, sessionId, count);
        await driver.stop();

        const rebuilt = new ChatTimeline({
          startAt: 0,
          hotTailLimit: 500,
          snapshotTailLimit: 500,
        });
        const statuses: string[] = [];
        const second = driverOn(server, sessionId, { timeline: rebuilt, statuses });
        second.start();
        await second.whenReady();
        await until(() => statuses.length > 0, `the rebuilt ${count}-message transcript`);
        const users = items(rebuilt)
          .filter((item) => item.kind === "user-message")
          .map((item) => item.text);
        expect(users, `${count} messages`).toEqual(
          Array.from({ length: count }, (_, index) => `user ${index}`),
        );
        await second.stop();

        // A second attach after the first stopped is the reconnect path: the cursor contract has
        // to rebuild the newest page again, not resume from the middle of the previous read.
        const reconnected = new ChatTimeline(0);
        const third = driverOn(server, sessionId, { timeline: reconnected });
        third.start();
        await third.whenReady();
        expect(
          items(reconnected)
            .filter((item) => item.kind === "user-message")
            .map((item) => item.text)
            .at(-1),
        ).toBe(`user ${count - 1}`);
        await third.stop();
      } finally {
        await servers.closeAll();
        await rm(root, { recursive: true, force: true });
      }
    }
    /* oxlint-enable no-await-in-loop */
  },
);

test(
  "a failed history page is marked incomplete instead of being shown as the whole transcript",
  { timeout: 30_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "corral-opencode-page-fail-"));
    const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000 });
    const command = join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode");
    const server = await servers.acquire("chat:page-fail", {
      command,
      cwd: root,
      env: processEnv(),
    });
    const sessionId = "ses_pagefail0000000000000000";
    const first = new ChatTimeline(0);
    const driver = new OpenCodeDriver({
      sessionId: "corral-page-fail",
      timeline: first,
      command: "opencode",
      args: [],
      cwd: root,
      env: processEnv(),
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: sessionId,
      server,
      writer: { record: () => {}, release: () => {} },
      dialogTimeoutMs: 3000,
      readyTimeoutMs: 5000,
      exitGraceMs: 500,
      onStatus: () => {},
      onExit: () => {},
    });
    try {
      driver.start();
      await driver.whenReady();
      await seedMessages(server, sessionId, 201);
      await driver.stop();

      writeFakeState("message-page-fail", "");

      const rebuilt = new ChatTimeline(0);
      const second = driverOn(server, sessionId, { timeline: rebuilt });
      second.start();
      await expect(second.whenReady()).rejects.toThrow("could not be read");
      // A failed page ends hydration instead of presenting the first page as the transcript.
      expect(items(rebuilt).filter((item) => item.kind === "user-message")).toHaveLength(0);
      await second.stop();
    } finally {
      await servers.closeAll();
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function seedMessages(
  server: { url: string; password: string },
  sessionId: string,
  count: number,
): Promise<void> {
  const messages = Array.from({ length: count }, (_, index) => ({
    id: `msg_seed${String(index).padStart(6, "0")}`,
    type: "user",
    text: `user ${index}`,
    time: { created: index },
  }));
  const response = await fetch(
    `${server.url}/api/session/${encodeURIComponent(sessionId)}/fake-seed-messages`,
    {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
        "content-type": "application/json",
        "x-fake-client": "tui",
      },
      body: JSON.stringify({ messages }),
    },
  );
  expect(response.status).toBe(204);
  await response.body?.cancel();
}

test("a server that dies is reported as an exit with the reason, not as silence", async () => {
  const test1 = await harness();
  try {
    await until(
      async () => (await journal()).some((entry) => entry["action"] === "session-create"),
      "the session",
    );
    const pid = (await journal()).find((entry) => entry["action"] === "listen")?.["pid"];
    expect(typeof pid).toBe("number");
    if (typeof pid !== "number") throw new Error("the fake server did not journal its pid");
    process.kill(pid, "SIGKILL");
    const reason = await test1.exited;
    expect(reason).toEqual(expect.stringContaining("opencode"));
  } finally {
    await test1.stop();
  }
}, 20_000);

/** A driver on an existing pool server, for the tests that start a second frontend. */
function driverOn(
  server: { url: string; password: string },
  sessionId: string,
  options: {
    prompt?: string | null;
    timeline: ChatTimeline;
    statuses?: string[];
    expectedModel?: { provider: string | null; id: string };
    how?: "start" | "resume";
  },
): OpenCodeDriver {
  return new OpenCodeDriver({
    sessionId: "corral-session-2",
    timeline: options.timeline,
    command: "opencode",
    args: [],
    cwd: "/tmp",
    env: processEnv(),
    model: null,
    how: options.how ?? "start",
    prompt: options.prompt ?? null,
    ...(options.expectedModel === undefined ? {} : { expectedModel: options.expectedModel }),
    agentSessionId: sessionId,
    server,
    writer: { record: () => {}, release: () => {} },
    dialogTimeoutMs: 3000,
    readyTimeoutMs: 5000,
    exitGraceMs: 500,
    onStatus: (status) => options.statuses?.push(status.state),
    onExit: () => {},
  });
}

test("a second frontend on a session that already has a user message sends no prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-opencode-"));
  const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000 });
  const command = join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode");
  const server = await servers.acquire("chat:first", { command, cwd: root, env: processEnv() });
  const sessionId = "ses_prompt0000000000000000000";
  const first = new ChatTimeline(0);
  const driver = driverOn(server, sessionId, { prompt: "stream please", timeline: first });
  try {
    driver.start();
    await until(() => first.state.turn === "settled", "the first turn");
    expect(await prompts()).toHaveLength(1);
    await driver.stop();

    const second = new ChatTimeline(0);
    const restarted = driverOn(server, sessionId, { prompt: "stream please", timeline: second });
    restarted.start();
    await until(() => second.state.turn === "settled", "the rebuilt turn");
    expect(await prompts()).toHaveLength(1);
    expect(items(second).filter((item) => item.kind === "user-message")).toHaveLength(1);
    await restarted.stop();
  } finally {
    await servers.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("a delta that repeats the previous tail is text, not a replay", async () => {
  const test1 = await harness();
  try {
    test1.driver.send("split", "prompt");
    await until(() => test1.timeline.state.turn === "settled", "the split turn");
    expect(textOf(test1.timeline)).toBe("coffee");

    test1.driver.send("haha", "prompt");
    await until(
      () => textOf(test1.timeline).endsWith("haha") && test1.timeline.state.turn === "settled",
      "the repeated-tail turn",
    );
    expect(textOf(test1.timeline)).toBe("coffeehaha");
  } finally {
    await test1.stop();
  }
}, 20_000);

function tuiPost(server: OpenCodeServerAddress, sessionId: string) {
  return async (path: string, body?: unknown) => {
    const response = await fetch(`${server.url}/api/session/${sessionId}/${path}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
        "content-type": "application/json",
        "x-fake-client": "tui",
      },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
  };
}

test("a live answer ending after SSE reconnect gets its receipt time", async () => {
  const sessionId = "ses_liveanswer0000000000000";
  const instance = await harness({ sessionId });
  const { driver, timeline, server } = instance;
  const post = tuiPost(server, sessionId);
  try {
    driver.send("ask", "prompt");
    await until(
      () => items(timeline).some((item) => item.kind === "user-request"),
      "the permission request",
    );
    const partial = answersOf(timeline)[0]!;
    const reports = instance.statuses.length;
    await post("fake-disconnect-events");
    await post("fake-seed-messages", {
      messages: [
        {
          id: partial.id.replace(/^text:|:0$/g, ""),
          type: "assistant",
          content: [{ type: "text", text: partial.text }],
        },
      ],
    });
    await post("fake-reconnect-events");
    await until(() => instance.statuses.length > reports, "the running session to reconnect");
    expect(answersOf(timeline)[0]).toEqual(partial);
    await post("permission/per_1/reply", { decision: "once" });
    await until(() => timeline.state.turn === "settled", "the live completion");
    expect(answersOf(timeline)).toMatchObject([
      {
        text: "I need to edit a file. Edited the file.",
        receivedAt: expect.any(Number),
      },
    ]);
  } finally {
    await instance.stop();
  }
}, 20_000);

test("reconnecting the same driver keeps local clocks and recovers missed messages", async () => {
  const sessionId = "ses_reconnect000000000000000";
  const instance = await harness({ sessionId });
  const { driver, timeline, server } = instance;
  const post = tuiPost(server, sessionId);
  try {
    driver.send("local", "prompt", undefined, undefined, 1234);
    await until(() => timeline.state.turn === "settled", "the local turn");
    const [user] = usersOf(timeline);
    const [answer] = answersOf(timeline);
    expect(user).toMatchObject({ acceptedAt: 1234, turn: { outcome: "settled" } });
    expect(answer?.receivedAt).toEqual(expect.any(Number));
    driver.send("hold", "prompt");
    await until(() => textOf(timeline).includes("holding"), "the second turn");
    const startedAt = timeline.state.turnStartedAt;
    expect(startedAt).toEqual(expect.any(Number));
    const reports = instance.statuses.length;
    await post("fake-disconnect-events");
    await post("fake-reconnect-events");
    await until(() => instance.statuses.length > reports, "the running session to reconnect");
    expect(timeline.state).toMatchObject({ turn: "working", turnStartedAt: startedAt });
    await driver.abort();
    await until(() => timeline.state.turn === "aborted", "the live interruption");
    expect(usersOf(timeline)[1]?.turn).toEqual({
      startedAt,
      endedAt: expect.any(Number),
      outcome: "aborted",
    });
    await post("fake-disconnect-events");
    await post("prompt", { id: "msg_missed0000000000000000", text: "missed" });
    await post("fake-reconnect-events");
    await until(() => textOf(timeline).includes("echo: missed"), "the missed answer");
    expect(usersOf(timeline)[0]).toEqual(user);
    expect(answersOf(timeline)[0]).toEqual(answer);
    expect(answersOf(timeline).at(-1)).not.toHaveProperty("receivedAt");
  } finally {
    await instance.stop();
  }
}, 20_000);

test("a prompt the other frontend types appears as its user message, with the id a rebuild uses", async () => {
  const test1 = await harness();
  try {
    const messageId = "msg_external0000000000000000";
    const response = await fetch(
      `${test1.server.url}/api/session/ses_driver0000000000000000000/prompt`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${test1.server.password}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: messageId, text: "from the terminal" }),
      },
    );
    expect(response.ok).toBe(true);

    // The live stream must carry the user item, not only the tool call and the answer.
    await until(() => {
      const item = test1.timeline.item(`user:${messageId}`);
      return item?.kind === "user-message" && item.text === "from the terminal";
    }, "the user message from the other client");
    await until(() => test1.timeline.state.turn === "settled", "the external turn");

    // A rebuild reads the same id from `/message`, so it replaces the live item rather than
    // adding a second one.
    await test1.driver.stop();
    const rebuilt = new ChatTimeline(0);
    const second = driverOn(test1.server, "ses_driver0000000000000000000", { timeline: rebuilt });
    second.start();
    await until(() => rebuilt.state.turn === "settled", "the rebuilt transcript");
    expect(
      items(rebuilt)
        .filter((item) => item.kind === "user-message")
        .map((item) => [item.id, item.text]),
    ).toEqual([[`user:${messageId}`, "from the terminal"]]);
    await second.stop();
  } finally {
    await test1.stop();
  }
}, 20_000);

test(
  "a long history is read page by page, in order, with every answer's model",
  { timeout: 20_000 },
  async () => {
    const sessionId = "ses_history000000000000000000";
    seedHistory(sessionId, 150);
    const test1 = await harness({ sessionId });
    try {
      await until(
        () => answersOf(test1.timeline).length === 150 && test1.timeline.state.turn === "settled",
        "the whole seeded history",
      );
      expect(usersOf(test1.timeline).map((item) => item.text)).toEqual(
        Array.from({ length: 150 }, (_, index) => `question ${index + 1}`),
      );
      const answers = answersOf(test1.timeline);
      expect(answers.map((item) => item.text)).toEqual(
        Array.from({ length: 150 }, (_, index) => `answer ${index + 1}`),
      );
      // The model is the one each answer names in the transcript, not the session's latest one.
      expect(answers[0]).toMatchObject({
        text: "answer 1",
        model: { provider: "stub", id: "stub-model" },
      });
      expect(answers[1]).toMatchObject({
        text: "answer 2",
        model: { provider: "other", id: "other-model" },
      });
      expect(answers.at(-1)).toMatchObject({
        text: "answer 150",
        model: { provider: "other", id: "other-model" },
      });
      expect(test1.timeline.state.model).toEqual({
        provider: "other",
        id: "other-model",
        name: "other-model",
      });
      const ids = items(test1.timeline).map((item) => item.id);
      expect(new Set(ids).size).toBe(ids.length);

      const pages = await messagePages();
      expect(pages.length).toBeGreaterThan(1);
      expect(pages[0]).toMatchObject({
        mode: "paged",
        limit: 200,
        order: "desc",
        cursor: null,
      });
      expect(pages[1]?.["cursor"]).toEqual(expect.any(String));
      // Only the first page names an order; a cursor already carries it.
      expect(pages[1]?.["order"]).toBeNull();
      expect(noticeOf(test1.timeline)).toBeUndefined();
    } finally {
      await test1.stop();
    }
  },
);

test(
  "a cursor that repeats ends the walk and shows that earlier messages are missing",
  { timeout: 20_000 },
  async () => {
    const sessionId = "ses_repeat0000000000000000000";
    seedHistory(sessionId, 150);
    setMessageMode("repeat-cursor");
    const test1 = await harness({ sessionId });
    try {
      await until(() => noticeOf(test1.timeline) !== undefined, "the truncation notice");
      expect(noticeOf(test1.timeline)?.text).toContain("Earlier messages were not loaded");
      // What was read is the newest page: the current turn survives, older turns do not.
      expect(usersOf(test1.timeline).at(-1)?.text).toBe("question 150");
      expect(answersOf(test1.timeline).at(-1)?.text).toBe("answer 150");
      expect(answersOf(test1.timeline).length).toBeLessThan(150);
      expect(await messagePages()).toHaveLength(2);
      expect(test1.timeline.state.turn).toBe("settled");
    } finally {
      await test1.stop();
    }
  },
);

test(
  "the page cap stops an endless cursor and marks the transcript as partial",
  { timeout: 20_000 },
  async () => {
    const sessionId = "ses_endless000000000000000000";
    seedHistory(sessionId, 0);
    setMessageMode("endless");
    const test1 = await harness({ sessionId });
    try {
      await until(() => noticeOf(test1.timeline) !== undefined, "the cap notice");
      expect(noticeOf(test1.timeline)?.text).toContain("Earlier messages were not loaded");
      expect(answersOf(test1.timeline)).toHaveLength(100);
      expect(await messagePages()).toHaveLength(100);
    } finally {
      await test1.stop();
    }
  },
);

test("a short history with no next cursor is loaded as it is", async () => {
  const sessionId = "ses_short00000000000000000000";
  seedHistory(sessionId, 2);
  setMessageMode("no-next");
  const test1 = await harness({ sessionId });
  try {
    await until(
      () => answersOf(test1.timeline).length === 2 && test1.timeline.state.turn === "settled",
      "the short history",
    );
    expect(usersOf(test1.timeline).map((item) => item.text)).toEqual(["question 1", "question 2"]);
    expect(answersOf(test1.timeline).map((item) => item.text)).toEqual(["answer 1", "answer 2"]);
    expect(answersOf(test1.timeline)[1]).toMatchObject({
      model: { provider: "other", id: "other-model" },
    });
    expect(noticeOf(test1.timeline)).toBeUndefined();
    expect(await messagePages()).toHaveLength(1);
  } finally {
    await test1.stop();
  }
}, 20_000);

test(
  "a server that ignores limit still returns the whole history in one answer",
  { timeout: 20_000 },
  async () => {
    const sessionId = "ses_ignore0000000000000000000";
    seedHistory(sessionId, 150);
    setMessageMode("ignore-limit");
    const test1 = await harness({ sessionId });
    try {
      await until(
        () => answersOf(test1.timeline).length === 150 && test1.timeline.state.turn === "settled",
        "the whole history",
      );
      expect(usersOf(test1.timeline)).toHaveLength(150);
      expect(usersOf(test1.timeline).at(-1)?.text).toBe("question 150");
      expect(answersOf(test1.timeline).at(-1)?.text).toBe("answer 150");
      expect(answersOf(test1.timeline)[1]).toMatchObject({
        model: { provider: "other", id: "other-model" },
      });
      expect(noticeOf(test1.timeline)).toBeUndefined();
      expect(await messagePages()).toHaveLength(1);
    } finally {
      await test1.stop();
    }
  },
);

test("live deltas after a rebuilt history append once, after the hydrated answers", async () => {
  const sessionId = "ses_live00000000000000000000";
  seedHistory(sessionId, 2);
  const test1 = await harness({ sessionId });
  try {
    await until(
      () => answersOf(test1.timeline).length === 2 && test1.timeline.state.turn === "settled",
      "the hydrated history",
    );
    test1.driver.send("split", "prompt");
    await until(
      () =>
        answersOf(test1.timeline).at(-1)?.text === "coffee" &&
        test1.timeline.state.turn === "settled",
      "the live answer",
    );
    expect(answersOf(test1.timeline).map((item) => item.text)).toEqual([
      "answer 1",
      "answer 2",
      "coffee",
    ]);
    expect(usersOf(test1.timeline).at(-1)?.text).toBe("split");
    const ids = items(test1.timeline).map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  } finally {
    await test1.stop();
  }
}, 20_000);

test("one session's stream never carries another session's text", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-opencode-"));
  const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000 });
  const command = join(import.meta.dirname, "../..", "test", "fake-agents", "bin", "opencode");
  const server = await servers.acquire("chat:shared", { command, cwd: root, env: processEnv() });
  const timelineA = new ChatTimeline(0);
  const timelineB = new ChatTimeline(0);
  const a = driverOn(server, "ses_cross00000000000000000000", { timeline: timelineA });
  const b = driverOn(server, "ses_cross11111111111111111111", { timeline: timelineB });
  try {
    a.start();
    b.start();
    await until(
      async () =>
        (await journal()).filter((entry) => entry["action"] === "session-create").length === 2,
      "both sessions created",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    a.send("alpha", "prompt");
    b.send("beta", "prompt");
    await until(
      () => textOf(timelineA).includes("echo: alpha") && textOf(timelineB).includes("echo: beta"),
      "both turns",
    );
    expect(textOf(timelineA)).not.toContain("beta");
    expect(textOf(timelineB)).not.toContain("alpha");
  } finally {
    await a.stop();
    await b.stop();
    await servers.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("forwards an image and a file as OpenCode's native data-URL file parts", async () => {
  const h = await harness();
  const imagePath = join(h.root, "shot.png");
  const filePath = join(h.root, "notes.txt");
  writeFileSync(imagePath, "png-bytes");
  writeFileSync(filePath, "hello");
  try {
    const receipt = h.driver.send("look", "prompt", null, [
      {
        id: "att-image",
        mimeType: "image/png",
        filename: "shot.png",
        byteSize: 9,
        storagePath: imagePath,
      },
      {
        id: "att-file",
        mimeType: "text/plain",
        filename: "notes.txt",
        byteSize: 5,
        storagePath: filePath,
      },
    ]);
    expect(receipt.id).toBeDefined();
    await until(async () => (await prompts()).length === 1, "the prompt");
    const [prompt] = await prompts();
    expect(prompt).toMatchObject({
      text: "look",
      files: [
        {
          uri: `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`,
          name: "shot.png",
        },
        {
          uri: `data:text/plain;base64,${Buffer.from("hello").toString("base64")}`,
          name: "notes.txt",
        },
      ],
    });
    const user = h.timeline.snapshot().items.find(({ item }) => item.kind === "user-message");
    expect(user?.item).toMatchObject({
      kind: "user-message",
      attachments: [
        { id: "att-image", mimeType: "image/png", filename: "shot.png", byteSize: 9 },
        { id: "att-file", mimeType: "text/plain", filename: "notes.txt", byteSize: 5 },
      ],
    });
  } finally {
    await h.stop();
  }
});

test("strict resume of a missing session is native-not-found and creates no session", async () => {
  const test1 = await harness({
    sessionId: "ses_missing00000000000000",
    how: "resume",
    strictResume: true,
    awaitStatus: false,
  });
  try {
    await expect(test1.driver.whenReady()).rejects.toMatchObject({
      name: "ChatNativeSessionNotFoundError",
    });
    const creates = (await journal()).filter((entry) => entry["action"] === "session-create");
    expect(creates).toEqual([]);
  } finally {
    await test1.stop();
  }
}, 20_000);

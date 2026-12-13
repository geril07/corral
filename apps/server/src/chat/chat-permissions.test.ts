import type {
  ChatAnswer,
  ChatModelRef,
  ChatRequestCategory,
  ChatSessionState,
} from "@corral/protocol/chat";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { ChatRequestUnknownError, type ChatSubject } from "./chat-errors.ts";
import type {
  ChatDriver,
  ChatDriverRegistration,
  ChatDriverStart,
  ChatSendReceipt,
} from "./chat-driver.ts";
import { ChatService } from "./chat-service.ts";
import type { ChatTimeline } from "./timeline.ts";

/** A frontend whose only job is the request lifecycle, so permission rules are tested alone. */
class PermissionDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly responses: Array<{ id: string; value: ChatAnswer }> = [];
  /** Ids whose answer the driver is told to fail with a non-contract error. */
  readonly failing = new Set<string>();
  readonly #launch: ChatDriverStart;
  #closed = false;

  constructor(launch: ChatDriverStart) {
    this.#launch = launch;
    this.timeline = launch.timeline;
  }

  get sessionId(): string {
    return this.#launch.sessionId;
  }

  get state(): ChatSessionState {
    return this.timeline.state;
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(): void {
    this.#launch.onStatus({ state: "idle", updatedAt: Date.now() });
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.timeline.close();
    this.#launch.onExit(null);
  }

  send(text: string, mode: ChatSendMode): ChatSendReceipt {
    const id = `message-${this.timeline.sequence + 1}`;
    this.timeline.put({ kind: "user-message", id, text });
    if (mode === "prompt") this.timeline.setState({ turn: "settled" });
    return { id, outcome: Promise.resolve(null) };
  }

  async abort(): Promise<void> {
    this.timeline.setState({ turn: "aborted" });
  }

  respond(itemId: string, value: ChatAnswer): void {
    if (this.failing.has(itemId)) throw new Error(`the agent refused ${itemId}`);
    const item = this.timeline.item(itemId);
    if (item?.kind !== "user-request" || item.status !== "pending") {
      throw new ChatRequestUnknownError(itemId);
    }
    this.responses.push({ id: itemId, value });
    this.timeline.put({
      ...item,
      status: value === null ? "dismissed" : "answered",
      answer: value,
    });
  }

  async setModel(_model: ChatModelRef): Promise<void> {}

  async setReasoning(_level: string): Promise<void> {}
}

const SESSION = "session-permissions";

let root: string;
let service: ChatService;
let driver: PermissionDriver;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "corral-chat-permissions-"));
  const started: PermissionDriver[] = [];
  const registration: ChatDriverRegistration = {
    capabilities: {
      steer: false,
      followUp: false,
      approvals: true,
      modelSwitch: false,
      reasoningLevels: false,
    },
    args: () => [],
    create: (launch) => {
      const created = new PermissionDriver(launch);
      started.push(created);
      return created;
    },
  };
  service = new ChatService({
    dataDir: root,
    drivers: { claude: registration },
    timeouts: { dialogTimeoutMs: 60_000, readyTimeoutMs: 2000, exitGraceMs: 500 },
  });
  await service.launch({
    sessionId: SESSION,
    kind: "claude",
    command: "agent",
    cwd: root,
    env: {},
    model: null,
    provider: null,
    agentSessionId: "conversation-1",
    how: "resume",
    prompt: null,
    onStatus: () => undefined,
    onExit: () => undefined,
  });
  driver = started[0]!;
});

afterEach(async () => {
  await service.closeAll();
  await rm(root, { recursive: true, force: true });
});

function subject(): ChatSubject {
  return { sessionId: SESSION, kind: "claude", state: "running" };
}

function addRequest(
  id: string,
  category: ChatRequestCategory,
  options: { status?: "pending" | "answered" | "expired" } = {},
): void {
  driver.timeline.put({
    kind: "user-request",
    id,
    request: "select",
    category,
    title: id,
    body: null,
    options:
      category === "permission"
        ? [
            { value: "allow", label: "Allow", role: "primary" },
            { value: "deny", label: "Deny", role: "destructive" },
          ]
        : [{ value: "yes", label: "Yes" }],
    placeholder: null,
    prefill: null,
    expiresAt: Date.now() + 60_000,
    status: options.status ?? "pending",
  });
}

test("a decline answers only the shown pending permissions and reports newly arrived ones", async () => {
  addRequest("shown", "permission");
  addRequest("question", "question");
  addRequest("arrived-later", "permission");

  const outcome = await service.declinePermissions(subject(), ["shown"]);

  expect(outcome).toEqual({
    declinedIds: ["shown"],
    newPendingPermissionIds: ["arrived-later"],
    alreadyResolvedIds: [],
    failedIds: [],
  });
  expect(driver.responses).toEqual([{ id: "shown", value: "deny" }]);
  expect(driver.timeline.item("shown")).toMatchObject({ status: "answered", answer: "deny" });
  expect(driver.timeline.item("question")).toMatchObject({ status: "pending" });
  expect(driver.timeline.item("arrived-later")).toMatchObject({ status: "pending" });
});

test("a decline reports already resolved requests and a failed answer instead of dropping them", async () => {
  addRequest("answered", "permission", { status: "answered" });
  addRequest("failing", "permission");
  driver.failing.add("failing");

  const outcome = await service.declinePermissions(subject(), ["answered", "missing", "failing"]);

  expect(outcome.declinedIds).toEqual([]);
  expect(outcome.alreadyResolvedIds).toEqual(["answered", "missing"]);
  expect(outcome.failedIds).toEqual([{ id: "failing", message: "the agent refused failing" }]);
});

test("respond reports the outcome it observed instead of failing on a resolved request", () => {
  addRequest("pending", "permission");
  addRequest("expired", "permission", { status: "expired" });

  expect(service.respond(subject(), "pending", "allow")).toEqual({
    status: "answered",
    currentStatus: "answered",
  });
  expect(service.respond(subject(), "pending", "deny")).toEqual({
    status: "already-resolved",
    currentStatus: "answered",
  });
  expect(service.respond(subject(), "expired", "allow")).toEqual({
    status: "expired",
    currentStatus: "expired",
  });
  expect(service.respond(subject(), "missing", "allow")).toEqual({ status: "not-found" });
});

test("dismissing through respond records the dismissed status", () => {
  addRequest("dismissed", "permission");

  expect(service.respond(subject(), "dismissed", null)).toEqual({
    status: "dismissed",
    currentStatus: "dismissed",
  });
  expect(driver.timeline.item("dismissed")).toMatchObject({ status: "dismissed", answer: null });
  expect(service.respond(subject(), "dismissed", null)).toEqual({
    status: "already-resolved",
    currentStatus: "dismissed",
  });
});

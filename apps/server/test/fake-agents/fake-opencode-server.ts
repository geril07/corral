// The fake `opencode serve` of the server tests: the v2 API subset the chat driver speaks, with a
// journal of what it was asked to do. It runs as a real child process on a free loopback port and
// prints the two lines the real 2.2.5 prints, so the driver's start-up path is the real one. The
// message endpoint pages like 2.3.2 by default; a `message-mode` file in the state directory
// switches it to the shapes a hydration has to survive (see `messageMode` below).
//
// The provider side is scripted by the prompt's text, so a test can ask for a streamed answer with
// a tool call (`stream`), a turn that keeps running until it is interrupted (`hold`), or a turn
// that asks for permission first (`ask`). No model is called and no network is touched.
// `POST …/model` updates the session's reported model and is journalled; a `model-switch-mode`
// file holding `fail` answers it with 400, `error` with a 500 body, `success` with a 200 JSON body
// after applying it, `lost` writes then drops the response, and `hold` keeps the request open until
// the file changes. A `session-read-mode` file
// holding `fail` answers `GET /api/session/:id` with 500, the shape of a server that cannot report
// the session; `hold-later` holds its second read (a driver's model re-read) until
// `session-read-gate` is removed.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../test/json.ts";

interface SessionMessage {
  id: string;
  type: string;
  [key: string]: unknown;
}

interface SessionModel {
  id: string;
  providerID: string;
  variant?: string;
}

interface StoredSession {
  id: string;
  parentID?: string;
  title: string;
  directory: string;
  messages: SessionMessage[];
  permissions: Record<string, unknown>[];
  busy: boolean;
  outcome: string | null;
  /** The model OpenCode reports for the session; absent means the fake's default. */
  model?: SessionModel;
}

const DEFAULT_MODEL: SessionModel = { id: "stub-model", providerID: "stub" };

interface ToolPart {
  id: string;
  name: string;
  state: { status: string; input: unknown; content?: unknown; metadata?: unknown };
}

interface AssistantMessage extends SessionMessage {
  type: "assistant";
  content: unknown[];
}

/** The fake cursor is opaque to the driver, but carries enough to resume the same order. */
function encodeMessageCursor(order: "asc" | "desc", offset: number): string {
  return Buffer.from(JSON.stringify({ order, offset })).toString("base64url");
}

function decodeMessageCursor(value: string): { order: "asc" | "desc"; offset: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!isRecord(parsed)) return undefined;
    const rawOrder = parsed["order"];
    const offset = parsed["offset"];
    if (rawOrder !== "asc" && rawOrder !== "desc") return undefined;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return undefined;
    return { order: rawOrder, offset };
  } catch {
    return undefined;
  }
}

/**
 * Runs the fake server until the process is killed. `stateDir` makes sessions survive a restart of
 * the process, as OpenCode's own data directory does.
 */
export function runFakeOpenCodeServer(options: {
  journal: string | undefined;
  stateDir: string | undefined;
  password: string;
  port: number;
  hostname: string;
}): void {
  const password = options.password;
  const configuredSlow = Number.parseInt(process.env["FAKE_OPENCODE_SLOW_MS"] ?? "", 10);
  const slowMs = configuredSlow > 0 ? configuredSlow : 300;
  const sessions = new Map<string, StoredSession>();
  /** One event stream per attached client. */
  const streams = new Set<ServerResponse>();
  let events = 0;
  let modelReads = 0;
  let sessionReads = 0;

  const journal = (entry: Record<string, unknown>) => {
    if (options.journal === undefined) return;
    const line = `${JSON.stringify({ at: Date.now(), pid: process.pid, ...entry })}\n`;
    try {
      writeFileSync(options.journal, line, { flag: "a" });
    } catch {
      // The journal is evidence, not a reason to fail the server.
    }
  };

  const statePath = (id: string) =>
    options.stateDir === undefined ? undefined : join(options.stateDir, `${id}.json`);

  const save = (session: StoredSession) => {
    const path = statePath(session.id);
    if (path === undefined) return;
    try {
      mkdirSync(options.stateDir!, { recursive: true });
      writeFileSync(path, JSON.stringify(session));
    } catch {
      // Persistence is optional; the in-memory session is what the running server answers.
    }
  };

  const load = (id: string): StoredSession | undefined => {
    const existing = sessions.get(id);
    if (existing !== undefined) return existing;
    const path = statePath(id);
    if (path === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isStoredSession(parsed)) return undefined;
      sessions.set(id, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  };

  /** Sessions a test or an earlier server process wrote to the state directory. */
  const loadAll = (): void => {
    if (options.stateDir === undefined) return;
    let names: string[];
    try {
      names = readdirSync(options.stateDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      load(name.slice(0, -".json".length));
    }
  };

  /** The per-session durable sequence, as OpenCode's own events carry it. */
  const sequences = new Map<string, number>();

  const emit = (type: string, data: Record<string, unknown>, staleSequence?: number) => {
    events += 1;
    const sessionID = typeof data["sessionID"] === "string" ? data["sessionID"] : undefined;
    const seq = sessionID === undefined ? undefined : (sequences.get(sessionID) ?? 0) + 1;
    if (sessionID !== undefined && seq !== undefined) sequences.set(sessionID, seq);
    const frame = {
      id: `evt_fake${events}`,
      created: Date.now(),
      type,
      data,
      ...(sessionID === undefined || seq === undefined
        ? {}
        : { durable: { aggregateID: sessionID, seq: staleSequence ?? seq - 1, version: 1 } }),
    };
    const chunk = Buffer.from(`data: ${JSON.stringify(frame)}\n\n`);
    const split =
      options.stateDir !== undefined && existsSync(join(options.stateDir, "split-events"));
    for (const stream of streams) {
      if (!split) {
        stream.write(chunk);
        continue;
      }
      // One byte per write splits every multibyte character at the transport boundary, which is
      // the decoder case a per-chunk TextDecoder corrupts.
      for (const byte of chunk) stream.write(Buffer.from([byte]));
    }
  };

  const authorized = (request: IncomingMessage): boolean => {
    const header = request.headers["authorization"] ?? "";
    const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    return header === expected;
  };

  const sessionOf = (url: URL): StoredSession | undefined => {
    const match = /^\/api\/session\/([^/]+)/.exec(url.pathname);
    return match?.[1] === undefined ? undefined : load(decodeURIComponent(match[1]));
  };

  /**
   * The message endpoint's paging shape, chosen by a file in the state directory so one test does
   * not inherit another's server behaviour: `paged` (the 2.3.2 contract), `ignore-limit` (a 2.2.5
   * fake that always answers with everything), `repeat-cursor`, `no-next` and `endless`.
   */
  const messageMode = (): string => {
    try {
      return readFileSync(join(options.stateDir ?? "", "message-mode"), "utf8").trim();
    } catch {
      return "";
    }
  };

  /** `fail` makes `POST …/model` answer 400, the shape a server refusing a switch gives. */
  const switchMode = (): string => {
    try {
      return readFileSync(join(options.stateDir ?? "", "model-switch-mode"), "utf8").trim();
    } catch {
      return "";
    }
  };

  /** `fail` makes `GET /api/session/:id` answer 500, the shape of a session that cannot be read. */
  const readMode = (): string => {
    try {
      return readFileSync(join(options.stateDir ?? "", "session-read-mode"), "utf8").trim();
    } catch {
      return "";
    }
  };

  /** The assistant message of the turn a scripted prompt starts; the history keeps it. */
  let assistant: AssistantMessage | undefined;
  let turnTools: ToolPart[] = [];

  const startAssistant = (session: StoredSession): AssistantMessage => {
    const message: AssistantMessage = {
      id: `msg_fakeassistant${session.messages.length + 1}`,
      type: "assistant",
      agent: "build",
      model: { ...(session.model ?? DEFAULT_MODEL) },
      time: { created: Date.now() },
      content: [],
    };
    assistant = message;
    turnTools = [];
    session.messages.push(message);
    save(session);
    return message;
  };

  const textDelta = (session: StoredSession, delta: string) => {
    if (assistant === undefined) startAssistant(session);
    emit("session.text.delta", {
      sessionID: session.id,
      assistantMessageID: assistant!.id,
      ordinal: 0,
      delta,
    });
  };

  const endText = (session: StoredSession, text: string) => {
    if (assistant === undefined) startAssistant(session);
    assistant!.content = [
      ...assistant!.content.filter((part) => !(isRecord(part) && part["type"] === "text")),
      {
        type: "text",
        text,
      },
    ];
    emit("session.text.ended", {
      sessionID: session.id,
      assistantMessageID: assistant!.id,
      ordinal: 0,
      text,
    });
  };

  const tool = (session: StoredSession, name: string, input: unknown, diff?: string) => {
    if (assistant === undefined) startAssistant(session);
    const id = `tool_${turnTools.length + 1}`;
    const part: ToolPart = {
      id,
      name,
      state: {
        status: "completed",
        input,
        content: [{ type: "text", text: `${name} done` }],
        metadata: diff === undefined ? {} : { diff, path: "src/app.ts" },
      },
    };
    turnTools.push(part);
    assistant!.content = [...assistant!.content, { type: "tool", ...part }];
    emit("session.tool.input.started", {
      sessionID: session.id,
      assistantMessageID: assistant!.id,
      id,
      name,
    });
    emit("session.tool.input.ended", {
      sessionID: session.id,
      assistantMessageID: assistant!.id,
      id,
      text: JSON.stringify(input, null, 2),
    });
    emit("session.tool.called", {
      sessionID: session.id,
      assistantMessageID: assistant!.id,
      id,
      input,
      executed: true,
    });
    emit("session.tool.success", {
      sessionID: session.id,
      assistantMessageID: assistant!.id,
      id,
      executed: true,
      content: [{ type: "text", text: `${name} done` }],
      metadata: part.state.metadata,
    });
    return part;
  };

  const finish = (session: StoredSession, outcome: "succeeded" | "interrupted" | "failed") => {
    session.busy = false;
    session.outcome = outcome;
    session.messages.push({
      id: `msg_fakeidle${session.messages.length + 1}`,
      type: "idle",
      outcome,
    });
    save(session);
    // A test that must hand off once the native session is idle can observe the same moment the
    // fake's active map becomes empty, instead of racing Corral's separately reported status.
    journal({ action: "idle", sessionID: session.id, outcome });
    assistant = undefined;
    if (outcome === "succeeded") emit("session.execution.succeeded", { sessionID: session.id });
    else if (outcome === "interrupted")
      emit("session.execution.interrupted", { sessionID: session.id, reason: "user" });
    else
      emit("session.execution.failed", { sessionID: session.id, error: { message: "it failed" } });
    emit("session.idle", { sessionID: session.id, outcome });
  };

  const deliver = (session: StoredSession, text: string, delivery: string | undefined) => {
    if (session.busy) {
      // A message while a turn runs is admitted as steering or queued; the scripted model answers
      // a steer with one more delta and leaves the turn running.
      if (delivery === "steer") textDelta(session, " (steered)");
      return;
    }
    session.busy = true;
    emit("session.execution.started", { sessionID: session.id });
    if (text === "stale-events") emit("session.execution.succeeded", { sessionID: session.id }, 0);
    startAssistant(session);
    if (text === "stale-events") {
      textDelta(session, "still running");
      return;
    }
    if (text === "shutdown-interruption") {
      textDelta(session, "interrupted for shutdown");
      emit("session.execution.interrupted", { sessionID: session.id, reason: "shutdown" });
      return;
    }
    if (text === "hold") {
      textDelta(session, "holding");
      return;
    }
    if (text === "slow") {
      textDelta(session, "working");
      setTimeout(() => {
        textDelta(session, " then done");
        endText(session, "working then done");
        finish(session, "succeeded");
      }, slowMs).unref();
      return;
    }
    if (text === "split" || text === "haha") {
      // Two deltas whose boundary repeats the previous tail: a driver that deduplicates every
      // delta (instead of only a replay) loses the second one.
      const pieces = text === "split" ? ["coffe", "e"] : ["ha", "ha"];
      for (const piece of pieces) textDelta(session, piece);
      endText(session, pieces.join(""));
      setTimeout(() => finish(session, "succeeded"), 10).unref();
      return;
    }
    if (text === "ask") {
      textDelta(session, "I need to edit a file.");
      const part = tool(session, "edit", { path: "src/app.ts" });
      const requestID = `per_${session.permissions.length + 1}`;
      const request = {
        id: requestID,
        sessionID: session.id,
        action: "edit",
        resources: ["src/app.ts"],
        message: "Allow editing src/app.ts?",
        source: { type: "tool", messageID: assistant!.id, id: part.id },
      };
      session.permissions.push(request);
      save(session);
      emit("permission.asked", request);
      return;
    }
    const answer = text.startsWith("stream") ? "Hello world" : `echo: ${text}`;
    textDelta(session, answer);
    endText(session, answer);
    tool(
      session,
      "edit",
      { path: "src/app.ts" },
      "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
    );
    setTimeout(() => finish(session, "succeeded"), 10).unref();
  };

  let eventsAvailable = true;
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (!authorized(request)) {
        json(response, 401, { _tag: "UnauthorizedError", message: "Authentication required" });
        return;
      }
      // The fake TUI announces itself with a header no real client sends; the journal is then
      // able to prove two clients (the driver's stream and the TUI) share one server.
      const tui = request.headers["x-fake-client"] === "tui";
      if (request.method === "GET" && url.pathname === "/api/event") {
        const gate =
          options.stateDir === undefined ? undefined : join(options.stateDir, "event-headers-gate");
        if (gate !== undefined && existsSync(gate)) {
          journal({ action: "event-headers-wait" });
          let aborted = false;
          request.once("aborted", () => {
            aborted = true;
            journal({ action: "event-headers-aborted" });
          });
          // oxlint-disable-next-line no-unmodified-loop-condition -- the close event changes aborted
          while (!aborted && existsSync(gate)) {
            // oxlint-disable-next-line no-await-in-loop -- the test holds the gate or closes the request
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          if (aborted) return;
        }
        if (!eventsAvailable) {
          json(response, 503, {});
          return;
        }
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        response.write(
          `data: ${JSON.stringify({ id: "evt_fake0", type: "server.connected", data: {} })}\n\n`,
        );
        streams.add(response);
        journal({ action: "event-stream", clients: streams.size, tui });
        const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
        request.on("close", () => {
          clearInterval(heartbeat);
          streams.delete(response);
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/session/active") {
        json(response, 200, {
          data: Object.fromEntries(
            [...sessions.values()]
              .filter((session) => session.busy)
              .map((session) => [session.id, { type: "running" }]),
          ),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/provider") {
        json(response, 200, {
          location: { directory: process.cwd() },
          data: [
            { id: "stub", name: "Stub Provider" },
            { id: "other", name: "Other Provider" },
          ],
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/model") {
        journal({ action: "model-list", directory: url.searchParams.get("location[directory]") });
        modelReads++;
        let mode = "";
        try {
          mode = readFileSync(join(options.stateDir ?? "", "catalog-mode"), "utf8");
        } catch {
          /* no scenario */
        }
        if (mode === "hold") {
          journal({ action: "catalog-held" });
          await new Promise<void>((resolve) => process.once("SIGUSR2", resolve));
          try {
            mode = readFileSync(join(options.stateDir ?? "", "catalog-mode"), "utf8");
          } catch {
            mode = "";
          }
        }
        if (mode === "partial-error" && modelReads > 1) {
          json(response, 503, {});
          return;
        }
        if (mode === "error") {
          json(response, 503, {});
          return;
        }
        const delayed = /^delayed:(\d+)$/.exec(mode);
        const delayedVariants = /^delayed-variants:(\d+)$/.exec(mode);
        const omitsAfter = /^omits-after:(\d+)$/.exec(mode);
        const variantsOmitted =
          delayedVariants !== null && modelReads <= Number(delayedVariants[1]);
        const limited =
          mode === "partial-error" ||
          (mode === "growing" && modelReads === 1) ||
          (delayed !== null && modelReads <= Number(delayed[1])) ||
          (omitsAfter !== null && modelReads > Number(omitsAfter[1]));
        json(response, 200, {
          location: { directory: process.cwd() },
          data:
            mode === "empty"
              ? []
              : [
                  {
                    id: "stub-model",
                    providerID: "stub",
                    name: "Stub Model",
                    enabled: true,
                    variants: variantsOmitted
                      ? []
                      : mode === "malformed-variants"
                        ? [{ id: "balanced" }, { settings: {} }]
                        : mode === "single-variant"
                          ? [{ id: "solo" }]
                          : [
                              { id: "balanced", settings: { apiKey: "overlay-secret-settings" } },
                              { id: "high", headers: { authorization: "overlay-secret-header" } },
                              { id: "custom", body: { token: "overlay-secret-body" } },
                              { id: "Default", settings: { custom: true } },
                            ],
                  },
                  {
                    id: "other-model",
                    providerID: "other",
                    name: "Other Model",
                    enabled: true,
                    variants: [],
                  },
                  {
                    id: "disabled-model",
                    providerID: "stub",
                    name: "Disabled",
                    enabled: false,
                    variants: [],
                  },
                ].slice(0, limited ? 1 : undefined),
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/session") {
        const body = await readBody(request);
        const location = (body["location"] ?? {}) as { directory?: string };
        const id = typeof body["id"] === "string" ? body["id"] : `ses_fake${sessions.size + 1}`;
        const model = modelOfBody(body["model"]) ?? DEFAULT_MODEL;
        const session: StoredSession = {
          id,
          ...(typeof body["parentID"] === "string" ? { parentID: body["parentID"] } : {}),
          title: typeof body["title"] === "string" ? body["title"] : "",
          directory: location.directory ?? process.cwd(),
          messages: [],
          permissions: [],
          busy: false,
          outcome: null,
          model,
        };
        sessions.set(id, session);
        save(session);
        journal({
          action: "session-create",
          sessionID: id,
          directory: session.directory,
          model,
          requestedModel: modelOfBody(body["model"]) ?? null,
        });
        emit("session.created", { sessionID: id });
        json(response, 200, { data: sessionInfo(session) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/session") {
        loadAll();
        const parentID = url.searchParams.get("parentID");
        const data = [...sessions.values()]
          .filter((each) => parentID === null || each.parentID === parentID)
          .map(sessionInfo);
        json(response, 200, { data, cursor: { previous: null, next: null } });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/form") {
        json(response, 200, { data: [] });
        return;
      }
      const session = sessionOf(url);
      if (session === undefined) {
        journal({ action: "not-found", path: url.pathname });
        json(response, 404, { _tag: "SessionNotFoundError", message: "session not found" });
        return;
      }
      const rest = url.pathname.slice(`/api/session/${encodeURIComponent(session.id)}`.length);
      if (tui) journal({ action: "client", client: "tui", sessionID: session.id, path: rest });
      if (request.method === "GET" && rest === "") {
        if (!tui) sessionReads++;
        const mode = readMode();
        journal({ action: "session-read", sessionID: session.id, mode, tui, read: sessionReads });
        if (mode === "fail") {
          json(response, 500, { message: "the session could not be read" });
          return;
        }
        // `hold-later` holds the second read by the driver: hydration has already reported the
        // session and the driver is now re-reading its model, which is where another writer could
        // change it unseen.
        if (mode === "hold-later" && !tui && sessionReads > 1) {
          const gate =
            options.stateDir === undefined
              ? undefined
              : join(options.stateDir, "session-read-gate");
          if (gate !== undefined) {
            journal({ action: "session-read-wait", sessionID: session.id, read: sessionReads });
            // oxlint-disable-next-line no-await-in-loop -- waiting for the test's gate file is the point
            while (existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        const info = sessionInfo(session);
        if (mode === "no-model") delete info.model;
        json(response, 200, { data: info });
        return;
      }
      if (request.method === "GET" && rest === "/message") {
        // Attach scenarios: a read can fail while the terminal keeps its conversation, or wait
        // until a test has made the terminal busy, so a driver's readiness window is observable.
        const scenario = (name: string) =>
          options.stateDir === undefined ? undefined : join(options.stateDir, name);
        const failing = scenario("message-read-fail");
        if (failing !== undefined && existsSync(failing)) {
          journal({ action: "message-read-failed", sessionID: session.id });
          json(response, 500, { message: "the stub cannot rebuild this transcript" });
          return;
        }
        const pageFailing = scenario("message-page-fail");
        if (
          pageFailing !== undefined &&
          existsSync(pageFailing) &&
          url.searchParams.get("cursor") !== null
        ) {
          journal({ action: "message-page-failed", sessionID: session.id });
          json(response, 500, { message: "the stub cannot read another page" });
          return;
        }
        const gate = scenario("message-read-gate");
        if (gate !== undefined && existsSync(gate)) {
          journal({ action: "message-read-wait", sessionID: session.id });
          const aborted = () => journal({ action: "message-read-aborted", sessionID: session.id });
          request.once("aborted", aborted);
          // oxlint-disable-next-line no-await-in-loop -- the test holds the file until it releases the read
          while (existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 10));
          request.off("aborted", aborted);
        }
        const mode = messageMode();
        const requestedLimit = Number(url.searchParams.get("limit") ?? "50");
        const limit =
          Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 50;
        const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
        const cursorParam = url.searchParams.get("cursor");
        if (cursorParam !== null && url.searchParams.get("order") !== null) {
          json(response, 400, {
            _tag: "InvalidCursorError",
            message: "Cursor cannot be combined with order",
          });
          return;
        }
        const decoded = cursorParam === null ? undefined : decodeMessageCursor(cursorParam);
        journal({
          action: "message-list",
          sessionID: session.id,
          mode: mode === "" ? "paged" : mode,
          limit,
          order: url.searchParams.get("order"),
          cursor: cursorParam,
        });
        if (cursorParam !== null && decoded === undefined) {
          json(response, 400, { _tag: "InvalidCursorError", message: "Invalid cursor" });
          return;
        }
        const pageOrder = decoded?.order ?? order;
        const offset = decoded?.offset ?? 0;
        const ordered = pageOrder === "asc" ? session.messages : [...session.messages].toReversed();
        if (mode === "ignore-limit") {
          // A 2.2.5-era server that ignores limit and cursor: one answer with everything in it.
          json(response, 200, { data: ordered, cursor: { previous: null, next: null } });
          return;
        }
        if (mode === "endless") {
          // One fresh message per page with a new cursor: only the driver's page cap ends this.
          json(response, 200, {
            data: [
              {
                id: `msg_endless${offset}`,
                type: "assistant",
                agent: "build",
                model: { id: "stub-model", providerID: "stub" },
                time: { created: offset },
                content: [{ type: "text", text: `endless ${offset}` }],
              },
            ],
            cursor: {
              previous: null,
              next: encodeMessageCursor(pageOrder, offset + 1),
            },
          });
          return;
        }
        const page = ordered.slice(offset, offset + limit);
        const next =
          mode === "no-next"
            ? null
            : mode === "repeat-cursor"
              ? encodeMessageCursor(pageOrder, 0)
              : offset + limit < ordered.length
                ? encodeMessageCursor(pageOrder, offset + limit)
                : null;
        json(response, 200, {
          data: page,
          cursor: {
            previous:
              offset > 0 ? encodeMessageCursor(pageOrder, Math.max(0, offset - limit)) : null,
            next,
          },
        });
        return;
      }
      if (request.method === "GET" && rest === "/permission") {
        if (options.stateDir !== undefined) {
          const gate = join(options.stateDir, "permission-read-gate");
          if (existsSync(gate)) {
            journal({ action: "permission-read-wait", sessionID: session.id });
            // oxlint-disable-next-line no-await-in-loop -- the test holds the file until it releases the read
            while (existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        json(response, 200, { data: session.permissions });
        return;
      }
      if (request.method === "GET" && rest === "/form") {
        json(response, 200, { data: [] });
        return;
      }
      if (tui && request.method === "POST" && rest === "/fake-seed-messages") {
        const body = await readBody(request);
        const seeded = body["messages"];
        if (!Array.isArray(seeded)) {
          json(response, 400, { message: "messages must be an array" });
          return;
        }
        session.messages = seeded.filter(isSessionMessage);
        save(session);
        journal({
          action: "seed-messages",
          sessionID: session.id,
          count: session.messages.length,
        });
        response.writeHead(204).end();
        return;
      }
      if (tui && request.method === "POST" && rest === "/fake-disconnect-events") {
        eventsAvailable = false;
        for (const stream of streams) stream.end();
        response.writeHead(204).end();
        return;
      }
      if (tui && request.method === "POST" && rest === "/fake-reconnect-events") {
        eventsAvailable = true;
        response.writeHead(204).end();
        return;
      }
      if (request.method === "POST" && rest === "/model") {
        const body = await readBody(request);
        const model = modelOfBody(body["model"]);
        const mode = switchMode();
        journal({ action: "model-switch", sessionID: session.id, model: model ?? null, mode, tui });
        if (model === undefined) {
          json(response, 400, { _tag: "InvalidRequestError", message: "Invalid model reference" });
          return;
        }
        if (mode === "fail") {
          json(response, 400, { _tag: "InvalidRequestError", message: "the model was refused" });
          return;
        }
        if (mode === "error") {
          json(response, 500, { message: "provider secret should not be shown" });
          return;
        }
        if (mode === "success") {
          // A server that applied the write but answered a different 2xx shape. The client cannot
          // tell whether the late write landed, so it must not treat this as a refusal.
          session.model = model;
          save(session);
          json(response, 200, { applied: true, message: "provider secret should not be shown" });
          return;
        }
        if (mode === "hold") {
          while (switchMode() === "hold" && !response.destroyed) {
            // The test releases this request by changing the scenario file.
            // oxlint-disable-next-line no-await-in-loop -- the held request must observe release
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          if (response.destroyed) return;
        }
        const previous = session.model;
        session.model = model;
        save(session);
        if (mode === "lost" || (mode === "hold" && switchMode() === "lost")) {
          response.destroy();
          return;
        }
        emit("session.next.model.switched", {
          sessionID: session.id,
          messageID: `msg_fakeswitch${session.messages.length + 1}`,
          model,
        });
        // The TUI's selection event: the terminal reader re-reads the serialized model on it.
        emit("session.model.selected", { sessionID: session.id, model: session.model, previous });
        response.writeHead(204).end();
        return;
      }
      if (request.method === "POST" && rest === "/prompt") {
        const body = await readBody(request);
        const text = typeof body["text"] === "string" ? body["text"] : "";
        const delivery = typeof body["delivery"] === "string" ? body["delivery"] : undefined;
        const id =
          typeof body["id"] === "string"
            ? body["id"]
            : `msg_fakeuser${session.messages.length + 1}`;
        journal({
          action: "prompt",
          sessionID: session.id,
          delivery: delivery ?? null,
          text,
          files: body["files"] ?? null,
          modelOverride: body["model"] ?? null,
          variantOverride: body["variant"] ?? null,
        });
        // `resume: false` admits the input without scheduling the agent; the real 2.2.5 stores
        // nothing and emits nothing in that case (measured).
        if (body["resume"] === false) {
          json(response, 200, {
            data: {
              id,
              sessionID: session.id,
              type: "user",
              payload: { text },
              delivery: delivery ?? "steer",
            },
          });
          return;
        }
        session.messages.push({ id, type: "user", text, time: { created: Date.now() } });
        save(session);
        // Real 2.2.5: the inbox event carries the message id and the text; a prompt from the
        // other frontend appears here, not in a text event.
        emit("session.inbox.enqueued", {
          inboxID: id,
          sessionID: session.id,
          item: { type: "user", payload: { text }, delivery: delivery ?? "steer" },
        });
        let promptMode = "";
        try {
          promptMode = readFileSync(join(options.stateDir ?? "", "prompt-mode"), "utf8").trim();
        } catch {
          /* no scenario */
        }
        if (promptMode === "lost") {
          response.destroy();
          return;
        }
        json(response, 200, {
          data: {
            id,
            sessionID: session.id,
            type: "user",
            payload: { text },
            delivery: delivery ?? "steer",
          },
        });
        emit("session.inbox.delivered", { sessionID: session.id, inboxID: id });
        deliver(session, text, delivery);
        return;
      }
      if (request.method === "POST" && rest === "/interrupt") {
        const interrupted = session.busy;
        journal({ action: "interrupt", sessionID: session.id, interrupted });
        if (interrupted) finish(session, "interrupted");
        json(response, 200, { interrupted });
        return;
      }
      const reply = /^\/permission\/([^/]+)\/reply$/.exec(rest);
      if (request.method === "POST" && reply?.[1] !== undefined) {
        const body = await readBody(request);
        const requestID = decodeURIComponent(reply[1]);
        journal({
          action: "permission-reply",
          sessionID: session.id,
          requestID,
          decision: body["decision"],
        });
        session.permissions = session.permissions.filter((each) => each["id"] !== requestID);
        save(session);
        emit("permission.replied", { sessionID: session.id, requestID });
        if (body["decision"] === "reject") {
          emit("session.execution.failed", {
            sessionID: session.id,
            error: { message: "the user rejected the tool" },
          });
          finish(session, "failed");
        } else {
          tool(
            session,
            "edit",
            { path: "src/app.ts" },
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
          );
          textDelta(session, " Edited the file.");
          endText(session, "I need to edit a file. Edited the file.");
          setTimeout(() => finish(session, "succeeded"), 10).unref();
        }
        response.writeHead(204).end();
        return;
      }
      journal({ action: "unsupported", method: request.method, path: url.pathname });
      json(response, 404, { _tag: "NotFoundError", message: `${url.pathname} is not faked` });
    })().catch((error: unknown) => {
      journal({ action: "error", message: error instanceof Error ? error.message : String(error) });
      if (!response.headersSent) json(response, 500, { message: "fake server failed" });
      else response.end();
    });
  });

  server.listen(options.port, options.hostname, () => {
    const address = server.address();
    if (address === null || typeof address === "string") return;
    const url = `http://${options.hostname}:${address.port}`;
    journal({ action: "listen", url, password });
    process.stdout.write(`server listening on ${url}\n`);
    process.stdout.write(`server password ${password}\n`);
  });

  const shutdown = (signal: string) => {
    journal({ action: "exit", signal });
    for (const stream of streams) stream.end();
    server.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

function sessionInfo(session: StoredSession): Record<string, unknown> {
  return {
    id: session.id,
    projectID: "project-fake",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: {
      created: Date.now(),
      updated: Date.now(),
      ...(session.busy ? { busy: Date.now() } : { idle: Date.now() }),
    },
    title: session.title,
    ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
    location: { directory: session.directory },
    ...(session.outcome === null ? {} : { outcome: session.outcome }),
    model: { ...(session.model ?? DEFAULT_MODEL) },
  };
}

/** A `Model.Ref` from a request body; a variant is kept when it is a non-empty string. */
function modelOfBody(value: unknown): SessionModel | undefined {
  if (!isRecord(value)) return undefined;
  const id = value["id"];
  const providerID = value["providerID"];
  const variant = value["variant"];
  if (typeof id !== "string" || id === "") return undefined;
  if (typeof providerID !== "string" || providerID === "") return undefined;
  return {
    id,
    providerID,
    ...(typeof variant === "string" && variant !== "" ? { variant } : {}),
  };
}

/** A seeded record must carry the two fields the history reader keys an item by. */
function isSessionMessage(value: unknown): value is SessionMessage {
  return isRecord(value) && typeof value["id"] === "string" && typeof value["type"] === "string";
}

/** The fake's own session record, after a restart read it back from disk. */
function isStoredSession(value: unknown): value is StoredSession {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["title"] === "string" &&
    typeof value["directory"] === "string" &&
    Array.isArray(value["messages"]) &&
    Array.isArray(value["permissions"]) &&
    typeof value["busy"] === "boolean" &&
    (value["outcome"] === null || typeof value["outcome"] === "string") &&
    (value["model"] === undefined || modelOfBody(value["model"]) !== undefined)
  );
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const text = body === undefined ? "" : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    // A request chunk is `any` in @types/node's async iterator; keep whatever it is as bytes.
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

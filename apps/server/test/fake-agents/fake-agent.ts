// A stand-in for the claude, codex, pi and opencode CLIs: `bin/<name>` runs this with the name.
//
// - appends one JSON line per launch (arguments, working directory, CORRAL_* environment) to
//   the file named by $FAKE_AGENT_LOG;
// - prints `fake <name> ready`, then reads lines from stdin: `exit [code]` exits, anything
//   else is answered with `fake <name> got: <line>`;
// - `osc <body>` prints the OSC 7501 report `body` at once, as Codex does; `probe <body>` prints the
//   `?` probe, waits for the terminal's reply, prints `fake <name> probe answered` and then the
//   report `body`, as Claude Code and pi do; `post <json>` POSTs `json` to $CORRAL_STATUS_URL with
//   $CORRAL_STATUS_TOKEN and prints `fake <name> posted <status>`, as the OpenCode plugin does;
// - the fake opencode also records what it was launched with: whether it runs `--standalone` and
//   which plugin directory $OPENCODE_CONFIG_CONTENT names, with whether the plugin file is there;
// - the fake claude models "no conversation yet" as the real one does: `--resume <id>` of an id
//   without a transcript prints the real message and exits 1. A `--session-id <id>` conversation
//   gets its transcript in $CLAUDE_CONFIG_DIR/projects at the first line that is not a command
//   (`lazy`, the default) or at start (`eager`), per $FAKE_CLAUDE_TRANSCRIPT;
// - the fake codex, when it starts a new conversation, writes a rollout file into
//   $CODEX_HOME/sessions as the real one does, per $FAKE_CODEX_ROLLOUT: `eager` (the default)
//   at start, `lazy` on the first line that is not a command, `never` not at all.
// - the fake pi, in either mode, records its pid per `--session-id` under $FAKE_PI_RPC_HOME and,
//   when a frontend of the same session id is still alive at its start, writes `<id>.overlap.json`.
//   A test asserts that file never appears: it is the boundary check that "one frontend at a time"
//   holds, not just the aftermath of the launch journal.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeTranscriptExists, writeClaudeTranscript } from "../claude-transcripts.ts";
import { writeRollout } from "../rollouts.ts";
import { isRecord } from "../json.ts";
import { FAKE_CODEX_MODELS, startFakeCodexServer } from "./fake-codex-server.ts";
import { runFakeOpenCodeServer } from "./fake-opencode-server.ts";
import { startFakePiRpc } from "./fake-pi-rpc.ts";

const [name, ...argv] = process.argv.slice(2);

// `--version` answers the driver's version gate and is not a launch: it exits before the journal,
// so a handoff test counts frontends rather than probes. FAKE_CLAUDE_VERSION lets a test install an
// untested claude and see the refusal.
if (name === "claude" && argv.includes("--version")) {
  console.log(`${process.env["FAKE_CLAUDE_VERSION"] ?? "2.1.316"} (Claude Code)`);
  process.exit(0);
}
// The version gate reads this before anything else; it needs no Codex home. Exactly the two-word
// form, so a prompt that happens to contain "--version" after `--` still runs the TUI.
if (name === "codex" && argv[0] === "--version") {
  console.log(`codex-cli ${process.env["FAKE_CODEX_VERSION"] ?? "0.166.0"}`);
  process.exit(0);
}
const codexHome = process.env["CODEX_HOME"];

// One frontend per pi session id, checked at the boundary: the driver has its own writer record,
// and this is what lets a handoff test see a second frontend that started too early.
const piSessionId = name === "pi" ? argumentValue(argv, "--session-id") : undefined;
if (piSessionId !== undefined) notePiFrontend(piSessionId);
if (name === "codex" && !codexHome) {
  console.error("fake codex: refusing to run without CODEX_HOME, it would use the real ~/.codex");
  process.exit(99);
}

const claudeConfigDir = process.env["CLAUDE_CONFIG_DIR"];
if (name === "claude" && !claudeConfigDir) {
  console.error(
    "fake claude: refusing to run without CLAUDE_CONFIG_DIR, it would use the real ~/.claude",
  );
  process.exit(99);
}
// Launch flags (--model, -c …) may precede the conversation flag.
const claudeFlagIndex =
  name === "claude" ? argv.findIndex((arg) => arg === "--session-id" || arg === "--resume") : -1;
const claudeFlag = claudeFlagIndex >= 0 ? argv[claudeFlagIndex] : undefined;
const claudeId = claudeFlagIndex >= 0 ? argv[claudeFlagIndex + 1] : undefined;
if (claudeFlag === "--resume" && claudeId && !claudeTranscriptExists(claudeConfigDir!, claudeId)) {
  console.error(`No conversation found with session ID: ${claudeId}`);
  process.exit(1);
}

// `codex app-server` is a server, not a conversation: it writes no rollout of its own.
const startsConversation = name === "codex" && !argv.includes("resume") && argv[0] !== "app-server";
// A Codex TUI with `--remote` is a client: the socket must be there, and the launch journals it so
// a test can say the terminal attached to the session's app-server rather than starting its own.
const codexRemote = name === "codex" ? argumentValue(argv, "--remote") : undefined;
if (codexRemote?.startsWith("unix://") && !existsSync(codexRemote.slice("unix://".length))) {
  console.error(`fake codex: --remote socket ${codexRemote} does not exist`);
  process.exit(3);
}
const rolloutMode = process.env["FAKE_CODEX_ROLLOUT"] ?? "eager";
const rolloutId = startsConversation ? randomUUID() : undefined;

// A Codex TUI with `--remote` is a client of the session's app-server, as the real one is: it
// resumes the argv's thread or starts one, so a chat attaching later has a conversation to adopt.
if (codexRemote?.startsWith("unix://")) {
  void attachCodexTui(codexRemote.slice("unix://".length), argumentValue(argv, "resume"));
}

// What the real OpenCode would load from the inline config the server hands it.
function openCodePlugin(): { configContent: string; pluginDir?: string; pluginPresent: boolean } {
  const configContent = process.env["OPENCODE_CONFIG_CONTENT"] ?? "";
  try {
    const pluginDir: unknown = JSON.parse(configContent).plugins?.[0]?.package;
    if (typeof pluginDir === "string")
      return { configContent, pluginDir, pluginPresent: existsSync(join(pluginDir, "index.js")) };
  } catch {
    // Not JSON: nothing is loaded.
  }
  return { configContent, pluginPresent: false };
}

/** The subcommand, past Codex's global `-c key=value` overrides. */
function subcommandOf(args: readonly string[]): string | undefined {
  let index = 0;
  while (args[index] === "-c") index += 2;
  return args[index];
}

const logFile = process.env["FAKE_AGENT_LOG"];
const loggedEnvNames = (process.env["FAKE_AGENT_LOG_ENV"] ?? "")
  .split(",")
  .map((variable) => variable.trim())
  .filter((variable) => variable !== "");
if (logFile) {
  const launch = {
    agent: name,
    argv,
    cwd: process.cwd(),
    pid: process.pid,
    rolloutId,
    ...(codexRemote === undefined ? {} : { remote: codexRemote }),
    env: {
      CORRAL_SESSION_ID: process.env["CORRAL_SESSION_ID"],
      CORRAL_TASK_ID: process.env["CORRAL_TASK_ID"],
      CORRAL_STATUS_URL: process.env["CORRAL_STATUS_URL"],
      CORRAL_STATUS_TOKEN: process.env["CORRAL_STATUS_TOKEN"],
      CORRAL_TUI_IDENTITY_URL: process.env["CORRAL_TUI_IDENTITY_URL"],
      CORRAL_TUI_IDENTITY_TOKEN: process.env["CORRAL_TUI_IDENTITY_TOKEN"],
    },
    envSentinels: Object.fromEntries(
      loggedEnvNames.map((envName) => [envName, process.env[envName]]),
    ),
    opencode: name === "opencode" ? openCodePlugin() : undefined,
  };
  appendFileSync(logFile, `${JSON.stringify(launch)}\n`);
}

// `codex app-server --listen unix://PATH`: the v2 subset the Codex chat driver and its terminal
// leg speak (C3). It stays in this process until it is killed; the journal keeps its threads.
if (name === "codex" && subcommandOf(argv) === "app-server") {
  const listen = argumentValue(argv, "--listen");
  if (listen === undefined) {
    const { createInterface } = await import("node:readline");
    const input = createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const frame: unknown = JSON.parse(line);
      if (!isRecord(frame) || typeof frame["id"] !== "number") return;
      if (
        frame["method"] === "model/list" &&
        process.env["CODEX_HOME"] !== undefined &&
        existsSync(join(process.env["CODEX_HOME"], "catalog-error"))
      ) {
        process.stdout.write(JSON.stringify({ id: frame["id"], error: {} }) + "\n");
        return;
      }
      const result =
        frame["method"] === "initialize"
          ? {}
          : frame["method"] === "config/read"
            ? {
                config: {
                  model_provider:
                    process.env["FAKE_CODEX_DEFAULT_PROVIDER"] === "1" ? null : "stub",
                },
              }
            : frame["method"] === "model/list"
              ? { data: FAKE_CODEX_MODELS, nextCursor: null }
              : undefined;
      process.stdout.write(
        JSON.stringify(
          result === undefined ? { id: frame["id"], error: {} } : { id: frame["id"], result },
        ) + "\n",
      );
    });
    await new Promise<void>((resolve) => input.once("close", resolve));
    process.exit(0);
  }
  if (!listen.startsWith("unix://")) {
    console.error("fake codex: app-server needs --listen unix://PATH");
    process.exit(2);
  }
  const socketPath = listen.slice("unix://".length);
  await startFakeCodexServer({
    socketPath,
    journal: process.env["FAKE_CODEX_SERVER_LOG"] ?? `${socketPath}.journal`,
  });
  await new Promise(() => {});
}

// `opencode serve`: the v2 API the chat driver speaks. It stays in this process until it is
// killed, and prints the real 2.2.5 lines; the TUI half below does not run for it.
if (name === "opencode" && argv[0] === "serve") {
  const { randomBytes } = await import("node:crypto");
  runFakeOpenCodeServer({
    journal: process.env["FAKE_OPENCODE_LOG"],
    stateDir: process.env["FAKE_OPENCODE_STATE"],
    password: process.env["OPENCODE_SERVER_PASSWORD"] ?? randomBytes(32).toString("base64url"),
    hostname: argumentValue(argv, "--hostname") ?? "127.0.0.1",
    port: Number(argumentValue(argv, "--port") ?? "0"),
  });
  // The server owns this process; the TUI half below is for a client launch.
  await new Promise(() => {});
}

// The TUI attaching to a Corral server (`--server <url>`): announce itself to the fake server so
// its journal shows two clients of one server, then behave like a TUI (the block below).
const attachUrl = name === "opencode" ? argumentValue(argv, "--server") : undefined;
const attachedSession = attachUrl === undefined ? undefined : argumentValue(argv, "--session");
function openCodeTuiRequest(path: string, body?: object): Promise<Response> {
  const password = process.env["OPENCODE_SERVER_PASSWORD"] ?? "";
  return fetch(`${attachUrl}/api/session${path}`, {
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      "x-fake-client": "tui",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    signal: AbortSignal.timeout(1000),
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
}
const openCodeTuiReady =
  attachedSession === undefined
    ? undefined
    : openCodeTuiRequest(`/${attachedSession}`)
        .then(async (response) => {
          await response.body?.cancel();
          if (response.status !== 404) return;
          const created = await openCodeTuiRequest("", {
            id: attachedSession,
            location: { directory: process.cwd() },
          });
          await created.body?.cancel();
        })
        .catch(() => undefined);

async function openCodeTuiInput(line: string): Promise<void> {
  await openCodeTuiReady;
  const prompt = /^prompt (.+)$/.exec(line)?.[1];
  const model = /^model (\S+)\/(\S+)$/.exec(line);
  const session = `/${attachedSession}`;
  let response: Response;
  if (prompt !== undefined) {
    response = await openCodeTuiRequest(`${session}/prompt`, { text: prompt });
  } else if (model !== null) {
    response = await openCodeTuiRequest(`${session}/model`, {
      model: { id: model[2]!, providerID: model[1]! },
    });
  } else if (line === "allow") {
    response = await openCodeTuiRequest(`${session}/permission/per_1/reply`, { decision: "once" });
  } else if (line === "interrupt") {
    response = await openCodeTuiRequest(`${session}/interrupt`, {});
  } else {
    response = await openCodeTuiRequest(`${session}/fake-${line}`, {});
  }
  await response.body?.cancel();
  console.log(`fake opencode accepted ${line}: ${response.status}`);
}

let rolloutWritten = false;
function writeRolloutOnce(): void {
  if (rolloutWritten || rolloutId === undefined || codexHome === undefined) return;
  rolloutWritten = true;
  writeRollout(codexHome, { id: rolloutId, cwd: process.cwd() });
}
if (rolloutMode === "eager") writeRolloutOnce();

const transcriptMode = process.env["FAKE_CLAUDE_TRANSCRIPT"] ?? "lazy";
function writeTranscriptOnce(): void {
  if (claudeId && claudeConfigDir) writeClaudeTranscript(claudeConfigDir, process.cwd(), claudeId);
}
if (transcriptMode === "eager") writeTranscriptOnce();

if (name === "pi" && rpcModeRequested(argv)) {
  startFakePiRpc(argv);
} else {
  startTuiFake();
}

/**
 * Opens the TUI's thread on the app-server, the one thing the terminal leg owns before any turn.
 * Server requests are the real TUI's dialogs; this stub does not render them, which is also how a
 * handoff test leaves one for chat to refuse after the terminal goes.
 */
async function attachCodexTui(socketPath: string, resumeId: string | undefined): Promise<void> {
  const { WebSocket: Client } = await import("ws");
  const socket = new Client(`ws+unix://${socketPath}:/`, { handshakeTimeout: 5000 });
  let initialized = false;
  const send = (frame: Record<string, unknown>) => {
    if (socket.readyState === Client.OPEN) socket.send(JSON.stringify(frame));
  };
  socket.on("error", () => undefined);
  socket.on("open", () =>
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "fake-tui", version: "0.166.0" } },
    }),
  );
  socket.on("message", (data: Buffer) => {
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (initialized || typeof frame !== "object" || frame === null || Array.isArray(frame)) return;
    if ((frame as { id?: unknown }).id !== 1) return;
    initialized = true;
    if (resumeId !== undefined)
      send({ jsonrpc: "2.0", id: 2, method: "thread/resume", params: { threadId: resumeId } });
    else send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { cwd: process.cwd() } });
  });
}

/** `--mode rpc`, wherever it stands among the launch arguments. */
function rpcModeRequested(launchArgs: readonly string[]): boolean {
  const index = launchArgs.indexOf("--mode");
  return index >= 0 && launchArgs[index + 1] === "rpc";
}

function startTuiFake(): void {
  // Only the OpenCode stand-in draws a prompt the terminal-chat guard parses. The other agents
  // keep the plain line echo their existing tests assert.
  const isOpenCodeTui = name === "opencode";
  let route: { type: "session"; sessionID: string } | { type: "home" } =
    attachedSession === undefined
      ? { type: "home" }
      : { type: "session", sessionID: attachedSession };
  let identityTimer: NodeJS.Timeout | undefined;
  let lastEcho = "";

  let currentDraft = "";
  const drawComposer = (draft = currentDraft, cursor = draft.length): void => {
    currentDraft = draft;
    const width = process.stdout.columns ?? 80;
    const lines = [
      lastEcho || `fake ${name} ready`,
      `┃  ${draft}`,
      "┃",
      "┃  Build · fake",
      `╹${"▀".repeat(Math.max(3, width - 1))}`,
      " ctrl+p commands",
      "",
    ];
    process.stdout.write(`\x1b[2J\x1b[H${lines.join("\r\n")}`);
    process.stdout.write(`\x1b[5A\r\x1b[${3 + cursor}C`);
  };
  const postIdentity = async (): Promise<void> => {
    const url = process.env["CORRAL_TUI_IDENTITY_URL"];
    const token = process.env["CORRAL_TUI_IDENTITY_TOKEN"];
    if (!url || !token) return;
    // The route names a native session; announcing it before the TUI's own create call settles
    // would let the server read a 404 and call a real conversation unavailable.
    await openCodeTuiReady;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          instance: process.env["CORRAL_TUI_IDENTITY_INSTANCE"] ?? String(process.pid),
          pid: process.pid,
          route,
        }),
      });
      await response.body?.cancel();
    } catch {
      // The next heartbeat retries.
    }
  };
  const startIdentity = (): void => {
    void postIdentity();
    identityTimer ??= setInterval(() => void postIdentity(), 1000);
    identityTimer.unref();
  };
  const stopIdentity = (): void => {
    clearInterval(identityTimer);
    identityTimer = undefined;
  };
  if (isOpenCodeTui) {
    // The real 2.4 TUI runs in the alternate buffer; paint there so the guard tests see the same
    // buffer type as the probe capture.
    process.stdout.write("\x1b[?1049h");
    drawComposer();
    process.stdout.on("resize", () => drawComposer());
    startIdentity();
    process.once("exit", stopIdentity);
  } else {
    console.log(`fake ${name} ready`);
  }

  const sendPrompt = (text: string): void => {
    if (route.type !== "session") return;
    const session = route.sessionID;
    void openCodeTuiReady
      ?.then(() => openCodeTuiRequest(`/${session}/prompt`, { text }))
      .catch(() => undefined);
  };

  // oxlint-disable-next-line no-control-regex -- the reply is an escape sequence
  const PROBE_REPLY = /\x1b\]7501;\?:states=[a-z,]+:kinds=[a-z,]+\x1b\\/;
  let awaitingProbeReply: string | undefined;
  let pending = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    if (awaitingProbeReply !== undefined) {
      pending += chunk;
      if (!PROBE_REPLY.test(pending)) return;
      pending = "";
      process.stdin.setRawMode(false);
      console.log(`fake ${name} probe answered`);
      process.stdout.write(`\x1b]7501;${awaitingProbeReply}\x1b\\`);
      awaitingProbeReply = undefined;
      return;
    }
    pending += chunk;
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      const exit = /^exit(?: (\d+))?$/.exec(line);
      if (exit) process.exit(Number(exit[1] ?? 0));
      const osc = /^osc (\S+)$/.exec(line);
      if (osc) {
        process.stdout.write(`\x1b]7501;${osc[1]}\x1b\\`);
        continue;
      }
      const probe = /^probe (\S+)$/.exec(line);
      if (probe) {
        // Raw mode, so the reply (which has no newline) reaches us unbuffered and unechoed.
        process.stdin.setRawMode(true);
        awaitingProbeReply = probe[1];
        process.stdout.write("\x1b]7501;?\x1b\\");
        continue;
      }
      const post = /^post (.+)$/.exec(line);
      if (post) {
        void postFakeStatus(post[1]!);
        continue;
      }
      if (isOpenCodeTui && line === "dialog") {
        drawDialogScreen();
        continue;
      }
      if (isOpenCodeTui && line === "new") {
        route = { type: "home" };
        drawComposer();
        void postIdentity();
        continue;
      }
      if (isOpenCodeTui && line === "stop-identity") {
        stopIdentity();
        continue;
      }
      if (isOpenCodeTui && line === "noecho") {
        // Turn off the tty's echo on this process's own stdin. A guarded send can then type
        // without the screen changing, which is the unverifiable case the server must refuse.
        execFileSync("stty", ["-echo"], { stdio: ["inherit", "ignore", "ignore"] });
        drawComposer();
        continue;
      }
      if (isOpenCodeTui && line.startsWith("draft ")) {
        currentDraft = line.slice("draft ".length);
        drawComposer();
        continue;
      }
      const positionedDraft = /^draft-at (\d+) (.+)$/.exec(line);
      if (isOpenCodeTui && positionedDraft?.[1] !== undefined && positionedDraft[2] !== undefined) {
        currentDraft = positionedDraft[2];
        drawComposer(currentDraft, Math.min(Number(positionedDraft[1]), currentDraft.length));
        continue;
      }
      if (isOpenCodeTui && line === "" && currentDraft !== "") {
        const submitted = currentDraft;
        currentDraft = "";
        lastEcho = `fake ${name} got: ${submitted}`;
        sendPrompt(submitted);
        drawComposer();
        continue;
      }
      const routeLine = /^(?:resume|route) (\S+)$/.exec(line);
      if (isOpenCodeTui && routeLine?.[1] !== undefined) {
        route = { type: "session", sessionID: routeLine[1] };
        drawComposer();
        void postIdentity();
        continue;
      }
      if (
        openCodeTuiReady !== undefined &&
        /^(prompt .+|model \S+\/\S+|allow|interrupt|(?:dis|re)connect-events)$/.test(line)
      ) {
        void openCodeTuiInput(line).catch(() => console.log(`fake opencode failed ${line}`));
        continue;
      }
      if (rolloutMode === "lazy") writeRolloutOnce();
      if (transcriptMode === "lazy") writeTranscriptOnce();
      if (attachedSession !== undefined && line !== "") {
        lastEcho = `fake ${name} got: ${line}`;
        // `drop` accepts the Enter but never reaches the fake server, so a guarded send can be
        // pending forever and the client must not claim the agent admitted it.
        if (line !== "drop") sendPrompt(line);
        drawComposer();
        continue;
      }
      console.log(`fake ${name} got: ${line}`);
    }
  });
}

function drawDialogScreen(): void {
  process.stdout.write("\x1b[2J\x1b[HSearch sessions in work\r\n work ctrl+p commands\r\n");
}

async function postFakeStatus(json: string): Promise<void> {
  const response = await fetch(process.env["CORRAL_STATUS_URL"]!, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env["CORRAL_STATUS_TOKEN"]}`,
      "content-type": "application/json",
    },
    body: json,
  });
  console.log(`fake ${name} posted ${response.status}`);
}

/** The value after `name`, or undefined; pi's launch flags put it wherever the adapter chose. */
function argumentValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}

/**
 * Records this fake pi frontend and flags a predecessor that is still alive, the shape of B1's
 * writer claim: `<id>.live.json` names the frontend that should be the only one, and
 * `<id>.overlap.json` appears only if a second one starts while it can still be signalled.
 */
function notePiFrontend(sessionId: string): void {
  const home = process.env["FAKE_PI_RPC_HOME"] ?? join(tmpdir(), "fake-pi-rpc");
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  mkdirSync(home, { recursive: true });
  const livePath = join(home, `${safe}.live.json`);
  const previous = livePid(livePath);
  if (previous !== undefined && pidIsAlive(previous)) {
    writeFileSync(
      join(home, `${safe}.overlap.json`),
      JSON.stringify({ previous, pid: process.pid }),
    );
  }
  writeFileSync(livePath, JSON.stringify({ pid: process.pid }));
  process.once("exit", () => {
    if (livePid(livePath) === process.pid) rmSync(livePath, { force: true });
  });
}

function livePid(path: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object") return undefined;
    const pid = Reflect.get(parsed, "pid");
    return typeof pid === "number" ? pid : undefined;
  } catch {
    return undefined;
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

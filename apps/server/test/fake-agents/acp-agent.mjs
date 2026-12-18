#!/usr/bin/env node
// A minimal ACP agent over newline-delimited JSON-RPC for the Antigravity driver tests. It logs
// every inbound method, replays a small history on `session/load`, streams text/reasoning and one
// edit tool call, and can ask for permission or hang a prompt until `session/cancel`.
import { appendFileSync } from "node:fs";

const logPath = process.env.FAKE_ACP_LOG;
const launchLogPath = process.env.FAKE_AGENT_LOG;
const replay = process.env.FAKE_ACP_LOAD_REPLAY === "1";
const hangForCancel = process.env.FAKE_ACP_HANG_PROMPT === "1";
const chunkWrites = process.env.FAKE_ACP_CHUNK_WRITES === "1";
const closeOnly = process.env.FAKE_ACP_CLOSE_ONLY === "1";
const perModelLevels = process.env.FAKE_ACP_PER_MODEL_LEVELS === "1";
const noConfig = process.env.FAKE_ACP_NO_CONFIG === "1";
const levelExit = process.env.FAKE_ACP_LEVEL_EXIT === "1";

function advertisedCommands() {
  if (!process.env.FAKE_ACP_COMMANDS) return null;
  try {
    const parsed = JSON.parse(process.env.FAKE_ACP_COMMANDS);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// The launch journal every fake agent writes, so a server test can see the executable's argv.
if (launchLogPath !== undefined) {
  appendFileSync(
    launchLogPath,
    `${JSON.stringify({
      agent: "antigravity",
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      pid: process.pid,
      env: {
        CORRAL_SESSION_ID: process.env.CORRAL_SESSION_ID,
        CORRAL_TASK_ID: process.env.CORRAL_TASK_ID,
        CORRAL_MCP_URL: process.env.CORRAL_MCP_URL,
        CORRAL_STATUS_URL: process.env.CORRAL_STATUS_URL,
        CORRAL_STATUS_TOKEN: process.env.CORRAL_STATUS_TOKEN,
        ACP_TOKEN: process.env.ACP_TOKEN,
      },
    })}\n`,
  );
}

let buffer = "";
let nextServerId = 0;
let model = "gemini-test-low";
let level = "medium";
let activePrompt = null;
const pendingServerRequests = new Map();

function log(entry) {
  if (logPath === undefined) return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

function write(message) {
  const line = `${JSON.stringify(message)}\n`;
  if (!chunkWrites || line.length < 8) {
    process.stdout.write(line);
    return;
  }
  // Split inside a JSON string or object so a reader has to reassemble across chunk boundaries.
  const cut = Math.floor(line.length / 2);
  process.stdout.write(line.slice(0, cut));
  setTimeout(() => process.stdout.write(line.slice(cut)), 1);
}

function respond(id, result) {
  write({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  write({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  write({ jsonrpc: "2.0", method, params });
}

function update(sessionId, patch) {
  notify("session/update", { sessionId, update: patch });
}

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-test-low", name: "Gemini Test Low" },
        { value: "gemini-test-high", name: "Gemini Test High" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: level,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function serverRequest(method, params) {
  const id = `srv-${(nextServerId += 1)}`;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    write({ jsonrpc: "2.0", id, method, params });
  });
}

function promptText(prompt) {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

async function handlePrompt(id, params) {
  const sessionId = params?.sessionId ?? "acp-session-new";
  const text = promptText(params?.prompt);
  activePrompt = { id, sessionId, cancelled: false };
  update(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    messageId: "thought-1",
    content: { type: "text", text: "thinking about it" },
  });
  if (text.includes("permission")) {
    const result = await serverRequest("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "perm-1",
        title: "Run a command",
        kind: "execute",
        rawInput: { command: "ls" },
      },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "deny-once", name: "Deny", kind: "reject_once" },
      ],
    });
    if (activePrompt?.cancelled) return;
    const outcome = result?.outcome ?? { outcome: "cancelled" };
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: "answer-1",
      content: { type: "text", text: `selected:${outcome.optionId ?? outcome.outcome}` },
    });
    activePrompt = null;
    respond(id, { stopReason: "end_turn" });
    return;
  }
  if (text.includes("edit")) {
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Edit a file",
      kind: "edit",
      status: "in_progress",
      rawInput: { path: "src/a.ts" },
      content: [
        {
          type: "diff",
          path: "/repo/src/a.ts",
          oldText: "one\ntwo\nthree\n",
          newText: "one\nTWO\nthree\n",
        },
      ],
    });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      rawOutput: "edited",
    });
  }
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    messageId: "answer-1",
    content: { type: "text", text: `reply:${text}` },
  });
  if (hangForCancel && text.includes("hang")) return;
  activePrompt = null;
  respond(id, { stopReason: "end_turn" });
}

function handle(message) {
  if (typeof message.method === "string") {
    log({ method: message.method, params: message.params });
    switch (message.method) {
      case "initialize":
        respond(message.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {},
            sessionCapabilities: closeOnly
              ? { resume: {}, close: {} }
              : { resume: {}, close: {}, load: {}, list: {} },
          },
          authMethods: [],
          agentInfo: { name: "fake-antigravity", version: "1.5.0" },
        });
        return;
      case "session/new": {
        respond(message.id, {
          sessionId: "acp-session-new",
          configOptions: noConfig ? [] : configOptions(),
        });
        const commands = advertisedCommands();
        if (commands !== null) {
          update("acp-session-new", {
            sessionUpdate: "available_commands_update",
            availableCommands: commands,
          });
        }
        return;
      }
      case "session/list": {
        let sessions = [];
        try {
          sessions = JSON.parse(process.env.FAKE_ACP_SESSIONS ?? "[]");
        } catch {
          sessions = [];
        }
        respond(message.id, { sessions });
        return;
      }
      case "session/load": {
        const sessionId = message.params?.sessionId ?? "acp-session-new";
        if (process.env.FAKE_ACP_MISSING_ID === sessionId) {
          fail(message.id, -32602, "Session not found");
          return;
        }
        if (replay) {
          update(sessionId, {
            sessionUpdate: "user_message_chunk",
            messageId: "history-user",
            content: { type: "text", text: "earlier question" },
          });
          update(sessionId, {
            sessionUpdate: "agent_message_chunk",
            messageId: "history-answer",
            content: { type: "text", text: "earlier answer" },
          });
        }
        respond(message.id, { configOptions: noConfig ? [] : configOptions() });
        const commands = advertisedCommands();
        if (commands !== null) {
          update(sessionId, {
            sessionUpdate: "available_commands_update",
            availableCommands: commands,
          });
        }
        return;
      }
      case "session/set_config_option": {
        const params = message.params ?? {};
        if (params.configId === "model") {
          if (params.value === "missing") {
            fail(message.id, -32602, "unknown model");
            return;
          }
          model = params.value;
        } else if (params.configId === "thought_level") {
          if (levelExit && params.value === "high") process.exit(0);
          if (perModelLevels && model === "gemini-test-low" && params.value === "high") {
            fail(message.id, -32602, "Carbon does not offer xhigh for this model");
            return;
          }
          level = params.value;
        }
        respond(message.id, { configOptions: configOptions() });
        return;
      }
      case "session/close":
        respond(message.id, {});
        return;
      case "session/delete":
        respond(message.id, {});
        return;
      case "session/prompt":
        void handlePrompt(message.id, message.params);
        return;
      case "session/cancel":
        if (activePrompt !== null) {
          activePrompt.cancelled = true;
          const prompt = activePrompt;
          activePrompt = null;
          respond(prompt.id, { stopReason: "cancelled" });
        }
        return;
      default:
        if (message.id !== undefined) fail(message.id, -32601, `unknown method ${message.method}`);
    }
    return;
  }
  if (message.id !== undefined && pendingServerRequests.has(message.id)) {
    const resolve = pendingServerRequests.get(message.id);
    pendingServerRequests.delete(message.id);
    resolve(message.result);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let lineEnd = buffer.indexOf("\n");
  while (lineEnd >= 0) {
    const line = buffer.slice(0, lineEnd).trim();
    buffer = buffer.slice(lineEnd + 1);
    if (line !== "") handle(JSON.parse(line));
    lineEnd = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));
process.once("SIGINT", () => process.exit(0));

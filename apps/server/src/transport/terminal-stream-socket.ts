import { ACCESS_TOKEN_REFUSED_CLOSE_CODE } from "@corral/protocol/handshake";
import {
  ClientTerminalMessage,
  TERMINAL_NOT_FOUND_CLOSE_CODE,
  type ServerTerminalMessage,
} from "@corral/protocol/terminal-stream";
import { WebSocket, type RawData } from "ws";
import type { AdmissionService } from "../auth/admission.ts";
import type { TerminalSession } from "../terminals/terminal-session.ts";

const NORMAL_CLOSE = 1000;
const POLICY_VIOLATION_CLOSE = 1008;
const FORBIDDEN_REASON = "FORBIDDEN";

/**
 * Speaks the terminal stream protocol over `ws` for one attached client. Returns the teardown, so a
 * revocation can detach the attachment before the close handshake completes.
 */
export function serveTerminalStream(
  ws: WebSocket,
  session: TerminalSession | undefined,
  principalId: string,
  admission: AdmissionService,
): () => void {
  const principal = admission.resolvePrincipal(principalId);
  if (principal === null) {
    ws.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
    return () => undefined;
  }
  if (!admission.hasScope(principal, "terminal:read")) {
    ws.close(POLICY_VIOLATION_CLOSE, FORBIDDEN_REASON);
    return () => undefined;
  }
  if (!session) {
    ws.close(TERMINAL_NOT_FOUND_CLOSE_CODE);
    return () => undefined;
  }

  const sendMessage = (message: ServerTerminalMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const attachment = session.attach({
    snapshot: (size, data) => sendMessage({ type: "snapshot", size, data }),
    output: (bytes) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(bytes, { binary: true });
    },
    resized: (size) => sendMessage({ type: "resized", size }),
    exit: (exit) => {
      sendMessage({ type: "exit", exit });
      ws.close(NORMAL_CLOSE);
    },
    terminalClosed: () => ws.close(TERMINAL_NOT_FOUND_CLOSE_CODE),
  });

  // Re-resolve on every frame: a live revocation must stop reads and writes, not only new sockets.
  ws.on("message", (data: RawData, isBinary: boolean) => {
    const current = admission.resolvePrincipal(principalId);
    if (current === null) {
      ws.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
      return;
    }
    const canWrite = () => {
      if (admission.hasScope(current, "terminal:write")) return true;
      ws.close(POLICY_VIOLATION_CLOSE, FORBIDDEN_REASON);
      return false;
    };
    const canRead = () => {
      if (admission.hasScope(current, "terminal:read")) return true;
      ws.close(POLICY_VIOLATION_CLOSE, FORBIDDEN_REASON);
      return false;
    };
    if (isBinary) {
      if (canWrite()) attachment.input(toBytes(data));
      return;
    }
    const message = parseClientMessage(new TextDecoder().decode(toBytes(data)));
    if (message === undefined) {
      ws.close(POLICY_VIOLATION_CLOSE, "invalid message");
    } else if (message.type === "resize") {
      // Resize mutates the PTY every attached viewer sees, so it needs the write scope.
      if (canWrite()) attachment.resize(message.size);
    } else if (message.type === "ack") {
      // An ack is a reader's flow-control receipt; it needs only the read scope.
      if (canRead()) attachment.ack(message.bytes);
    }
  });

  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    attachment.detach();
  };
  ws.on("close", detach);
  return detach;
}

function parseClientMessage(text: string): ClientTerminalMessage | undefined {
  try {
    const parsed = ClientTerminalMessage.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
}

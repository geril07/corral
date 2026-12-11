import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { ChatAttachmentRef } from "@corral/protocol/chat";
import { CHAT_ATTACHMENTS_PATH, chatAttachmentDownloadPath } from "@corral/protocol/rpc";
import { isTicketServerTarget, type ClientServerTarget } from "./auth-client.ts";

/** Authenticated upload and preview for one server's chat attachments. */
export interface ChatAttachmentClient {
  /** Uploads `file` to `sessionId`; the returned ref is what `chat.send` names. */
  upload(sessionId: string, file: File): Promise<ChatAttachmentRef>;
  /** Uploads `file` before a session exists; `draftId` is the staging token. */
  uploadDraft(draftId: string, file: File): Promise<ChatAttachmentRef>;
  /** Fetches an uploaded image as an object URL the caller must revoke. */
  preview(sessionId: string, attachment: ChatAttachmentRef): Promise<string>;
}

/**
 * Uploads are authenticated exactly like every other request to this server: the access token in
 * a header (never the URL), or a paired device's same-origin session cookie. A fetch is used
 * because the bytes are far larger than an RPC payload should carry.
 */
export function createChatAttachmentClient(
  server: ClientServerTarget,
  fetchImpl: typeof fetch = globalThis.fetch,
): ChatAttachmentClient {
  const ticketAuth = isTicketServerTarget(server) ? server.auth : undefined;
  // The ticket target's `fetch` is the one the rest of that client already uses.
  const request = ticketAuth?.fetch ?? fetchImpl;
  const origin = ticketAuth === undefined ? httpOriginOf(server.url) : ticketAuth.httpOrigin;
  const accessToken = isTicketServerTarget(server) ? undefined : server.accessToken;
  const headers: Record<string, string> =
    accessToken === undefined ? {} : { [ACCESS_TOKEN_HEADER]: accessToken };

  return {
    async upload(sessionId, file) {
      const url = new URL(CHAT_ATTACHMENTS_PATH, origin);
      url.searchParams.set("sessionId", sessionId);
      url.searchParams.set("filename", file.name);
      return postAttachment(url, file, request, headers);
    },
    async uploadDraft(draftId, file) {
      const url = new URL(CHAT_ATTACHMENTS_PATH, origin);
      url.searchParams.set("draftId", draftId);
      url.searchParams.set("filename", file.name);
      return postAttachment(url, file, request, headers);
    },
    async preview(sessionId, attachment) {
      const url = new URL(chatAttachmentDownloadPath(attachment.id), origin);
      url.searchParams.set("sessionId", sessionId);
      const response = await request(url.toString(), {
        method: "GET",
        headers,
        credentials: "same-origin",
      });
      if (!response.ok) throw attachmentFailure(response, "download");
      return URL.createObjectURL(await response.blob());
    },
  };
}

/** A client endpoint is a WebSocket URL; HTTP routes live on the same host and port. */
async function postAttachment(
  url: URL,
  file: File,
  request: typeof fetch,
  headers: Record<string, string>,
): Promise<ChatAttachmentRef> {
  const response = await request(url.toString(), {
    method: "POST",
    headers: {
      ...headers,
      "content-type": file.type.length > 0 ? file.type : "application/octet-stream",
    },
    body: file,
    credentials: "same-origin",
  });
  if (!response.ok) throw attachmentFailure(response, "upload");
  const body: unknown = await response.json();
  return ChatAttachmentRef.parse(readAttachment(body));
}

/** A client endpoint is a WebSocket URL; HTTP routes live on the same host and port. */
function httpOriginOf(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.origin;
}

/** The upload answer is a JSON object with one parsed `attachment`; anything else is a bad server. */
function readAttachment(body: unknown): unknown {
  if (typeof body !== "object" || body === null || !("attachment" in body)) {
    throw new Error("the attachment upload response has no attachment");
  }
  return body.attachment;
}

async function attachmentFailure(response: Response, action: string): Promise<Error> {
  let code = "";
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      code = String(body.error);
    }
  } catch {
    // A non-JSON refusal is still a refusal; the status is enough to name it.
  }
  return new Error(
    `${action} failed (HTTP ${response.status}${code.length === 0 ? "" : `, ${code}`})`,
  );
}

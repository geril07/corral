import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { ChatAttachmentRef } from "@corral/protocol/chat";
import { CHAT_ATTACHMENTS_PATH, chatAttachmentDownloadPath } from "@corral/protocol/rpc";
import { isTicketServerTarget, type ClientServerTarget } from "./auth-client.ts";

export type AttachmentUploadErrorCode =
  | "network"
  | "too-large"
  | "unsupported-type"
  | "unauthorized"
  | "forbidden"
  | "server";

export interface AttachmentUploadErrorOptions {
  readonly code: AttachmentUploadErrorCode;
  readonly fileName: string;
  readonly details: string;
  readonly status?: number | undefined;
  readonly limitBytes?: number | undefined;
  readonly cause?: unknown;
}

/**
 * Typed failure from an attachment HTTP upload or preview. Carries structured metadata so the UI
 * never falls back to a raw browser exception such as `"Failed to fetch"`.
 */
export class AttachmentUploadError extends Error {
  readonly code: AttachmentUploadErrorCode;
  readonly fileName: string;
  readonly status?: number;
  readonly limitBytes?: number;
  readonly details: string;

  constructor(options: AttachmentUploadErrorOptions) {
    super(
      uploadSummary(options),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "AttachmentUploadError";
    this.code = options.code;
    this.fileName = options.fileName;
    if (options.status !== undefined) this.status = options.status;
    if (options.limitBytes !== undefined) this.limitBytes = options.limitBytes;
    this.details = options.details;
  }
}

function uploadSummary(options: AttachmentUploadErrorOptions): string {
  switch (options.code) {
    case "too-large":
      return `${options.fileName} is too large to upload.`;
    case "unsupported-type":
      return `${options.fileName} has an unsupported file type.`;
    case "unauthorized":
      return `Sign in again to upload ${options.fileName}.`;
    case "forbidden":
      return `Permission denied while uploading ${options.fileName}.`;
    case "network":
    case "server":
      return `Could not upload ${options.fileName}.`;
    default:
      return `Could not upload ${options.fileName}.`;
  }
}

export interface ChatAttachmentUploadOptions {
  /** Called with 0..1 as the request body leaves the client, when the transport can report it. */
  readonly onProgress?: (fraction: number) => void;
  readonly signal?: AbortSignal | undefined;
}

/** Authenticated upload and preview for one server's chat attachments. */
export interface ChatAttachmentClient {
  /** Uploads `file` to `sessionId`; the returned ref is what `chat.send` names. */
  upload(
    sessionId: string,
    file: File,
    options?: ChatAttachmentUploadOptions,
  ): Promise<ChatAttachmentRef>;
  /** Uploads `file` before a session exists; `draftId` is the staging token. */
  uploadDraft(
    draftId: string,
    file: File,
    options?: ChatAttachmentUploadOptions,
  ): Promise<ChatAttachmentRef>;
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

  const streamProgress =
    ticketAuth === undefined &&
    fetchImpl === globalThis.fetch &&
    typeof XMLHttpRequest !== "undefined";
  return {
    async upload(sessionId, file, options) {
      const url = new URL(CHAT_ATTACHMENTS_PATH, origin);
      url.searchParams.set("sessionId", sessionId);
      url.searchParams.set("filename", file.name);
      return postAttachment(url, file, request, headers, options, streamProgress);
    },
    async uploadDraft(draftId, file, options) {
      const url = new URL(CHAT_ATTACHMENTS_PATH, origin);
      url.searchParams.set("draftId", draftId);
      url.searchParams.set("filename", file.name);
      return postAttachment(url, file, request, headers, options, streamProgress);
    },
    async preview(sessionId, attachment) {
      const url = new URL(chatAttachmentDownloadPath(attachment.id), origin);
      url.searchParams.set("sessionId", sessionId);
      const fileName = attachment.filename ?? attachment.id;
      let response: Response;
      try {
        response = await request(url.toString(), {
          method: "GET",
          headers,
          credentials: "same-origin",
        });
      } catch (error) {
        throw new AttachmentUploadError({
          code: "network",
          fileName,
          details: error instanceof Error ? error.message : String(error),
          cause: error,
        });
      }
      if (!response.ok) throw await attachmentFailure(response, "download", fileName);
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
  options?: ChatAttachmentUploadOptions,
  streamProgress = false,
): Promise<ChatAttachmentRef> {
  const fileName = file.name.length > 0 ? file.name : "attachment";
  if (streamProgress && options?.onProgress !== undefined) {
    return postAttachmentWithProgress(url, file, headers, fileName, options);
  }
  let response: Response;
  try {
    response = await request(url.toString(), {
      method: "POST",
      headers: {
        ...headers,
        "content-type": file.type.length > 0 ? file.type : "application/octet-stream",
      },
      body: file,
      credentials: "same-origin",
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (options?.signal?.aborted === true) throw error;
    throw new AttachmentUploadError({
      code: "network",
      fileName,
      details: error instanceof Error ? error.message : String(error),
      cause: error,
    });
  }
  if (!response.ok) throw await attachmentFailure(response, "upload", fileName);
  const body: unknown = await response.json();
  return ChatAttachmentRef.parse(readAttachment(body));
}

function postAttachmentWithProgress(
  url: URL,
  file: File,
  headers: Record<string, string>,
  fileName: string,
  options: ChatAttachmentUploadOptions,
): Promise<ChatAttachmentRef> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url.toString());
    // Match `fetch`'s `credentials: "same-origin"` so cross-origin `ACAO: *` test servers succeed.
    xhr.withCredentials = typeof window !== "undefined" && url.origin === window.location.origin;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader(
      "content-type",
      file.type.length > 0 ? file.type : "application/octet-stream",
    );
    const onAbort = () => xhr.abort();
    if (options.signal?.aborted === true) {
      reject(abortError());
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => options.signal?.removeEventListener("abort", onAbort);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        options.onProgress?.(Math.min(1, event.loaded / event.total));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(
        new AttachmentUploadError({
          code: "network",
          fileName,
          details: "NetworkError when attempting to fetch resource.",
        }),
      );
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(
        new AttachmentUploadError({
          code: "network",
          fileName,
          details: "upload timed out",
        }),
      );
    };
    xhr.onabort = () => {
      cleanup();
      reject(abortError());
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status < 200 || xhr.status >= 300) {
        let body: unknown;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          // The status still names the refusal when the body is not JSON.
        }
        reject(attachmentFailureFromBody(xhr.status, body, "upload", fileName));
        return;
      }
      try {
        const body: unknown = JSON.parse(xhr.responseText);
        options.onProgress?.(1);
        resolve(ChatAttachmentRef.parse(readAttachment(body)));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    xhr.send(file);
  });
}

function abortError(): Error {
  return typeof DOMException === "undefined"
    ? Object.assign(new Error("The upload was aborted."), { name: "AbortError" })
    : new DOMException("The upload was aborted.", "AbortError");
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

function attachmentFailureFromBody(
  status: number,
  body: unknown,
  action: string,
  fileName: string,
): AttachmentUploadError {
  let serverCode = "";
  let limitBytes: number | undefined;
  if (typeof body === "object" && body !== null) {
    if ("error" in body && typeof body.error === "string") {
      serverCode = body.error;
    }
    if ("limitBytes" in body && typeof body.limitBytes === "number" && body.limitBytes > 0) {
      limitBytes = body.limitBytes;
    }
  }
  const code = classifyAttachmentStatus(status, serverCode);
  const details = `${action} failed (HTTP ${status}${serverCode.length === 0 ? "" : `, ${serverCode}`})`;
  return new AttachmentUploadError({
    code,
    fileName,
    status,
    limitBytes,
    details,
  });
}

async function attachmentFailure(
  response: Response,
  action: string,
  fileName: string,
): Promise<AttachmentUploadError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // A non-JSON refusal is still a refusal; the status is enough to name it.
  }
  return attachmentFailureFromBody(response.status, body, action, fileName);
}

function classifyAttachmentStatus(status: number, serverCode: string): AttachmentUploadErrorCode {
  if (status === 413 || serverCode === "attachment_too_large") return "too-large";
  if (status === 415 || serverCode === "unsupported_media_type") return "unsupported-type";
  if (status === 401 || serverCode === "unauthorized") return "unauthorized";
  if (status === 403 || serverCode === "forbidden") return "forbidden";
  return "server";
}

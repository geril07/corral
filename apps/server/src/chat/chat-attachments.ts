import type { AuthScope, Principal } from "@corral/protocol/auth";
import type { ChatAttachmentRef } from "@corral/protocol/chat";
import { CHAT_ATTACHMENTS_PATH } from "@corral/protocol/rpc";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { basename, join, resolve, sep } from "node:path";
import { requestPrincipal } from "../auth/auth-http.ts";
import type { AdmissionService } from "../auth/admission.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { ChatDispatchAttachment } from "./chat-driver.ts";
import { ChatAttachmentUnknownError } from "./chat-errors.ts";
import { resolveAttachmentPath } from "./chat-timeline-store.ts";

/** The default caps: screenshots are usually well under 10 MiB, other files under 20 MiB. */
export const DEFAULT_CHAT_ATTACHMENT_LIMITS: ChatAttachmentLimits = {
  imageMaxBytes: 10 * 1024 * 1024,
  fileMaxBytes: 20 * 1024 * 1024,
};

export interface ChatAttachmentLimits {
  readonly imageMaxBytes: number;
  readonly fileMaxBytes: number;
}

export interface ChatAttachmentRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly mimeType: string;
  readonly filename: string | null;
  readonly byteSize: number;
  readonly sha256: string;
  /** Relative to `<dataDir>/attachments/`; `blobs/<sha256>` so equal bytes share one file. */
  readonly relPath: string;
  readonly createdAt: number;
}

/** An upload that no session owns yet; the created session claims it before its first turn. */
export interface ChatAttachmentStagedRecord {
  readonly id: string;
  readonly draftId: string;
  readonly ownerId: string;
  readonly mimeType: string;
  readonly filename: string | null;
  readonly byteSize: number;
  readonly sha256: string;
  readonly relPath: string;
  readonly createdAt: number;
}

export interface ChatAttachmentUpload {
  readonly sessionId: string;
  readonly filename: string | null;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

export interface ChatAttachmentStageUpload {
  readonly draftId: string;
  readonly ownerId: string;
  readonly filename: string | null;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

/** Why an upload the HTTP layer already read was refused; the route maps it to its status. */
export class ChatAttachmentTooLargeError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`the attachment is larger than ${limitBytes} bytes`);
    this.name = "ChatAttachmentTooLargeError";
    this.limitBytes = limitBytes;
  }
}

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const IMAGE_MIME_PATTERN = /^image\/(png|jpeg|webp|gif)$/i;
// oxlint-disable-next-line eslint/no-control-regex -- untrusted names must not carry separators or control characters into a header or path
const SAFE_FILENAME = /[\u0000-\u001f\u007f/\\]/g;
const MAX_FILENAME_LENGTH = 255;

/** Whether a MIME type is one the providers accept as an inline image. */
export function isChatImageMime(mimeType: string): boolean {
  return IMAGE_MIME_PATTERN.test(mimeType);
}

function safeFilename(filename: string | null, mimeType: string): string | null {
  const candidate = filename === null ? "" : basename(filename);
  const cleaned = candidate.replace(SAFE_FILENAME, "_").trim().slice(0, MAX_FILENAME_LENGTH);
  if (cleaned.length > 0) return cleaned;
  return mimeType.startsWith("image/") ? "image" : null;
}

/**
 * Disk-backed chat attachments: one `chat_attachments` row per upload, one blob per content hash.
 * Bytes never enter SQLite or an RPC payload; the row and the protocol carry metadata only.
 */
export class ChatAttachmentStore {
  readonly #db: DatabaseSync;
  readonly #attachmentsDir: string;
  readonly #blobsDir: string;
  readonly #limits: ChatAttachmentLimits;
  readonly #insertAttachment: StatementSync;
  readonly #insertStaged: StatementSync;

  constructor(db: DatabaseSync, dataDir: string, limits?: Partial<ChatAttachmentLimits>) {
    this.#db = db;
    this.#attachmentsDir = join(dataDir, "attachments");
    this.#blobsDir = join(this.#attachmentsDir, "blobs");
    this.#limits = { ...DEFAULT_CHAT_ATTACHMENT_LIMITS, ...limits };
    this.#insertAttachment = db.prepare(
      `INSERT INTO chat_attachments
         (id, session_id, mime_type, filename, byte_size, sha256, rel_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#insertStaged = db.prepare(
      `INSERT INTO chat_attachment_staging
         (id, draft_id, owner_id, mime_type, filename, byte_size, sha256, rel_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  get limits(): ChatAttachmentLimits {
    return this.#limits;
  }

  /** Stores one upload and its row. Identical bytes reuse the same blob path. */
  upload(input: ChatAttachmentUpload): ChatAttachmentRecord {
    const { mimeType, filename, byteSize, sha256, relPath, now } = this.#stored(input);
    const record: ChatAttachmentRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      mimeType,
      filename,
      byteSize,
      sha256,
      relPath,
      createdAt: now,
    };
    this.#insertAttachment.run(
      record.id,
      record.sessionId,
      record.mimeType,
      record.filename,
      record.byteSize,
      record.sha256,
      record.relPath,
      record.createdAt,
    );
    return record;
  }

  /** Stores an upload before any session exists; the owner principal and draft id are its claim. */
  stage(input: ChatAttachmentStageUpload): ChatAttachmentStagedRecord {
    const { mimeType, filename, byteSize, sha256, relPath, now } = this.#stored(input);
    const record: ChatAttachmentStagedRecord = {
      id: randomUUID(),
      draftId: input.draftId,
      ownerId: input.ownerId,
      mimeType,
      filename,
      byteSize,
      sha256,
      relPath,
      createdAt: now,
    };
    this.#insertStaged.run(
      record.id,
      record.draftId,
      record.ownerId,
      record.mimeType,
      record.filename,
      record.byteSize,
      record.sha256,
      record.relPath,
      record.createdAt,
    );
    return record;
  }

  /**
   * Every id must belong to this owner, claimed or not. A retried create uses this before it
   * returns the task the first attempt recorded, so a wrong owner cannot reach that answer.
   */
  assertOwner(ownerId: string, ids: readonly string[]): void {
    const find = this.#db.prepare(
      `SELECT 1 AS present FROM chat_attachment_staging WHERE id = ? AND owner_id = ?`,
    );
    for (const id of ids) {
      if (find.get(id, ownerId) === undefined) throw new ChatAttachmentUnknownError(id);
    }
  }

  /**
   * Every id must be an unclaimed upload of this owner, or the first refusal names the id.
   * Validation completes before the caller changes task state.
   */
  staged(ownerId: string, ids: readonly string[]): ChatAttachmentStagedRecord[] {
    const records: ChatAttachmentStagedRecord[] = [];
    for (const id of ids) {
      const row = this.#db
        .prepare(
          `SELECT id, draft_id, owner_id, mime_type, filename, byte_size, sha256, rel_path, created_at
             FROM chat_attachment_staging
            WHERE id = ? AND owner_id = ? AND claimed_session_id IS NULL`,
        )
        .get(id, ownerId);
      if (row === undefined) throw new ChatAttachmentUnknownError(id);
      records.push(stagedFromRow(row));
    }
    return records;
  }

  /**
   * Copies every staged id to the session and marks it claimed in one transaction. A retry that
   * finds any id claimed fails before writing, so one upload never belongs to two sessions.
   */
  claim(ownerId: string, ids: readonly string[], sessionId: string): void {
    const records = this.staged(ownerId, ids);
    this.#db.exec("BEGIN");
    try {
      for (const record of records) {
        this.#insertAttachment.run(
          record.id,
          sessionId,
          record.mimeType,
          record.filename,
          record.byteSize,
          record.sha256,
          record.relPath,
          record.createdAt,
        );
        this.#db
          .prepare(
            `UPDATE chat_attachment_staging
                SET claimed_session_id = ?
              WHERE id = ? AND claimed_session_id IS NULL`,
          )
          .run(sessionId, record.id);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #stored(input: { filename: string | null; mimeType: string; bytes: Buffer }): {
    mimeType: string;
    filename: string | null;
    byteSize: number;
    sha256: string;
    relPath: string;
    now: number;
  } {
    const mimeType = input.mimeType.toLowerCase();
    if (!MIME_PATTERN.test(mimeType)) {
      throw new TypeError("the attachment has no usable MIME type");
    }
    const limit = isChatImageMime(mimeType)
      ? this.#limits.imageMaxBytes
      : this.#limits.fileMaxBytes;
    if (input.bytes.byteLength > limit) throw new ChatAttachmentTooLargeError(limit);

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const relPath = `blobs/${sha256}`;
    this.#writeBlob(relPath, input.bytes);
    return {
      mimeType,
      filename: safeFilename(input.filename, mimeType),
      byteSize: input.bytes.byteLength,
      sha256,
      relPath,
      now: Date.now(),
    };
  }

  /**
   * Copies attachment rows to another session, reusing the same blob. The source ids stay valid on
   * the source; the caller remaps the copied item's refs to the returned fresh ids. Every source id
   * is validated before the first insert, so a stale one leaves nothing behind.
   */
  clone(
    sourceSessionId: string,
    targetSessionId: string,
    ids: readonly string[],
  ): ChatAttachmentRef[] {
    const records = ids.map((id) => {
      const record = this.find(sourceSessionId, id);
      if (record === undefined || this.absolutePath(record) === null) {
        throw new ChatAttachmentUnknownError(id);
      }
      return record;
    });
    return records.map((record) => {
      const cloned: ChatAttachmentRecord = {
        ...record,
        id: randomUUID(),
        sessionId: targetSessionId,
        createdAt: Date.now(),
      };
      this.#insertAttachment.run(
        cloned.id,
        cloned.sessionId,
        cloned.mimeType,
        cloned.filename,
        cloned.byteSize,
        cloned.sha256,
        cloned.relPath,
        cloned.createdAt,
      );
      return toAttachmentRef(cloned);
    });
  }

  /** The row only when it belongs to `sessionId`; another session's id is absent. */
  find(sessionId: string, id: string): ChatAttachmentRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, session_id, mime_type, filename, byte_size, sha256, rel_path, created_at
           FROM chat_attachments
          WHERE id = ? AND session_id = ?`,
      )
      .get(id, sessionId);
    return row === undefined ? undefined : recordFromRow(row);
  }

  /** Resolves every id this session owns, or refuses the first one it does not. */
  resolve(sessionId: string, ids: readonly string[]): ChatDispatchAttachment[] {
    const resolved: ChatDispatchAttachment[] = [];
    for (const id of ids) {
      const record = this.find(sessionId, id);
      if (record === undefined) throw new ChatAttachmentUnknownError(id);
      const storagePath = this.absolutePath(record);
      if (storagePath === null) throw new ChatAttachmentUnknownError(id);
      resolved.push({ ...toAttachmentRef(record), storagePath });
    }
    return resolved;
  }

  /**
   * The record's confined absolute path. Resolution is checked against the real attachments
   * directory as well as the configured one, so a symlink planted inside it cannot escape.
   */
  absolutePath(record: ChatAttachmentRecord): string | null {
    const path = resolveAttachmentPath(this.#attachmentsDir, record.relPath);
    if (path === null || !existsSync(path)) return null;
    try {
      const realDir = realpathSync(this.#attachmentsDir);
      const realPath = realpathSync(path);
      const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
      if (!realPath.startsWith(prefix)) return null;
      return statSync(realPath).isFile() ? realPath : null;
    } catch {
      return null;
    }
  }

  #writeBlob(relPath: string, bytes: Buffer): void {
    mkdirSync(this.#blobsDir, { recursive: true, mode: 0o700 });
    // The mode argument is filtered by the umask and ignored for an existing directory; the
    // explicit chmod is what keeps another OS user from listing or reading the blobs.
    chmodSync(this.#attachmentsDir, 0o700);
    chmodSync(this.#blobsDir, 0o700);
    const target = resolve(this.#attachmentsDir, relPath);
    if (existsSync(target)) return;
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
      renameSync(temporary, target);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created or is already gone.
      }
      throw error;
    }
  }
}

/** The client-facing reference: no path, no bytes. Accepts a stored record or an already-narrow ref. */
export function toAttachmentRef(attachment: {
  readonly id: string;
  readonly mimeType: string;
  readonly filename?: string | null | undefined;
  readonly byteSize: number;
}): ChatAttachmentRef {
  const filename = attachment.filename;
  return {
    id: attachment.id,
    mimeType: attachment.mimeType,
    ...(filename === undefined || filename === null ? {} : { filename }),
    byteSize: attachment.byteSize,
  };
}

function recordFromRow(row: Record<string, unknown>): ChatAttachmentRecord {
  return {
    id: String(row["id"]),
    sessionId: String(row["session_id"]),
    mimeType: String(row["mime_type"]),
    filename: typeof row["filename"] === "string" ? row["filename"] : null,
    byteSize: Number(row["byte_size"]),
    sha256: String(row["sha256"]),
    relPath: String(row["rel_path"]),
    createdAt: Number(row["created_at"]),
  };
}

function stagedFromRow(row: Record<string, unknown>): ChatAttachmentStagedRecord {
  return {
    id: String(row["id"]),
    draftId: String(row["draft_id"]),
    ownerId: String(row["owner_id"]),
    mimeType: String(row["mime_type"]),
    filename: typeof row["filename"] === "string" ? row["filename"] : null,
    byteSize: Number(row["byte_size"]),
    sha256: String(row["sha256"]),
    relPath: String(row["rel_path"]),
    createdAt: Number(row["created_at"]),
  };
}

export interface ChatAttachmentHttpOptions {
  readonly store: ChatAttachmentStore;
  readonly sessions: SessionStore;
  readonly admission: AdmissionService;
  readonly publicUrls?: (() => readonly URL[]) | undefined;
  readonly clientPort: () => number | undefined;
  /** Test harness only: allow the app rendered on another origin to call the routes. */
  readonly cors?: boolean;
}

/**
 * Authenticated upload and download on the client HTTP listener. The caller resolves the
 * principal with the same admission service as RPC, then requires the scope the direction needs:
 * `write` to add bytes, `read` to fetch them.
 */
export function createChatAttachmentHttpHandler(
  options: ChatAttachmentHttpOptions,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const url = requestUrl(request.url);
    if (url === null) return false;
    const downloadId = url.pathname.startsWith(`${CHAT_ATTACHMENTS_PATH}/`)
      ? decodeId(url.pathname.slice(CHAT_ATTACHMENTS_PATH.length + 1))
      : undefined;
    if (url.pathname !== CHAT_ATTACHMENTS_PATH && downloadId === undefined) return false;

    if (options.cors === true) {
      response.setHeader("access-control-allow-origin", "*");
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "x-corral-access-token, content-type",
          "access-control-max-age": "600",
        });
        response.end();
        return true;
      }
    }

    void handle(request, response, url, downloadId, options).catch(() => {
      if (!response.headersSent) sendJson(response, 500, { error: "internal_error" });
      response.end();
    });
    return true;
  };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  downloadId: string | undefined,
  options: ChatAttachmentHttpOptions,
): Promise<void> {
  const principal = requestPrincipal(request, options);
  if (principal === null) {
    sendJson(response, 401, { error: "unauthorized" });
    return;
  }
  if (downloadId === undefined) {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method_not_allowed" }, { allow: "POST" });
      return;
    }
    if (!hasScope(options.admission, principal, "write")) {
      sendJson(response, 403, { error: "forbidden" });
      return;
    }
    await upload(request, response, url, principal, options);
    return;
  }
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "method_not_allowed" }, { allow: "GET" });
    return;
  }
  if (!hasScope(options.admission, principal, "read")) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }
  serve(response, downloadId, url, options);
}

function hasScope(admission: AdmissionService, principal: Principal, scope: AuthScope): boolean {
  return admission.hasScope(principal, scope);
}

async function upload(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  principal: Principal,
  options: ChatAttachmentHttpOptions,
): Promise<void> {
  const sessionId = url.searchParams.get("sessionId");
  const draftId = url.searchParams.get("draftId");
  if ((sessionId === null) === (draftId === null)) {
    sendJson(response, 400, { error: "invalid_request", field: "sessionId" });
    return;
  }
  if (draftId !== null && (draftId.length === 0 || draftId.length > 128)) {
    sendJson(response, 400, { error: "invalid_request", field: "draftId" });
    return;
  }
  if (sessionId !== null) {
    const session = options.sessions.get(sessionId);
    if (session === undefined || session.kind === "shell") {
      sendJson(response, 404, { error: "session_not_found" });
      return;
    }
  }
  const mimeType = declaredMimeType(request.headers["content-type"]);
  if (mimeType === null) {
    sendJson(response, 415, { error: "unsupported_media_type" });
    return;
  }
  const limit = isChatImageMime(mimeType)
    ? options.store.limits.imageMaxBytes
    : options.store.limits.fileMaxBytes;
  const declaredLength = contentLength(request);
  if (declaredLength !== undefined && declaredLength > limit) {
    sendJson(response, 413, { error: "attachment_too_large", limitBytes: limit });
    return;
  }
  let bytes: Buffer;
  try {
    bytes = await readBody(request, limit);
  } catch (error) {
    if (error instanceof ChatAttachmentTooLargeError) {
      sendJson(response, 413, { error: "attachment_too_large", limitBytes: error.limitBytes });
      return;
    }
    throw error;
  }
  const filename = url.searchParams.get("filename");
  let ref: ReturnType<typeof toAttachmentRef>;
  try {
    const stored =
      sessionId !== null
        ? options.store.upload({
            sessionId,
            filename: filename === null ? null : filename,
            mimeType,
            bytes,
          })
        : options.store.stage({
            draftId: draftId!,
            ownerId: principal.id,
            filename: filename === null ? null : filename,
            mimeType,
            bytes,
          });
    ref = toAttachmentRef(stored);
  } catch (error) {
    if (error instanceof ChatAttachmentTooLargeError) {
      sendJson(response, 413, { error: "attachment_too_large", limitBytes: error.limitBytes });
      return;
    }
    if (error instanceof TypeError) {
      sendJson(response, 400, { error: "invalid_request", message: error.message });
      return;
    }
    throw error;
  }
  sendJson(response, 201, { attachment: ref });
}

function serve(
  response: ServerResponse,
  attachmentId: string,
  url: URL,
  options: ChatAttachmentHttpOptions,
): void {
  const sessionId = url.searchParams.get("sessionId");
  if (sessionId === null || sessionId.length === 0) {
    sendJson(response, 400, { error: "invalid_request", field: "sessionId" });
    return;
  }
  const record = options.store.find(sessionId, attachmentId);
  if (record === undefined) {
    sendJson(response, 404, { error: "attachment_not_found" });
    return;
  }
  const path = options.store.absolutePath(record);
  if (path === null) {
    sendJson(response, 404, { error: "attachment_not_found" });
    return;
  }
  response.writeHead(200, {
    "content-type": record.mimeType,
    "content-length": String(record.byteSize),
    "content-disposition": contentDisposition(record.filename, isInlineMime(record.mimeType)),
    "x-content-type-options": "nosniff",
    // The bytes are user-supplied; a same-origin HTML document must never run beside the app.
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "private, max-age=31536000, immutable",
  });
  const stream = createReadStream(path);
  stream.on("error", () => {
    if (!response.headersSent) {
      sendJson(response, 500, { error: "internal_error" });
      return;
    }
    response.destroy();
  });
  stream.pipe(response);
}

function contentDisposition(filename: string | null, inline: boolean): string {
  const name = filename ?? "attachment";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const type = inline ? "inline" : "attachment";
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Only media a browser renders inertly is inline. Anything else — text, HTML, archives — is a
 * download, so a user-supplied document cannot execute on the server's origin.
 */
function isInlineMime(mimeType: string): boolean {
  return isChatImageMime(mimeType);
}

function declaredMimeType(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return null;
  const value = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return value.length > 0 && MIME_PATTERN.test(value) ? value : null;
}

function contentLength(request: IncomingMessage): number | undefined {
  const raw = request.headers["content-length"];
  if (typeof raw !== "string") return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buffer.byteLength;
    if (total > limit) throw new ChatAttachmentTooLargeError(limit);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requestUrl(target: string | undefined): URL | null {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

function decodeId(raw: string): string | undefined {
  if (raw.length === 0 || raw.includes("/")) return undefined;
  try {
    const id = decodeURIComponent(raw);
    return id.length === 0 || id.includes("/") ? undefined : id;
  } catch {
    return undefined;
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  response.end(payload);
}

import { ChatAttachmentRef } from "@corral/protocol/chat";
import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { CHAT_ATTACHMENTS_PATH, chatAttachmentDownloadPath } from "@corral/protocol/rpc";
import { existsSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { createAdmissionService } from "../auth/admission.ts";
import { openDatabase } from "../storage/database.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";

const server = useServer({
  chat: { dialogTimeoutMs: 600, readyTimeoutMs: 4000, exitGraceMs: 400 },
  attachmentLimits: { imageMaxBytes: 96, fileMaxBytes: 128 },
  admissionFactory: ({ accessToken, registry, devices, tickets }) => {
    const base = createAdmissionService({ accessToken, registry, devices, tickets });
    return {
      ...base,
      admitAccessToken(token) {
        if (token === "read-only") {
          return { id: "read-only", kind: "paired-device", scopes: ["read"] };
        }
        if (token === "write-only") {
          return { id: "write-only", kind: "paired-device", scopes: ["write"] };
        }
        return base.admitAccessToken(token);
      },
    };
  },
});
useFakeAgents();

const UploadAnswer = z.object({ attachment: ChatAttachmentRef });

function httpOrigin(): string {
  return server.url.replace(/^ws/, "http");
}

let projectSequence = 0;

async function chatSession(): Promise<{ sessionId: string }> {
  const { project } = await addProject(server, `app-${(projectSequence += 1)}`);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Attachments",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const sessionId = task.primarySessionId;
  if (sessionId === null || sessionId === undefined) throw new Error("no chat session");
  return { sessionId };
}

async function upload(
  sessionId: string,
  bytes: Buffer,
  options: {
    filename?: string;
    mimeType?: string;
    token?: string;
    method?: string;
  } = {},
): Promise<Response> {
  const url = new URL(CHAT_ATTACHMENTS_PATH, httpOrigin());
  url.searchParams.set("sessionId", sessionId);
  url.searchParams.set("filename", options.filename ?? "shot.png");
  return fetch(url, {
    method: options.method ?? "POST",
    headers: {
      [ACCESS_TOKEN_HEADER]: options.token ?? server.accessToken,
      "content-type": options.mimeType ?? "image/png",
    },
    body: options.method === "GET" ? null : new Blob([Uint8Array.from(bytes)]),
  });
}

function attachmentPath(relPath: string): string {
  return join(server.dataDir, "attachments", relPath);
}

function database(): DatabaseSync {
  return openDatabase(server.dataDir);
}

test("an upload is stored once by sha256, recorded as metadata, and served with safe headers", async () => {
  const { sessionId } = await chatSession();
  const bytes = Buffer.from("same-image-bytes");
  const first = await upload(sessionId, bytes);
  expect(first.status).toBe(201);
  const firstRef = UploadAnswer.parse(await first.json()).attachment;

  // Identical bytes from another upload share the one blob, not another copy.
  const second = await upload(sessionId, bytes, { filename: "copy.png" });
  expect(second.status).toBe(201);
  const secondRef = UploadAnswer.parse(await second.json()).attachment;
  expect(secondRef.id).not.toBe(firstRef.id);

  const db = database();
  try {
    const rows = db
      .prepare("SELECT id, rel_path FROM chat_attachments WHERE session_id = ?")
      .all(sessionId);
    expect(rows).toHaveLength(2);
    const paths = new Set(rows.map((row) => String(row["rel_path"])));
    expect(paths.size).toBe(1);
    const file = attachmentPath(String(rows[0]!["rel_path"]));
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(server.dataDir, "attachments", "blobs")).mode & 0o777).toBe(0o700);
  } finally {
    db.close();
  }

  const downloadUrl = new URL(chatAttachmentDownloadPath(firstRef.id), httpOrigin());
  downloadUrl.searchParams.set("sessionId", sessionId);
  const response = await fetch(downloadUrl, {
    headers: { [ACCESS_TOKEN_HEADER]: server.accessToken },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("content-disposition")).toContain("shot.png");
  expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("same-image-bytes");
});

test("the upload route enforces auth, the session, the method and the server-side caps", async () => {
  const { sessionId } = await chatSession();

  const anonymous = await upload(sessionId, Buffer.from("x"), { token: "wrong" });
  expect(anonymous.status).toBe(401);

  const method = await upload(sessionId, Buffer.alloc(0), { method: "GET" });
  expect(method.status).toBe(405);

  const unknownSession = await upload("no-such-session", Buffer.from("x"));
  expect(unknownSession.status).toBe(404);

  const image = await upload(sessionId, Buffer.alloc(97), { mimeType: "image/png" });
  expect(image.status).toBe(413);
  expect(await image.json()).toMatchObject({ error: "attachment_too_large", limitBytes: 96 });

  const file = await upload(sessionId, Buffer.alloc(129), {
    filename: "notes.txt",
    mimeType: "text/plain",
  });
  expect(file.status).toBe(413);
  expect(await file.json()).toMatchObject({ error: "attachment_too_large", limitBytes: 128 });

  const noType = await upload(sessionId, Buffer.from("x"), { mimeType: "" });
  expect(noType.status).toBe(415);
});

test("a download is confined and refused across sessions and for a symlink that escapes", async () => {
  const first = await chatSession();
  const second = await chatSession();
  const response = await upload(first.sessionId, Buffer.from("private"), {
    filename: "private.png",
  });
  const ref = UploadAnswer.parse(await response.json()).attachment;

  const otherSession = new URL(chatAttachmentDownloadPath(ref.id), httpOrigin());
  otherSession.searchParams.set("sessionId", second.sessionId);
  const refused = await fetch(otherSession, {
    headers: { [ACCESS_TOKEN_HEADER]: server.accessToken },
  });
  expect(refused.status).toBe(404);

  // A row whose rel_path escapes the attachments root resolves to nothing, even though the file
  // exists outside it.
  const db = database();
  try {
    db.prepare("UPDATE chat_attachments SET rel_path = '../corral.db' WHERE id = ?").run(ref.id);
  } finally {
    db.close();
  }
  const escaped = new URL(chatAttachmentDownloadPath(ref.id), httpOrigin());
  escaped.searchParams.set("sessionId", first.sessionId);
  const escapedResponse = await fetch(escaped, {
    headers: { [ACCESS_TOKEN_HEADER]: server.accessToken },
  });
  expect(escapedResponse.status).toBe(404);
});

test("chat.send persists metadata refs, never base64, and rejects another session's id", async () => {
  const first = await chatSession();
  const second = await chatSession();
  const uploadResponse = await upload(first.sessionId, Buffer.from("image-bytes"), {
    filename: "shot.png",
  });
  const ref = UploadAnswer.parse(await uploadResponse.json()).attachment;
  const api = await server.rpc();

  await expect
    .poll(
      async () => {
        try {
          await api.chat.send({
            sessionId: first.sessionId,
            text: "see this",
            mode: "prompt",
            attachmentIds: [ref.id],
          });
          return true;
        } catch (error) {
          const failure = error as { code?: string; data?: { reason?: string } };
          if (failure.code === "CHAT_UNAVAILABLE" && failure.data?.reason === "turn-unconfirmed") {
            return false;
          }
          throw error;
        }
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  const history = await api.chat.history({ sessionId: first.sessionId, limit: 20 });
  const user = history.items.find((entry) => entry.item.kind === "user-message");
  expect(user?.item).toMatchObject({
    kind: "user-message",
    text: "see this",
    attachments: [ref],
  });

  const db = database();
  try {
    const payload = String(
      db.prepare("SELECT payload FROM chat_items WHERE item_id = ?").get(user!.item.id)!["payload"],
    );
    expect(payload).toContain(ref.id);
    expect(payload).not.toContain("base64");
    expect(payload).not.toContain("data:");
  } finally {
    db.close();
  }

  await expect(
    api.chat.send({
      sessionId: second.sessionId,
      text: "steal this",
      mode: "prompt",
      attachmentIds: [ref.id],
    }),
  ).rejects.toMatchObject({ code: "CHAT_ATTACHMENT_UNKNOWN", data: { id: ref.id } });

  await expect(
    api.chat.send({ sessionId: first.sessionId, text: "", mode: "prompt" }),
  ).rejects.toMatchObject({ code: "CHAT_MESSAGE_EMPTY" });

  await expect(
    api.chat.switchProvider({
      sessionId: second.sessionId,
      target: { kind: "pi" },
      text: "switch with another session's file",
      attachmentIds: [ref.id],
    }),
  ).rejects.toMatchObject({ code: "CHAT_ATTACHMENT_UNKNOWN", data: { id: ref.id } });
});

test("deleting one session keeps a deduplicated blob the other still references", async () => {
  const first = await chatSession();
  const second = await chatSession();
  const bytes = Buffer.from("shared-bytes");
  const uploaded = [
    await upload(first.sessionId, bytes, { filename: "one.png" }),
    await upload(second.sessionId, bytes, { filename: "two.png" }),
  ];
  const refs = await Promise.all(
    uploaded.map(async (response) => UploadAnswer.parse(await response.json()).attachment),
  );

  const db = database();
  let file: string;
  try {
    const row = db.prepare("SELECT rel_path FROM chat_attachments WHERE id = ?").get(refs[0]!.id)!;
    file = attachmentPath(String(row["rel_path"]));
  } finally {
    db.close();
  }
  expect(existsSync(file)).toBe(true);

  const api = await server.rpc();
  await api.sessions.remove({ id: first.sessionId });
  expect(existsSync(file)).toBe(true);

  await api.sessions.remove({ id: second.sessionId });
  expect(existsSync(file)).toBe(false);
});

test("write-only and read-only principals see opposite halves of the route", async () => {
  const { sessionId } = await chatSession();
  const writeOnly = await upload(sessionId, Buffer.from("bytes"), {
    filename: "a.png",
    token: "write-only",
  });
  expect(writeOnly.status).toBe(201);
  const ref = UploadAnswer.parse(await writeOnly.json()).attachment;

  const readUrl = new URL(chatAttachmentDownloadPath(ref.id), httpOrigin());
  readUrl.searchParams.set("sessionId", sessionId);
  const writeDownload = await fetch(readUrl, {
    headers: { [ACCESS_TOKEN_HEADER]: "write-only" },
  });
  expect(writeDownload.status).toBe(403);

  const readOnlyUpload = await upload(sessionId, Buffer.from("refused"), {
    filename: "b.png",
    token: "read-only",
  });
  expect(readOnlyUpload.status).toBe(403);

  const readOnlyDownload = await fetch(readUrl, {
    headers: { [ACCESS_TOKEN_HEADER]: "read-only" },
  });
  expect(readOnlyDownload.status).toBe(200);
  expect(Buffer.from(await readOnlyDownload.arrayBuffer()).toString()).toBe("bytes");
});

test("a fork clones attachment rows so its images survive deleting the source session", async () => {
  vi.stubEnv("FAKE_PI_RPC_DIALOG", "none");
  const { sessionId } = await chatSession();
  const uploaded = await upload(sessionId, Buffer.from("forked-image"), {
    filename: "fork.png",
  });
  const ref = UploadAnswer.parse(await uploaded.json()).attachment;
  const api = await server.rpc();

  await expect
    .poll(
      async () => {
        try {
          await api.chat.send({
            sessionId,
            text: "fork me",
            mode: "prompt",
            attachmentIds: [ref.id],
          });
          return true;
        } catch (error) {
          const failure = error as { code?: string; data?: { reason?: string } };
          if (failure.code === "CHAT_UNAVAILABLE" && failure.data?.reason === "turn-unconfirmed") {
            return false;
          }
          throw error;
        }
      },
      { timeout: 10_000 },
    )
    .toBe(true);

  await expect
    .poll(async () =>
      (await api.chat.history({ sessionId })).items.some(
        ({ item }) => item.kind === "user-message" && item.turn?.outcome === "settled",
      ),
    )
    .toBe(true);
  const source = await api.chat.history({ sessionId, limit: 20 });
  const itemId = source.items.findLast(({ item }) => item.kind === "assistant-message")!.item.id;
  const fork = await api.chat.fork({ sessionId, itemId, epoch: source.epoch });

  const forked = await api.chat.history({ sessionId: fork.session.id, limit: 20 });
  const user = forked.items.find((entry) => entry.item.kind === "user-message")?.item;
  expect(user).toMatchObject({
    kind: "user-message",
    text: "fork me",
    attachments: [
      {
        mimeType: "image/png",
        filename: "fork.png",
        byteSize: 12,
      },
    ],
  });
  const cloned = user?.kind === "user-message" ? user.attachments![0]! : undefined;
  expect(cloned?.id).not.toBe(ref.id);

  const download = async (targetSessionId: string, id = cloned!.id) => {
    const url = new URL(chatAttachmentDownloadPath(id), httpOrigin());
    url.searchParams.set("sessionId", targetSessionId);
    return fetch(url, { headers: { [ACCESS_TOKEN_HEADER]: server.accessToken } });
  };
  expect((await download(fork.session.id)).status).toBe(200);

  const input = { sessionId, epoch: source.epoch, itemId: user!.id };
  const db = database();
  try {
    const row = db.prepare("SELECT rel_path FROM chat_attachments WHERE id = ?").get(ref.id)!;
    const path = attachmentPath(String(row["rel_path"]));
    renameSync(path, `${path}.missing`);
    try {
      await expect(api.chat.rewind(input)).rejects.toMatchObject({
        code: "CHAT_ATTACHMENT_UNKNOWN",
      });
      expect(await api.chat.history({ sessionId, limit: 20 })).toEqual(source);
    } finally {
      renameSync(`${path}.missing`, path);
    }
  } finally {
    db.close();
  }
  const rewind = await api.chat.rewind(input);
  expect(rewind.restored).toEqual({ text: "fork me", attachments: [ref] });
  expect((await download(sessionId, ref.id)).status).toBe(200);
  await api.sessions.remove({ id: sessionId });
  const afterSourceDeletion = await download(fork.session.id);
  expect(afterSourceDeletion.status).toBe(200);
  expect(Buffer.from(await afterSourceDeletion.arrayBuffer()).toString()).toBe("forked-image");
});

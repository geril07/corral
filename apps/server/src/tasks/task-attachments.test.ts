import type { ChatAttachmentRef } from "@corral/protocol/chat";
import { createAdmissionService } from "../auth/admission.ts";
import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { CHAT_ATTACHMENTS_PATH, Task } from "@corral/protocol/rpc";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { connectRpc } from "../../test/rpc-client.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";

const server = useServer({
  chat: { dialogTimeoutMs: 600, readyTimeoutMs: 4000, exitGraceMs: 400, writerWaitMs: 2000 },
  admissionFactory: ({ accessToken, registry, devices, tickets }) => {
    const base = createAdmissionService({ accessToken, registry, devices, tickets });
    const synthetic = (id: string) =>
      id === "owner-a" || id === "owner-b"
        ? { id, kind: "paired-device" as const, scopes: ["write" as const] }
        : undefined;
    return {
      ...base,
      admitAccessToken(token: string) {
        return synthetic(token) ?? base.admitAccessToken(token);
      },
      resolvePrincipal(id: string) {
        return synthetic(id) ?? base.resolvePrincipal(id);
      },
    };
  },
});
vi.setConfig({ testTimeout: 20_000 });
const agents = useFakeAgents();

const UploadAnswer = z.object({ attachment: z.object({ id: z.string() }) });
const PiCommands = z.array(
  z.object({
    type: z.string(),
    text: z.string().optional(),
    images: z
      .array(z.object({ type: z.string().optional(), data: z.string().optional() }))
      .optional(),
  }),
);

async function upload(
  draftId: string,
  filename: string,
  mimeType: string,
  bytes: string,
  token = server.accessToken,
): Promise<ChatAttachmentRef> {
  const url = new URL(CHAT_ATTACHMENTS_PATH, server.url.replace(/^ws/, "http"));
  url.searchParams.set("draftId", draftId);
  url.searchParams.set("filename", filename);
  const response = await fetch(url, {
    method: "POST",
    headers: { [ACCESS_TOKEN_HEADER]: token, "content-type": mimeType },
    body: new Blob([bytes], { type: mimeType }),
  });
  expect(response.status).toBe(201);
  const answer = UploadAnswer.parse(await response.json());
  return { id: answer.attachment.id, mimeType, filename, byteSize: bytes.length };
}

function commandsPath(agentSessionId: string): string {
  const safe = agentSessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(agents.piRpcHome, `${safe}.commands.json`);
}

async function piCommands(agentSessionId: string) {
  const text = await readFile(commandsPath(agentSessionId), "utf8").catch(() => "");
  return text === "" ? [] : PiCommands.parse(JSON.parse(text));
}

async function waitForPrompt(agentSessionId: string) {
  await expect
    .poll(
      async () =>
        (await piCommands(agentSessionId)).filter((command) => command.type === "prompt").length,
      { timeout: 10_000 },
    )
    .toBe(1);
  return (await piCommands(agentSessionId)).filter((command) => command.type === "prompt");
}

async function sessionOf(api: Awaited<ReturnType<typeof server.rpc>>, taskId: string) {
  const task = (await listTasks(api)).find((candidate) => candidate.id === taskId);
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task?.primarySessionId,
  );
  if (session === undefined) throw new Error("the task has no primary session");
  return session;
}

async function listTasks(api: Awaited<ReturnType<typeof server.rpc>>) {
  const updates = await api.tasks.watch();
  const first = await updates.next();
  await updates.return?.();
  return z.array(Task).parse(first.value);
}

test("a file-only project task starts one pi turn with the file and takes its basename as title", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const ref = await upload("draft-file-only", "notes.txt", "text/plain", "hello");
  const task = await api.tasks.create({
    projectId: project.id,
    agent: { kind: "pi", view: "chat" },
    attachmentIds: [ref.id],
    workspace: { type: "main-worktree" },
  });

  expect(task).toMatchObject({ title: "notes.txt", titleSource: "seed", prompt: null });
  const session = await sessionOf(api, task.id);
  const prompts = await waitForPrompt(session.agentSessionId!);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.text).toContain("Attached file: notes.txt");
  expect(prompts[0]?.images).toBeUndefined();

  const history = await api.chat.history({ sessionId: session.id, limit: 20 });
  const user = history.items.find((entry) => entry.item.kind === "user-message")?.item;
  expect(user).toMatchObject({
    kind: "user-message",
    text: "",
    attachments: [{ id: ref.id, filename: "notes.txt", mimeType: "text/plain" }],
  });
  // One prompt is the whole first turn; no follow-up prompt was sent.
  expect(
    (await piCommands(session.agentSessionId!)).filter((entry) => entry.type === "prompt"),
  ).toHaveLength(1);
});

test("an explicit title survives attachments and a file-only first turn", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const ref = await upload("draft-explicit-title", "notes.txt", "text/plain", "hello");
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Chosen title",
    agent: { kind: "pi", view: "chat" },
    attachmentIds: [ref.id],
    workspace: { type: "main-worktree" },
  });
  expect(task).toMatchObject({ title: "Chosen title", titleSource: "user", prompt: null });
});

test("a mixed text, image and file first turn reaches pi with exactly those references", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const image = await upload("draft-mixed", "shot.png", "image/png", "png-bytes");
  const file = await upload("draft-mixed", "notes.txt", "text/plain", "hello");
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "Look at both",
    agent: { kind: "pi", view: "chat" },
    attachmentIds: [image.id, file.id],
    workspace: { type: "main-worktree" },
  });
  const session = await sessionOf(api, task.id);
  const prompts = await waitForPrompt(session.agentSessionId!);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.text).toContain("Look at both");
  expect(prompts[0]?.text).toContain("Attached file: notes.txt");
  expect(prompts[0]?.images).toHaveLength(1);
  expect(prompts[0]?.images?.[0]?.type).toBe("image");

  const history = await api.chat.history({ sessionId: session.id, limit: 20 });
  const user = history.items.find((entry) => entry.item.kind === "user-message")?.item;
  expect(user).toMatchObject({
    kind: "user-message",
    text: "Look at both",
    attachments: [{ id: image.id }, { id: file.id }],
  });
  expect(
    user?.kind === "user-message" ? user.attachments?.map((attachment) => attachment.id) : [],
  ).toEqual([image.id, file.id]);
  expect(
    (await piCommands(session.agentSessionId!)).filter((entry) => entry.type === "prompt"),
  ).toHaveLength(1);
});

test("a file-only scratch task starts one pi turn named by its file", async () => {
  const api = await server.rpc();
  const ref = await upload("draft-scratch", "screenshot.png", "image/png", "png-bytes");
  const task = await api.tasks.create({
    projectId: null,
    agent: { kind: "pi", view: "chat" },
    attachmentIds: [ref.id],
    workspace: { type: "scratch" },
  });
  expect(task).toMatchObject({ title: "screenshot.png", projectId: null, prompt: null });
  const session = await sessionOf(api, task.id);
  expect(session.view).toBe("chat");
  const prompts = await waitForPrompt(session.agentSessionId!);
  expect(prompts[0]?.images).toHaveLength(1);
});

test("another principal and an unknown id are refused before a task is recorded", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const ref = await upload("draft-owner", "notes.txt", "text/plain", "hello", "owner-a");
  const owner = await connectRpc(server.url, "owner-a");
  const other = await connectRpc(server.url, "owner-b");

  await expect(
    other.api.tasks.create({
      projectId: project.id,
      agent: { kind: "pi", view: "chat" },
      attachmentIds: [ref.id],
      workspace: { type: "main-worktree" },
    }),
  ).rejects.toMatchObject({ code: "CHAT_ATTACHMENT_UNKNOWN", data: { id: ref.id } });

  await expect(
    api.tasks.create({
      projectId: project.id,
      agent: { kind: "pi", view: "chat" },
      attachmentIds: ["no-such-upload"],
      workspace: { type: "main-worktree" },
    }),
  ).rejects.toMatchObject({ code: "CHAT_ATTACHMENT_UNKNOWN", data: { id: "no-such-upload" } });

  expect((await listTasks(api)).filter((task) => task.projectId === project.id)).toHaveLength(0);

  // The refused upload still belongs to its owner and can be used by it.
  const task = await owner.api.tasks.create({
    projectId: project.id,
    agent: { kind: "pi", view: "chat" },
    attachmentIds: [ref.id],
    workspace: { type: "main-worktree" },
  });
  expect(task.primarySessionId).not.toBeNull();
});

test("a wrong owner cannot receive the task recorded for the first owner", async () => {
  const { project } = await addProject(server);
  const owner = await connectRpc(server.url, "owner-a");
  const other = await connectRpc(server.url, "owner-b");
  const ref = await upload("draft-owner-idempotent", "notes.txt", "text/plain", "hello", "owner-a");
  const input = {
    projectId: project.id,
    agent: { kind: "pi" as const, view: "chat" as const },
    attachmentIds: [ref.id],
    workspace: { type: "main-worktree" as const },
  };
  const recorded = await owner.api.tasks.create(input);

  await expect(other.api.tasks.create(input)).rejects.toMatchObject({
    code: "CHAT_ATTACHMENT_UNKNOWN",
    data: { id: ref.id },
  });
  expect(
    (await listTasks(await server.rpc())).filter((task) => task.projectId === project.id),
  ).toHaveLength(1);
  expect(recorded.primarySessionId).not.toBeNull();
});

test("two concurrent creates with the same staged files return one recorded task", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const other = await connectRpc(server.url, server.accessToken);
  const ref = await upload("draft-concurrent", "notes.txt", "text/plain", "hello");
  const input = {
    projectId: project.id,
    agent: { kind: "pi" as const, view: "chat" as const },
    attachmentIds: [ref.id],
    workspace: { type: "main-worktree" as const },
  };
  const [first, second] = await Promise.all([
    api.tasks.create(input),
    other.api.tasks.create(input),
  ]);
  expect(second.id).toBe(first.id);
  expect((await listTasks(api)).filter((task) => task.projectId === project.id)).toHaveLength(1);

  const session = await sessionOf(api, first.id);
  await waitForPrompt(session.agentSessionId!);
  await expect
    .poll(
      async () =>
        (await piCommands(session.agentSessionId!)).filter((entry) => entry.type === "prompt")
          .length,
      { timeout: 10_000 },
    )
    .toBe(1);
});

test("a repeated create with the same files returns the recorded task and sends no second prompt", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const ref = await upload("draft-retry", "notes.txt", "text/plain", "hello");
  const input = {
    projectId: project.id,
    agent: { kind: "pi" as const, view: "chat" as const },
    attachmentIds: [ref.id],
    workspace: { type: "main-worktree" as const },
  };
  const first = await api.tasks.create(input);
  const second = await api.tasks.create(input);
  expect(second.id).toBe(first.id);
  expect((await listTasks(api)).filter((task) => task.projectId === project.id)).toHaveLength(1);

  const session = await sessionOf(api, first.id);
  await waitForPrompt(session.agentSessionId!);
  await expect
    .poll(
      async () =>
        (await piCommands(session.agentSessionId!)).filter((entry) => entry.type === "prompt")
          .length,
      { timeout: 10_000 },
    )
    .toBe(1);
});

import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { CHAT_ATTACHMENTS_PATH } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";

const server = useServer();
vi.setConfig({ testTimeout: 20_000 });
const agents = useFakeAgents();

const UploadAnswer = z.object({ attachment: z.object({ id: z.string() }) });

async function upload(filename: string, bytes: string) {
  const url = new URL(CHAT_ATTACHMENTS_PATH, server.url.replace(/^ws/, "http"));
  url.searchParams.set("draftId", `draft-${filename}`);
  url.searchParams.set("filename", filename);
  const response = await fetch(url, {
    method: "POST",
    headers: { [ACCESS_TOKEN_HEADER]: server.accessToken, "content-type": "text/plain" },
    body: new Blob([bytes], { type: "text/plain" }),
  });
  expect(response.status).toBe(201);
  return UploadAnswer.parse(await response.json()).attachment.id;
}

test("a pre-claim launch failure claims its files and retry sends them on a new model", async () => {
  const api = await server.rpc();
  const ref = await upload("notes.txt", "hello");
  // The invalid model is refused before the session row exists, so the staged files are still
  // unclaimed when the task keeps its failed session.
  const task = await api.tasks.create({
    projectId: null,
    agent: { kind: "pi", view: "chat", model: "not a model" },
    attachmentIds: [ref],
    workspace: { type: "scratch" },
  });
  const failed = (await sessionsOf(api)).find((session) => session.taskId === task.id);
  expect(failed).toMatchObject({
    state: "stopped",
    pendingFirstTurn: { text: "", attachmentIds: [ref], target: { kind: "pi", model: null } },
  });

  await api.chat.retryFirstTurn({
    sessionId: failed!.id,
    target: {
      kind: "pi",
      profileId: null,
      profileRevision: null,
      model: { provider: "stub", id: "stub-2" },
      level: "high",
    },
  });

  await expect
    .poll(
      async () => {
        const history = await api.chat.history({ sessionId: failed!.id, limit: 20 });
        return history.items.map((entry) => entry.item.kind);
      },
      { timeout: 10_000 },
    )
    .toContain("user-message");
  const history = await api.chat.history({ sessionId: failed!.id, limit: 20 });
  const user = history.items.find((entry) => entry.item.kind === "user-message")?.item;
  expect(user).toMatchObject({ kind: "user-message", text: "", attachments: [{ id: ref }] });
  const running = (await sessionsOf(api)).find((session) => session.id === failed!.id);
  expect(running).toMatchObject({
    state: "running",
    pendingFirstTurn: null,
    launch: { model: "stub-2", provider: "stub" },
  });
  const launched = await agents.launches();
  expect(launched.filter((entry) => entry.agent === "pi")).toHaveLength(1);
});

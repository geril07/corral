import type { ChatItem } from "@corral/protocol/chat";
import { expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { cleanup } from "vitest-browser-react";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";

/** A valid 1×1 PNG, so Chromium decodes and lays out the inline preview. */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

const { newClient } = realServerClients();

function imageFile(name = "shot.png"): File {
  return new File([PNG], name, { type: "image/png" });
}

function transferOf(file: File): DataTransfer {
  const transfer = new DataTransfer();
  transfer.items.add(file);
  return transfer;
}

async function openAttachmentsChat(name = "attachments"): Promise<{
  client: ReturnType<typeof newClient>;
  sessionId: string;
}> {
  const client = newClient();
  const repo = await createGitRepo(name);
  await vi.waitFor(async () => {
    try {
      await client.connection.api.server.info();
    } catch {
      throw new Error("the client is not connected yet");
    }
  });
  const api = client.connection.api;
  const project = await api.projects.add({ path: repo });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Attachments",
    agent: { kind: "pi", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  if (task.primarySessionId === null) throw new Error("the task has no chat session");
  await renderApp(client);
  await vi.waitFor(() => expect(client.tasks.getSnapshot().loaded).toBe(true));
  const message = page.getByRole("textbox", { name: "Message" });
  if (document.querySelector('form[aria-label="Chat message"]') === null) {
    await page
      .getByRole("button", { name: /Attachments/ })
      .first()
      .click();
  }
  await expect.element(message).toBeVisible();
  return { client, sessionId: task.primarySessionId };
}

function composer(): HTMLElement {
  const form = document.querySelector('form[aria-label="Chat message"]');
  if (!(form instanceof HTMLElement)) throw new Error("the composer form is missing");
  return form;
}

function drop(file: File): void {
  composer().dispatchEvent(
    new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transferOf(file),
    }),
  );
}

test("a dropped image previews, sends with the message, and survives a cold open", async () => {
  const { client, sessionId } = await openAttachmentsChat("attachments-first");
  const textarea = page.getByRole("textbox", { name: "Message" });
  await textarea.click();

  // A dropped screenshot becomes a removable chip before anything is sent.
  drop(imageFile("pasted.png"));
  await expect.element(page.getByRole("button", { name: "Remove pasted.png" })).toBeVisible();
  await page.getByRole("button", { name: "Remove pasted.png" }).click();
  await expect.element(page.getByRole("group", { name: "Attached files" })).not.toBeInTheDocument();

  // Dropping a file on the composer shows the same chip; then it goes with the message.
  drop(imageFile());
  await expect.element(page.getByRole("button", { name: "Remove shot.png" })).toBeVisible();
  await textarea.fill("see the screenshot");
  await page.getByRole("button", { name: "Send" }).click();
  await expect
    .element(page.getByRole("article", { name: "Your message" }).getByRole("img"))
    .toBeVisible();

  const api = client.connection.api;
  const history = await api.chat.history({ sessionId, limit: 20 });
  const user = history.items.find(
    (entry): entry is { seq: number; item: Extract<ChatItem, { kind: "user-message" }> } =>
      entry.item.kind === "user-message",
  );
  expect(user?.item.text).toBe("see the screenshot");
  expect(user?.item.attachments).toHaveLength(1);
  expect(user?.item.attachments?.[0]?.filename).toBe("shot.png");
  // `chat.history` reads the persisted `chat_items` payload: bytes must never be in it.
  expect(JSON.stringify(user)).not.toContain("data:");
  expect(JSON.stringify(user)).not.toContain("base64");

  // A cold open reads the same row from SQLite and fetches the image again from the endpoint.
  await api.sessions.stop({ id: sessionId });
  await cleanup();
  await renderApp(client);
  if (document.querySelector('form[aria-label="Chat message"]') === null) {
    await page
      .getByRole("button", { name: /Attachments/ })
      .first()
      .click();
  }
  await expect
    .element(page.getByRole("article", { name: "Your message" }).getByRole("img"))
    .toBeVisible();
  await expect.element(page.getByText("see the screenshot")).toBeVisible();
});

test("the attach button's file input attaches a selected file as a chip", async () => {
  await openAttachmentsChat("attachments-second");
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();

  // The button opens the native picker; the input it targets is the path a selection takes.
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("the attachment input is missing");
  const picked = new DataTransfer();
  picked.items.add(imageFile("picked.png"));
  input.files = picked.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("button", { name: "Remove picked.png" })).toBeVisible();
});

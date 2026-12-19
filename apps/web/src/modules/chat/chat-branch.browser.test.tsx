import { createChatAttachmentClient } from "@corral/client/chat-attachments";
import type { CorralClient } from "@corral/client/corral-client";
import type { Session, Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createGitRepo } from "../../../test/git-repo.ts";
import { expectPromptValue, readPromptValue } from "../../../test/prompt-value.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";

const { newClient } = realServerClients();

interface Seeded {
  client: CorralClient;
  task: Task;
  primary: Session;
  href: string;
}

async function seedChat(title: string): Promise<Seeded> {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const { api } = client.connection;
  const project = await api.projects.add({ path: await createGitRepo("repo") });
  const task = await api.tasks.create({
    projectId: project.id,
    title,
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const primary = await vi.waitFor(() => {
    const found = client.sessions
      .getSnapshot()
      .sessions.find((session) => session.id === task.primarySessionId);
    if (found === undefined) throw new Error("the primary session was not created");
    return found;
  });
  return {
    client,
    task,
    primary,
    href: `/?project=${project.id}&task=${task.id}`,
  };
}

type ChatApi = CorralClient["connection"]["api"];

/** The wire code on a refused call, or `undefined` when the error is not an RPC refusal. */
function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Answers the fake pi's confirm dialog. Its normal script asks one after every turn, which is a
 * real chat surface; the test resolves it so the next prompt starts a new turn.
 */
async function answerPendingRequest(api: ChatApi, sessionId: string) {
  const history = await api.chat.history({ sessionId });
  const pending = history.items.find(
    (entry) => entry.item.kind === "user-request" && entry.item.status === "pending",
  );
  if (pending === undefined) return false;
  await api.chat.respond({ sessionId, requestId: pending.item.id, value: true });
  return true;
}

/** Waits for the session's live turn to leave `working`, through the stream the UI itself uses. */
async function waitSettled(api: ChatApi, sessionId: string) {
  const stream = await api.chat.watch({ sessionId });
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- one stream message at a time
      const next = await iterator.next();
      if (next.done === true) return;
      const message = next.value;
      const state =
        message.type === "snapshot"
          ? message.snapshot.state
          : message.type === "event" && message.event.type === "state"
            ? message.event.state
            : undefined;
      if (state === undefined) continue;
      if (state.turn !== "working") return;
    }
  } finally {
    await iterator.return?.();
  }
}

async function sendPrompt(
  seeded: Seeded,
  text: string,
  attachmentIds: string[] = [],
): Promise<void> {
  const { api } = seeded.client.connection;
  // A chat frontend that is still hydrating refuses the first prompt, and a fake agent's confirm
  // dialog keeps the turn open; both are launch/turn states, so wait on the observable signal.
  await expect
    .poll(async () => {
      if (await answerPendingRequest(api, seeded.primary.id)) return "retry";
      try {
        await api.chat.send({ sessionId: seeded.primary.id, text, attachmentIds, mode: "prompt" });
        return "sent";
      } catch (error) {
        if (errorCode(error) === "CHAT_UNAVAILABLE") return "waiting";
        throw error;
      }
    })
    .toBe("sent");
  await expect
    .poll(async () => {
      const history = await api.chat.history({ sessionId: seeded.primary.id });
      return history.items.some(
        (entry) => entry.item.kind === "user-message" && entry.item.text === text,
      );
    })
    .toBe(true);
  await vi.waitFor(async () => {
    if (!(await answerPendingRequest(api, seeded.primary.id)))
      throw new Error("the confirm dialog has not appeared yet");
  });
  await waitSettled(api, seeded.primary.id);
}

test("the one sidebar search jumps to a matching transcript row and highlights it", async () => {
  const seeded = await seedChat("Alpha");
  await sendPrompt(seeded, "zebrasearch first prompt");
  // A tall second turn pushes the first prompt above the transcript's viewport.
  await sendPrompt(
    seeded,
    `zebrasearch second prompt\n${Array.from(
      { length: 60 },
      (_, index) => `filler line ${index}`,
    ).join("\n")}`,
  );
  await renderApp(newClient(), [seeded.href]);
  const transcript = page.getByRole("log", { name: "Chat transcript" });
  await expect.element(transcript).toBeVisible();

  // The hit is genuinely off screen before the jump: a pass without navigation would not show it.
  const target = page.getByText("zebrasearch first prompt");
  const inTranscript = () => {
    const box = transcript.element().getBoundingClientRect();
    return target.elements().some((element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > box.top && rect.top < box.bottom;
    });
  };
  expect(inTranscript()).toBe(false);

  await page.getByRole("button", { name: "Search tasks and messages" }).click();
  const search = page.getByRole("combobox", { name: "Search tasks and messages" });
  await expect.poll(() => document.activeElement === search.element()).toBe(true);
  await search.fill("zebrasearch first");
  await page.getByRole("option", { name: /zebrasearch first prompt/ }).click();

  await expect.poll(inTranscript).toBe(true);
  await expect
    .poll(
      () =>
        [...(CSS.highlights.get("chat-current") ?? [])]
          .find((range) => range instanceof Range)
          ?.cloneContents().textContent,
    )
    .toBe("zebrasearch first");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => CSS.highlights.has("chat-current")).toBe(false);
  expect(inTranscript()).toBe(true);
});

test("Fork from this response creates a new task with the copied conversation and leaves the source", async () => {
  const seeded = await seedChat("Alpha");
  await sendPrompt(seeded, "zebrafork first prompt");
  await sendPrompt(seeded, "zebrafork second prompt");
  await renderApp(newClient(), [seeded.href]);
  await expect.element(page.getByText("zebrafork second prompt")).toBeVisible();

  // A message's actions stay quiet until its message is hovered or holds the keyboard.
  await userEvent.hover(page.getByRole("article", { name: "Agent message" }).first());
  await page.getByRole("button", { name: "Fork from this response" }).first().click();

  await expect.element(page.getByRole("heading", { name: "Alpha (fork)" })).toBeVisible();
  await expect.element(page.getByText("zebrafork first prompt")).toBeVisible();
  await expect.element(page.getByText("zebrafork second prompt")).not.toBeInTheDocument();
  const composer = page.getByRole("form", { name: "Chat message" });
  await expect.element(composer.getByText("Stub One", { exact: true })).toBeVisible();
  await expect.element(composer.getByText("Default", { exact: true })).toBeVisible();
});

test("Edit from here confirms the conversation-only change and returns the prompt to the composer", async () => {
  const seeded = await seedChat("Alpha");
  await sendPrompt(seeded, "zebrarewind first prompt");
  await sendPrompt(seeded, "zebrarewind second prompt");
  await renderApp(newClient(), [seeded.href]);
  await expect.element(page.getByText("zebrarewind second prompt")).toBeVisible();

  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("draft");
  await userEvent.hover(page.getByText("zebrarewind second prompt"));
  await page.getByRole("button", { name: "Edit from here" }).nth(1).click();
  await expect
    .element(
      page.getByText(
        "Removes this prompt and everything after it. Working files and Git remain unchanged.",
      ),
    )
    .toBeVisible();
  await page.getByRole("alertdialog").getByRole("button", { name: "Edit from here" }).click();

  await expect.element(page.getByText("zebrarewind first prompt")).toBeVisible();
  await expect
    .element(
      page.getByRole("log", { name: "Chat transcript" }).getByText("zebrarewind second prompt"),
    )
    .not.toBeInTheDocument();
  await expectPromptValue(
    page.getByRole("textbox", { name: "Message" }),
    "draft\n\nzebrarewind second prompt",
  );
  await expect.element(composer).toHaveFocus();
  const field = composer.element();
  const selection = window.getSelection();
  expect(selection?.isCollapsed).toBe(true);
  const range = document.createRange();
  range.selectNodeContents(field);
  if (selection?.anchorNode && selection.anchorOffset !== undefined) {
    range.setEnd(selection.anchorNode, selection.anchorOffset);
  }
  expect(readPromptValue(field)).toBe("draft\n\nzebrarewind second prompt");
  expect(range.toString().replace(/\n/g, "")).toBe(readPromptValue(field).replace(/\n/g, ""));
});

function image(name: string) {
  return new File(
    [
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        ),
        (c) => c.charCodeAt(0),
      ),
    ],
    name,
    { type: "image/png" },
  );
}

test("an attachment-only edit retains the draft and both file sets across task switches", async () => {
  const seeded = await seedChat("Source");
  const api = seeded.client.connection.api;
  const attachment = await createChatAttachmentClient(seeded.client.server).upload(
    seeded.primary.id,
    image("history.png"),
  );
  await sendPrompt(seeded, "", [attachment.id]);
  await api.tasks.create({
    projectId: seeded.task.projectId,
    title: "Other",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  await renderApp(newClient(), [seeded.href]);
  const field = page.getByRole("textbox", { name: "Message" });
  await field.fill("draft");
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(image("draft.png"));
  field
    .element()
    .dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  const chip = page.getByRole("button", { name: "Remove draft.png" });
  await expect.element(chip).toBeVisible();
  await page.getByRole("button", { name: /Other/ }).first().click();
  await expect.element(chip).not.toBeInTheDocument();
  await page
    .getByRole("button", { name: /Source/ })
    .first()
    .click();
  await expect.element(chip).toBeVisible();
  await userEvent.hover(page.getByRole("article", { name: "Your message" }));
  await page.getByRole("button", { name: "Edit from here" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Edit from here" }).click();
  await expect.element(page.getByRole("button", { name: "Remove history.png" })).toBeVisible();
  await expect.element(chip).toBeVisible();
  // Dropping an image into a non-empty prompt keeps the text and inserts its inline image chip.
  await expect
    .poll(() => readPromptValue(field.element()))
    .toMatch(/^draft !\[draft\.png\]\(corral-context:\/\/v1\/image\/[^)]+\)\s*$/);
});

/** Hold one write at the transport boundary while keeping the real task and transcript watches. */
function withBranch(
  client: CorralClient,
  overrides: Partial<Pick<ChatApi["chat"], "fork" | "rewind">>,
): CorralClient {
  const chat = new Proxy(client.connection.api.chat, {
    get: (target, key) => Reflect.get(overrides, key) ?? Reflect.get(target, key),
  });
  const api = new Proxy(client.connection.api, {
    get: (target, key) => (key === "chat" ? chat : Reflect.get(target, key)),
  });
  return { ...client, connection: { ...client.connection, api } };
}

test("a pending fork cannot double-submit or take navigation away from another task", async () => {
  const seeded = await seedChat("Source");
  await sendPrompt(seeded, "fork once");
  const api = seeded.client.connection.api;
  await api.tasks.create({
    projectId: seeded.task.projectId,
    title: "Destination",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const gate = Promise.withResolvers<void>();
  const fork = vi.fn<ChatApi["chat"]["fork"]>(async (input) => {
    await gate.promise;
    return api.chat.fork(input);
  });
  await renderApp(withBranch(newClient(), { fork }), [seeded.href]);
  const button = page.getByRole("button", { name: "Fork from this response" });
  await userEvent.hover(page.getByRole("article", { name: "Agent message" }).first());
  await button.click();
  await expect.element(button).toBeDisabled();
  const control = button.element();
  if (!(control instanceof HTMLButtonElement)) throw new Error("Missing fork button");
  control.click();
  expect(fork).toHaveBeenCalledTimes(1);
  await page
    .getByRole("button", { name: /Destination/ })
    .first()
    .click();
  const destination = page.getByRole("heading", { name: "Destination" });
  await expect.element(destination).toBeVisible();
  gate.resolve();
  await fork.mock.results[0]?.value;
  await expect.element(page.getByRole("button", { name: /Source \(fork\)/ }).first()).toBeVisible();
  await expect.element(destination).toBeVisible();
});

test("rewind waits for confirmation and keeps a refusal in the dialog", async () => {
  const seeded = await seedChat("Source");
  await sendPrompt(seeded, "keep this");
  const gate = Promise.withResolvers<never>();
  await renderApp(withBranch(newClient(), { rewind: () => gate.promise }), [seeded.href]);
  await userEvent.hover(page.getByText("keep this"));
  await page.getByRole("button", { name: "Edit from here" }).click();
  const dialog = page.getByRole("alertdialog");
  const confirm = dialog.getByRole("button", { name: "Edit from here" });
  await confirm.click();
  await expect.element(confirm).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).toBeVisible();
  gate.reject(
    Object.assign(new Error("CHAT_REWIND_QUEUE_PENDING"), {
      defined: true,
      code: "CHAT_REWIND_QUEUE_PENDING",
      data: { message: "Resolve the queue first." },
    }),
  );
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("Resolve the queue first.");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByText("keep this")).toBeVisible();
});

import type { CorralClient } from "@corral/client/corral-client";
import type { Session, Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createGitRepo } from "../../../test/git-repo.ts";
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

async function sendPrompt(seeded: Seeded, text: string): Promise<void> {
  const { api } = seeded.client.connection;
  // A chat frontend that is still hydrating refuses the first prompt, and a fake agent's confirm
  // dialog keeps the turn open; both are launch/turn states, so wait on the observable signal.
  await expect
    .poll(async () => {
      if (await answerPendingRequest(api, seeded.primary.id)) return "retry";
      try {
        await api.chat.send({ sessionId: seeded.primary.id, text, mode: "prompt" });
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

  // The jump reaches the row and leaves it highlighted and inside the viewport.
  await expect
    .poll(() => {
      const row = document.querySelector('[data-highlight="true"]');
      if (!(row instanceof HTMLElement)) return false;
      const box = transcript.element().getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      return (
        (row.textContent?.includes("zebrasearch first prompt") ?? false) &&
        rect.bottom > box.top &&
        rect.top < box.bottom
      );
    })
    .toBe(true);
  expect(inTranscript()).toBe(true);
});

test("Fork from here creates a new task with the copied conversation and leaves the source", async () => {
  const seeded = await seedChat("Alpha");
  await sendPrompt(seeded, "zebrafork first prompt");
  await sendPrompt(seeded, "zebrafork second prompt");
  await renderApp(newClient(), [seeded.href]);
  await expect.element(page.getByText("zebrafork second prompt")).toBeVisible();

  // A message's actions stay quiet until its message is hovered or holds the keyboard.
  await userEvent.hover(page.getByText("zebrafork first prompt"));
  await page.getByRole("button", { name: "Fork from here" }).first().click();

  await expect.element(page.getByRole("heading", { name: "Alpha (fork)" })).toBeVisible();
  await expect.element(page.getByText("zebrafork first prompt")).toBeVisible();
  await expect.element(page.getByText("zebrafork second prompt")).not.toBeInTheDocument();
});

test("Rewind to here confirms the conversation-only change and returns the prompt to the composer", async () => {
  const seeded = await seedChat("Alpha");
  await sendPrompt(seeded, "zebrarewind first prompt");
  await sendPrompt(seeded, "zebrarewind second prompt");
  await renderApp(newClient(), [seeded.href]);
  await expect.element(page.getByText("zebrarewind second prompt")).toBeVisible();

  await userEvent.hover(page.getByText("zebrarewind second prompt"));
  await page.getByRole("button", { name: "Rewind to here" }).nth(1).click();
  await expect
    .element(page.getByText("Rewinds conversation history only; workspace files are unchanged."))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Rewind", exact: true }));

  await expect.element(page.getByText("zebrarewind first prompt")).toBeVisible();
  await expect.element(page.getByText("zebrarewind second prompt")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("textbox", { name: "Message" }))
    .toHaveValue("zebrarewind second prompt");
});

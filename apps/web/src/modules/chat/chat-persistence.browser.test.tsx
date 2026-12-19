import { createChatStore, type ChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import { Store } from "@corral/client/store";
import type { ChatItem, ChatSequencedItem, ChatStreamMessage } from "@corral/protocol/chat";
import type { ChatHistoryInput, ChatHistoryOutput, ChatWatchInput } from "@corral/protocol/rpc";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

const stores: ChatStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function buildPagedHistory(total: number): ChatSequencedItem[] {
  const items: ChatSequencedItem[] = [];
  for (let seq = 1; seq <= total; seq += 1) {
    const item: ChatItem =
      seq % 2 === 1
        ? { kind: "user-message", id: `u-${seq}`, text: `Turn ${seq}: persisted user prompt` }
        : {
            kind: "assistant-message",
            id: `a-${seq}`,
            text: `Turn ${seq}: persisted assistant reply with enough content to fill a row cleanly.`,
            streaming: false,
          };
    items.push({ seq, item });
  }
  return items;
}

function pageFrom(
  all: readonly ChatSequencedItem[],
  input: ChatHistoryInput,
  limit = input.limit ?? 50,
): ChatHistoryOutput {
  const filtered =
    input.beforeSeq === undefined ? all : all.filter((entry) => entry.seq < input.beforeSeq!);
  const hasOlder = filtered.length > limit;
  const slice = hasOlder ? filtered.slice(filtered.length - limit) : [...filtered];
  return {
    epoch: "epoch-persisted",
    items: slice,
    hasOlder,
    oldestSeq: slice[0]?.seq ?? null,
    newestSeq: slice[slice.length - 1]?.seq ?? null,
  };
}

function scrollNode(): HTMLElement {
  const timeline = document.querySelector('[data-testid="chat-timeline"]');
  if (!(timeline instanceof HTMLElement)) throw new Error("chat timeline missing");
  return timeline;
}

test("cold open renders persisted history without calling chat.watch, and sending resumes and streams into the tail", async () => {
  const all = buildPagedHistory(4);
  const connection = new Store<ConnectionState>({ status: "connected" });
  const historyCalls: ChatHistoryInput[] = [];
  const watchCalls: ChatWatchInput[] = [];
  let pushLive: ((msg: ChatStreamMessage) => void) | undefined;
  let endLive: (() => void) | undefined;

  const store = createChatStore(
    {
      state: connection,
      history: async (input) => {
        historyCalls.push(input);
        return pageFrom(all, input);
      },
      watch: async (input, signal) => {
        watchCalls.push(input);
        const queue: ChatStreamMessage[] = [];
        let wake: (() => void) | undefined;
        let done = false;
        pushLive = (msg) => {
          queue.push(msg);
          wake?.();
        };
        endLive = () => {
          done = true;
          wake?.();
        };
        signal?.addEventListener("abort", () => {
          done = true;
          wake?.();
        });
        return {
          async *[Symbol.asyncIterator]() {
            while (!done) {
              const next = queue.shift();
              if (next === undefined) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- wait for pushed live message
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
                wake = undefined;
                continue;
              }
              yield next;
            }
          },
        };
      },
    },
    "sess-cold",
    { watch: false },
  );
  stores.push(store);

  const sent: string[] = [];
  await render(
    <div className="h-screen w-full">
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        stopped={{}}
        files={NO_FILES}
        onSend={async (text) => {
          sent.push(text);
          // Simulate server auto-resume transitioning the session to running.
          store.setWatching(true);
          await vi.waitFor(() => expect(pushLive).toBeDefined());
          const newUser: ChatItem = { kind: "user-message", id: "u-5", text };
          const newReply: ChatItem = {
            kind: "assistant-message",
            id: "a-6",
            text: "Resumed ",
            streaming: true,
          };
          pushLive!({
            type: "snapshot",
            snapshot: {
              epoch: "epoch-persisted",
              sequence: 1,
              state: { ...IDLE_CHAT, turn: "working" },
              items: [...all, { seq: 5, item: newUser }, { seq: 6, item: newReply }],
              hasOlder: false,
              oldestSeq: 1,
              subagents: [],
            },
          });
          pushLive!({
            type: "event",
            sequence: 2,
            event: { type: "delta", itemId: "a-6", text: "and streaming!" },
          });
          pushLive!({
            type: "event",
            sequence: 3,
            event: {
              type: "item",
              item: { ...newReply, text: "Resumed and streaming!", streaming: false },
            },
          });
          pushLive!({
            type: "event",
            sequence: 4,
            event: { type: "state", state: { ...IDLE_CHAT, turn: "settled" } },
          });
        }}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );

  // Cold open: persisted items render immediately via `chat.history` with zero `chat.watch` calls.
  await expect.element(page.getByText("Turn 1: persisted user prompt")).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Turn 4: persisted assistant reply with enough content to fill a row cleanly.",
      ),
    )
    .toBeVisible();
  expect(historyCalls).toEqual([{ sessionId: "sess-cold" }]);
  expect(watchCalls).toHaveLength(0);

  // Composer is usable on the stopped chat; submitting triggers auto-resume and streams the reply.
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.click(composer);
  await userEvent.type(composer, "Continue work{Enter}");

  await vi.waitFor(() => expect(sent).toEqual(["Continue work"]));
  expect(watchCalls).toHaveLength(1);
  await expect.element(page.getByText("Continue work")).toBeVisible();
  await expect.element(page.getByText("Resumed and streaming!")).toBeVisible();
  endLive?.();
});

test("scrolling to the top of a multi-page transcript loads older pages without moving the row being read", async () => {
  const all = buildPagedHistory(120);
  const connection = new Store<ConnectionState>({ status: "connected" });
  const historyCalls: ChatHistoryInput[] = [];
  let releaseOlder: (() => void) | undefined;

  const store = createChatStore(
    {
      state: connection,
      history: async (input) => {
        historyCalls.push(input);
        if (input.beforeSeq === 71) {
          // Hold the older page so the anchor can be read while only the first page is laid out.
          return new Promise<ChatHistoryOutput>((resolve) => {
            releaseOlder = () => resolve(pageFrom(all, input, 20));
          });
        }
        return pageFrom(all, input);
      },
      watch: async () => {
        throw new Error("watch must not be called in cold history test");
      },
    },
    "sess-paged",
    { watch: false },
  );
  stores.push(store);

  await render(
    <div className="h-screen w-full">
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        stopped={{}}
        files={NO_FILES}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );

  // First page (50 newest items: seq 71..120) loads automatically.
  await vi.waitFor(() => expect(store.getSnapshot().items).toHaveLength(50));
  expect(store.getSnapshot().hasOlder).toBe(true);
  expect(store.getSnapshot().oldestSeq).toBe(71);

  // Scroll to the top of the transcript to trigger backward pagination.
  const scroller = scrollNode();
  await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight));
  // Move through the page first, the way a reader scrolls: rows above the viewport get measured
  // instead of staying at the list's estimate.
  for (let top = scroller.scrollTop; top > 200; top -= 400) {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    // oxlint-disable-next-line no-await-in-loop -- each step has to render and measure before the next
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
  await vi.waitFor(() => expect(releaseOlder).toBeDefined());

  // The row at the top edge is the reader's place; record where it sits in the viewport.
  const anchor = page.getByText("Turn 71: persisted user prompt");
  await expect.element(anchor).toBeVisible();
  const anchorOffset = () =>
    anchor.element().getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const before = anchorOffset();

  releaseOlder!();

  // Second page (seq 51..70) is fetched and prepended without losing scroll position.
  await vi.waitFor(() => expect(store.getSnapshot().items).toHaveLength(70));
  expect(historyCalls).toEqual([
    { sessionId: "sess-paged" },
    { sessionId: "sess-paged", beforeSeq: 71 },
  ]);
  expect(store.getSnapshot().oldestSeq).toBe(51);
  expect(store.getSnapshot().hasOlder).toBe(true);
  // The same row stays at the same viewport position; measured rows land within a few pixels and
  // any jump to another line moves it by a whole row.
  const offset = anchorOffset();
  expect(Math.abs(offset - before)).toBeLessThanOrEqual(4);
});

test("switching to an existing chat never shows a placeholder model before the snapshot arrives", async () => {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const gate = Promise.withResolvers<void>();
  const model = { provider: "stub", id: "stub-1", name: "Stub One" };
  const store = createChatStore(
    {
      state: connection,
      watch: async (_input, signal) => {
        await gate.promise;
        return (async function* (): AsyncGenerator<ChatStreamMessage> {
          if (signal?.aborted) return;
          yield {
            type: "snapshot",
            snapshot: {
              epoch: "epoch-existing",
              sequence: 0,
              state: { ...IDLE_CHAT, model, models: [model] },
              items: [],
              hasOlder: false,
              oldestSeq: null,
              subagents: [],
            },
          };
        })();
      },
    },
    "sess-existing",
  );
  stores.push(store);

  await render(
    <div className="h-screen w-full">
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={NO_FILES}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );

  const form = page.getByRole("form", { name: "Chat message" }).element();
  const seen = new Set<string>();
  const record = () => {
    seen.add(form.textContent ?? "");
    for (const element of form.querySelectorAll('[aria-label^="Model"]'))
      seen.add(element.getAttribute("aria-label") ?? "");
  };
  await vi.waitFor(() => expect(form.isConnected).toBe(true));
  expect(store.getSnapshot().loaded).toBe(false);
  record();
  const observer = new MutationObserver(record);
  observer.observe(form, { subtree: true, childList: true, characterData: true, attributes: true });

  gate.resolve();
  await expect.element(page.getByRole("button", { name: "Model Stub One" })).toBeVisible();
  observer.disconnect();

  expect([...seen].some((text) => text.includes("Choose model"))).toBe(false);
  expect([...seen].some((text) => text.includes("stub-1"))).toBe(false);
  expect([...seen]).not.toContain("Model none");
});

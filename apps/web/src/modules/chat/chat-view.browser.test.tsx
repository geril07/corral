import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import { Store } from "@corral/client/store";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import type { ChatViewProps } from "./chat-view.tsx";
import type { ChatAnswer, ChatItem, ChatStreamMessage, ChatToolCall } from "@corral/protocol/chat";
import { resolveKeymap } from "@corral/client/resolve-keymap";
import type {
  ChatDeclinePermissionsOutput,
  ChatCancelQueuedOutput,
  ChatSendMode,
  ChatSendQueuedNowOutput,
} from "@corral/protocol/rpc";
import { createConfigKeymap } from "@corral/client/prefix-keymap";
import { useCallback, useMemo, useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { Button, ToastProvider } from "../../common/ui/index.ts";
import { measureTranscriptPerf } from "../../../test/chat-transcript-perf.tsx";
import { removeClipboard, stubClipboard } from "../../../test/clipboard.ts";
import type { ChatFiles } from "./local-links.tsx";
import { chatTranscriptStore, type ChatTranscriptStore } from "./chat-transcript.ts";
import { chatRows, type ChatRow } from "./chat-rows.ts";
import { AssistantMessageItem, TranscriptRow, UserMessageItem } from "./chat-items.tsx";
import { usePrefixMode } from "../keymap/index.ts";
import { prefixThen } from "../../../test/real-client.ts";
import type { QueuedEdit } from "./use-queued-edit.ts";
import {
  IDLE_CHAT,
  RECORDED_CHAT,
  RECORDED_SEQUENCE,
  longChat,
  recorded,
  scriptedChat,
  workingChat,
} from "../../../test/recorded-chat.ts";

/** Chat links in these tests: nothing resolves, nothing opens (the lane's own file covers links). */
const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

/** Chromium's media emulation is the only way to change what a CSS media query sees. */
async function emulateMotion(reducedMotion: "no-preference" | "reduce") {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: reducedMotion }],
  });
}

/** Every scripted watch this file opened; closing them ends the iterators before the next file. */
const chats: Array<ReturnType<typeof scriptedChat>> = [];
afterEach(async () => {
  for (const chat of chats.splice(0)) chat.close();
  // Clearing the feature list restores the host preference instead of emulating the default.
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
});

interface Sent {
  text: string;
  mode: ChatSendMode;
}

interface ChatActionHooks {
  onRespond?: ChatViewProps["onRespond"];
  onDeclinePermissions?: ChatViewProps["onDeclinePermissions"];
  attachments?: ChatViewProps["attachments"];
  onSend?: (text: string, mode: ChatSendMode) => Promise<void>;
  onAbort?: () => Promise<void>;
  onCancelQueued?: (id: string) => Promise<ChatCancelQueuedOutput>;
  onEditQueued?: QueuedEdit;
  onSendQueuedNow?: (id: string) => Promise<ChatSendQueuedNowOutput>;
  onRewindMessage?: ChatViewProps["onRewindMessage"];
  onStopSession?: ChatViewProps["onStopSession"];
}

async function renderChat(
  messages: readonly ChatStreamMessage[] = RECORDED_CHAT,
  hooks: ChatActionHooks = {},
  options: {
    followUp?: boolean | undefined;
    steer?: boolean | undefined;
    memory?: ChatTranscriptStore;
    stopped?: ChatViewProps["stopped"];
    hasInitialPrompt?: boolean;
    variants?: boolean;
  } = { followUp: true },
) {
  const script = scriptedChat(messages);
  chats.push(script);
  const sent: Sent[] = [];
  const responded: Array<{ requestId: string; value: ChatAnswer }> = [];
  const aborts: number[] = [];
  const openModel = vi.fn<() => void>();
  const openReasoning = vi.fn<() => void>();
  const screen = await render(
    <ToastProvider>
      <div className="h-screen w-full">
        <ChatView
          store={script.store}
          agent="pi"
          followUp={options.followUp}
          steer={options.steer}
          variants={options.variants}
          stopped={options.stopped}
          {...(options.hasInitialPrompt === undefined
            ? {}
            : { hasInitialPrompt: options.hasInitialPrompt })}
          files={NO_FILES}
          {...(options.memory === undefined ? {} : { memory: options.memory })}
          onSend={async (text, mode) => {
            sent.push({ text, mode });
            await hooks.onSend?.(text, mode);
          }}
          onAbort={async () => {
            aborts.push(Date.now());
            await hooks.onAbort?.();
          }}
          attachments={hooks.attachments}
          onDeclinePermissions={hooks.onDeclinePermissions}
          onRespond={async (requestId, value) => {
            if (hooks.onRespond) return hooks.onRespond(requestId, value);
            responded.push({ requestId, value });
            return { status: "answered" };
          }}
          onChangeModel={openModel}
          onChangeReasoning={openReasoning}
          {...(hooks.onStopSession === undefined ? {} : { onStopSession: hooks.onStopSession })}
          {...(hooks.onCancelQueued === undefined ? {} : { onCancelQueued: hooks.onCancelQueued })}
          {...(hooks.onEditQueued === undefined ? {} : { onEditQueued: hooks.onEditQueued })}
          {...(hooks.onSendQueuedNow === undefined
            ? {}
            : { onSendQueuedNow: hooks.onSendQueuedNow })}
          {...(hooks.onRewindMessage === undefined
            ? {}
            : { onRewindMessage: hooks.onRewindMessage })}
        />
      </div>
    </ToastProvider>,
  );
  return { ...screen, script, sent, responded, aborts, openModel, openReasoning };
}

test("renders a recorded stream: text, reasoning, folded tools, a diff, a notice, an error and a focused request", async () => {
  const chat = await renderChat();
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(RECORDED_SEQUENCE));

  // The pending request is last, owns the keyboard, and starts on its first option.
  await expect
    .element(page.getByRole("radiogroup", { name: "Which suite should I run next?" }))
    .toBeVisible();
  await expect.element(page.getByRole("radio", { name: "auth.test.ts" })).toHaveFocus();

  // User text is verbatim. The request ends the turn's work, so the text that introduced it is the
  // turn's answer and is visible with the fold closed; the reasoning and the calls wait inside it.
  await expect.element(page.getByText("The auth test is flaky on CI. Fix it.")).toBeVisible();
  await expect
    .element(page.getByRole("article", { name: "Agent message" }))
    .toMatchTextContent(/Waits on the condition instead of a fixed delay/);

  // The reasoning and the calls live inside the live turn's fold; open it.
  await userEvent.click(page.getByRole("button", { name: /^Waiting for input/ }));

  // The answer is Markdown with a highlighted code block and a list.
  await expect
    .element(page.getByRole("article", { name: "Agent message" }))
    .toMatchTextContent(/Waits on the condition instead of a fixed delay/);
  await expect.element(page.getByRole("listitem").first()).toMatchTextContent(/cookie write/);
  await vi.waitFor(() => {
    const token = document.querySelector("pre code span[style]");
    expect(token).not.toBeNull();
  });

  // Closed, the reasoning row shows what was thought; opening it heads the body with `Thought`.
  const thought = page.getByRole("button", {
    name: /The test waits a fixed 50 ms for the cookie/,
  });
  await expect.element(thought).toBeVisible();
  await userEvent.click(thought);
  await expect.element(page.getByRole("button", { name: /^Thought/ })).toBeVisible();
  await expect
    .element(
      page.getByText(/^The test waits a fixed 50 ms for the cookie, then races the assertion\./),
    )
    .toBeVisible();

  // Each finished call keeps its own row: the turn is a flat chronology, with no verb summary.
  await expect.element(page.getByRole("button", { name: "Read src/auth.test.ts" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "pnpm vitest run src/auth.test.ts" }))
    .toBeVisible();
  expect(page.getByRole("button", { name: /^Ran 1 command/ }).elements()).toHaveLength(0);
  await userEvent.click(page.getByRole("button", { name: /^Changed 1 file$/ }));
  await expect.element(page.getByText("src/auth.test.ts").last()).toBeVisible();
  // The diff is a real rendered diff, not just a `diffs-container` error shell: the shadow root
  // carries the addition and deletion rows with their `+`/`-` gutter markers.
  const shadow = await vi.waitFor(() => {
    const root = document.querySelector("diffs-container")?.shadowRoot;
    if (root === null || root === undefined) throw new Error("the diff has not rendered yet");
    return root;
  });
  await vi.waitFor(() =>
    expect(shadow.querySelectorAll("[data-line-type][data-line]").length).toBeGreaterThan(0),
  );
  const added = [...shadow.querySelectorAll('[data-line-type="change-addition"][data-line]')];
  const removed = [...shadow.querySelectorAll('[data-line-type="change-deletion"][data-line]')];
  expect(added.some((node) => node.textContent?.includes("vi.waitFor"))).toBe(true);
  expect(removed.some((node) => node.textContent?.includes("setTimeout"))).toBe(true);
  expect(getComputedStyle(added[0]!, "::before").content).toBe('"+"');
  expect(getComputedStyle(removed[0]!, "::before").content).toBe('"-"');

  expect(
    page.getByRole("alert").filter({ hasText: "The retry was refused once." }).elements(),
  ).toHaveLength(0);
  // Replaying history must not announce an old failure as a new alert.
  await expect.element(page.getByRole("note")).toMatchTextContent(/Compacted 12 earlier messages/);
  await expect
    .element(
      page
        .getByRole("group", { name: "Agent error" })
        .filter({ hasText: "The retry was refused once." }),
    )
    .toBeVisible();
});

test("an answer offers its own model on request, while a selection change is not its model", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "First." },
    {
      kind: "assistant-message",
      id: "a1",
      text: "From alpha.",
      streaming: false,
      model: { provider: "alpha", id: "a-1" },
      receivedAt: Date.now(),
    },
    { kind: "user-message", id: "u2", text: "Second." },
    {
      kind: "assistant-message",
      id: "a2",
      text: "No native model.",
      streaming: false,
      receivedAt: Date.now(),
    },
  ];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({ model: { provider: "beta", id: "b-2", name: "Beta" } }),
      items,
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The model is not a row of its own: it joins the answer's full date in the clock's tooltip.
  expect(page.getByText("alpha/a-1").elements()).toHaveLength(0);
  const firstAnswer = page.getByRole("article", { name: "Agent message" }).first();
  await userEvent.hover(firstAnswer);
  const clock = firstAnswer.element().parentElement?.querySelector("time");
  if (clock === null || clock === undefined) throw new Error("the answer has no clock");
  await userEvent.hover(page.elementLocator(clock));
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toMatchTextContent(/alpha\/a-1/);
  // The tooltip names the day the message arrived, not only the time the row shows.
  await expect.element(tooltip).toMatchTextContent(new RegExp(String(new Date().getFullYear())));

  const secondAnswer = page.getByRole("article", { name: "Agent message" }).last();
  const secondClock = secondAnswer.element().parentElement?.querySelector("time");
  if (secondClock === null || secondClock === undefined) throw new Error("the answer has no clock");
  await userEvent.hover(secondAnswer);
  await userEvent.hover(page.elementLocator(secondClock));
  await expect.element(page.getByRole("tooltip")).not.toMatchTextContent(/beta\/b-2/);
  expect(page.getByText("beta/b-2").elements()).toHaveLength(0);

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: workingChat({ model: { provider: "gamma", id: "c-3", name: "Gamma" } }),
    },
  });
  // A session-level change is not an attribution of an answer already received.
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "Model Gamma" }).elements()).toHaveLength(1),
  );
  expect(page.getByText("gamma/c-3").elements()).toHaveLength(0);
});

test("an accepted turn is one transcript message, never a receipt row", async () => {
  const chat = await renderChat(
    recorded([], {
      state: {
        ...IDLE_CHAT,
        queue: [{ id: "pending", text: "my message", selection: null, status: "sending" }],
      },
      items: [{ kind: "user-message", id: "user", text: "my message" }],
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  // The sending row is the transcript's user message; the composer adds no caption or row.
  await expect.element(page.getByText("my message")).toBeVisible();
  await expect.element(page.getByText(/^Sending:/)).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("region", { name: /queued message/ }))
    .not.toBeInTheDocument();
});

test("a recovered idle session keeps the uncertain text visible and accepts a new draft", async () => {
  const warning =
    "The reopened agent reported idle. This message may have reached it and was not sent again; its outcome is unknown, and work it started may still have effects: original words";
  const chat = await renderChat(
    recorded([], {
      state: {
        ...IDLE_CHAT,
        queue: [{ id: "old", text: "original words", selection: null, status: "uncertain-idle" }],
      },
      items: [{ kind: "error", id: "chat:queue:old", text: warning }],
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect.element(page.getByText(warning)).toBeVisible();
  await userEvent.fill(page.getByRole("textbox"), "new words");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "new words", mode: "prompt" }]));
  await expect.element(page.getByText(warning)).toBeVisible();
});

test("the composer shows the next turn's choice while an answer keeps the model it ran on", async () => {
  const levels = ["off", "low", "medium", "high"];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: { provider: "stub", id: "stub-1", name: "Stub One" },
        models: [
          { provider: "stub", id: "stub-1", name: "Stub One", reasoningLevels: levels },
          {
            provider: "stub",
            id: "stub-2",
            name: "Stub Two",
            reasoningLevels: ["off", "medium", "high", "max"],
          },
        ],
        reasoning: "medium",
        reasoningLevels: levels,
        selection: { model: { provider: "stub", id: "stub-2" }, level: "high" },
      }),
      items: [
        {
          kind: "assistant-message",
          id: "a1",
          text: "From the running model.",
          streaming: false,
          model: { provider: "stub", id: "stub-1" },
          receivedAt: Date.now(),
        },
      ],
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The two facts are separate: the composer is on the next turn's choice, the answer on its own.
  await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reasoning High" })).toBeVisible();
  // The answer's own model is its own request, not a second line under the text.
  expect(page.getByText("stub/stub-1").elements()).toHaveLength(0);
  const answer = page.getByRole("article", { name: "Agent message" });
  await userEvent.hover(answer);
  const clock = answer.element().parentElement?.querySelector("time");
  if (clock === null || clock === undefined) throw new Error("the answer has no clock");
  await userEvent.hover(page.elementLocator(clock));
  await expect.element(page.getByRole("tooltip")).toMatchTextContent(/stub\/stub-1/);
});

test("an unspecified level shows the native report only after the selected model is live", async () => {
  const model = { provider: "stub", id: "stub-2", name: "Stub Two" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model,
        models: [model],
        reasoning: "medium",
        reasoningLevels: ["off", "medium", "high"],
        selection: { model: { provider: "stub", id: "stub-2" }, level: null },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect
    .element(page.getByRole("button", { name: "Reasoning Default (Medium)" }))
    .toBeVisible();
});

test("an unspecified next-model level does not borrow the running model's report", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: { provider: "stub", id: "stub-1", name: "Stub One" },
        models: [
          { provider: "stub", id: "stub-1", name: "Stub One" },
          { provider: "stub", id: "stub-2", name: "Stub Two" },
        ],
        reasoning: "high",
        reasoningLevels: ["off", "medium", "high"],
        selection: { model: { provider: "stub", id: "stub-2" }, level: null },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect
    .element(page.getByRole("button", { name: "Reasoning Default", exact: true }))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Reasoning high" }).elements()).toHaveLength(0);
});

test("answers a request by keyboard and hands the keyboard back to the composer", async () => {
  const chat = await renderChat();
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(RECORDED_SEQUENCE));

  await expect.element(page.getByRole("radio", { name: "auth.test.ts" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{Enter}");

  expect(chat.responded).toEqual([{ requestId: "q1", value: "session" }]);
  await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();

  // The server replaces the item in place with the recorded answer; it keeps its timeline slot.
  const request = chat.script.store
    .getSnapshot()
    .items.find((item) => item.kind === "user-request");
  if (request === undefined || request.kind !== "user-request")
    throw new Error("recorded request missing");
  chat.script.push({
    type: "event",
    sequence: (chat.script.store.getSnapshot().sequence ?? 0) + 1,
    event: { type: "item", item: { ...request, status: "answered", answer: "session" } },
  });
  await expect.element(page.getByText("Answered: session.test.ts")).not.toBeInTheDocument();
  await page.getByRole("button", { name: /^Working/ }).click();
  await expect.element(page.getByText("Answered: session.test.ts")).toBeVisible();
  await expect.element(page.getByRole("radiogroup")).not.toBeInTheDocument();
});

test("an input request answers with Enter and a pending editor with Ctrl+Enter", async () => {
  const inputRequest = {
    kind: "user-request" as const,
    id: "q-input",
    request: "input" as const,
    title: "Commit message?",
    body: null,
    options: [],
    placeholder: "fix: auth test",
    prefill: null,
    expiresAt: null,
    status: "pending" as const,
  };
  const chat = await renderChat(recorded([{ type: "item", item: inputRequest }]));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));

  const field = page.getByRole("textbox", { name: "Commit message?" });
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("fix: wait for the cookie");
  field.element().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  field.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await userEvent.keyboard("{Enter}");
  expect(chat.responded).toEqual([]);
  await userEvent.keyboard("{Enter}");
  expect(chat.responded).toEqual([{ requestId: "q-input", value: "fix: wait for the cookie" }]);

  const editorRequest = {
    ...inputRequest,
    id: "q-editor",
    request: "editor" as const,
    title: "Describe the change",
    placeholder: null,
  };
  chat.script.push(
    {
      type: "event",
      sequence: 2,
      event: {
        type: "item",
        item: { ...inputRequest, status: "answered", answer: "fix: wait for the cookie" },
      },
    },
    { type: "event", sequence: 3, event: { type: "item", item: editorRequest } },
  );
  const editor = page.getByRole("textbox", { name: "Describe the change" });
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("First line{Enter}Second line");
  expect(chat.responded).toHaveLength(1);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await vi.waitFor(() =>
    expect(chat.responded[1]).toEqual({ requestId: "q-editor", value: "First line\nSecond line" }),
  );
});

test("a select with no options is still answerable: Dismiss takes focus and Enter responds null", async () => {
  const empty = {
    kind: "user-request" as const,
    id: "q-empty",
    request: "select" as const,
    title: "Pick one",
    body: "The driver offered no options.",
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "pending" as const,
  };
  const chat = await renderChat(recorded([{ type: "item", item: empty }]));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));

  const dismiss = page.getByRole("button", { name: "Dismiss" });
  await expect.element(dismiss).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.responded).toEqual([{ requestId: "q-empty", value: null }]));
  await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
});

test("a deferred pointer send keeps the keyboard in the composer", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test");

  await userEvent.click(send);
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  // The press does not focus the button, so disabling it cannot drop focus to <body>.
  await expect.element(send).toBeDisabled();
  await expect.element(composer).toHaveFocus();
  await expect.element(send).not.toHaveFocus();
  await userEvent.keyboard(" now");
  await expectPromptValue(composer, "Fix the test now");

  pending.resolve();
  await expect.element(send).toBeEnabled();
  await expect.element(composer).toHaveFocus();
});

test("a deferred pointer send leaves focus outside the composer alone", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send" });
  const log = page.getByRole("log", { name: "Chat transcript" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test");

  // The user left the composer deliberately before pressing Send with the pointer.
  log.element().focus();
  await expect.element(log).toHaveFocus();
  await userEvent.click(send);
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(send).toBeDisabled();
  await expect.element(log).toHaveFocus();
  await expect.element(composer).not.toHaveFocus();

  pending.resolve();
  await expectPromptValue(composer, "");
  await expect.element(log).toHaveFocus();
  await expect.element(composer).not.toHaveFocus();
});

test("a deferred keyboard send returns the keyboard to the composer", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test");

  // The disabled model and level controls are skipped, so one Tab reaches Send.
  await userEvent.keyboard("{Tab}");
  await expect.element(send).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  // The focused button hands the keyboard back before the action disables it.
  await expect.element(send).toBeDisabled();
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard(" now");
  await expectPromptValue(composer, "Fix the test now");

  pending.resolve();
  await expect.element(send).toBeEnabled();
  await expect.element(composer).toHaveFocus();
});

test("a deferred send does not pull focus back from where the user moved it", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send" });
  const log = page.getByRole("log", { name: "Chat transcript" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test");

  // The disabled model and level controls are skipped, so one Tab reaches Send.
  await userEvent.keyboard("{Tab}");
  await expect.element(send).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(composer).toHaveFocus();

  // The send is still pending; a deliberate move must survive it settling.
  log.element().focus();
  await expect.element(log).toHaveFocus();
  pending.resolve();
  await expectPromptValue(composer, "");
  await expect.element(log).toHaveFocus();
});

test("an accepted send keeps text typed while it was in flight and the next Enter sends only that", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expectPromptValue(composer, "Fix the test");

  await userEvent.keyboard(" and run lint");
  await expectPromptValue(composer, "Fix the test and run lint");

  pending.resolve();
  // Acceptance removes only the submitted snapshot; the text typed since stays.
  await expectPromptValue(composer, " and run lint");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "and run lint", mode: "prompt" }));
  await expectPromptValue(composer, "");
});

test("a leading-space draft removes its raw snapshot and sends only an in-flight append", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await composer.fill("  Fix the test  ");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(composer).toHaveFocus();

  await userEvent.keyboard(" and run lint");
  await expectPromptValue(composer, "  Fix the test   and run lint");
  pending.resolve();
  // The raw snapshot is what acceptance removes; trimming it would keep the whole draft here.
  await expectPromptValue(composer, " and run lint");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "and run lint", mode: "prompt" }));
});

test("a whitespace-only edit during a send is kept and does not send", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(composer).toHaveFocus();

  await userEvent.keyboard(" ");
  await expectPromptValue(composer, "Fix the test ");
  pending.resolve();
  await expectPromptValue(composer, " ");

  await userEvent.keyboard("{Enter}");
  expect(chat.sent).toHaveLength(1);
});

test("a draft edited in place during a send keeps its whole text", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(composer).toHaveFocus();

  await composer.fill("Fix this test");
  pending.resolve();
  await expectPromptValue(composer, "Fix this test");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "Fix this test", mode: "prompt" }));
});

test("a refused send keeps the whole draft and shows its sentence", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }), {
    onSend: async () => {
      await pending.promise;
      throw new Error("The agent refused the send.");
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("Fix the test{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await userEvent.keyboard(" and run lint");

  pending.resolve();
  await expect.element(page.getByText("The agent refused the send.")).toBeVisible();
  await expectPromptValue(composer, "Fix the test and run lint");
  await expect.element(send).toBeEnabled();
});

test("a variant-refused ordinary send keeps the edited draft and shows its own unsent row", async () => {
  const pending = Promise.withResolvers<void>();
  const model = { provider: "stub", id: "stub", name: "Stub" };
  const selection = { model, level: null, variant: { kind: "named" as const, name: "high" } };
  const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, selection } }), {
    onSend: async () => {
      await pending.promise;
      throw new Error("opencode has not confirmed this model's variants");
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.keyboard("Keep these words{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Keep these words", mode: "prompt" }]));
  await userEvent.keyboard(" and this edit");
  chat.script.push(
    {
      type: "event",
      sequence: 1,
      event: {
        type: "state",
        state: {
          ...IDLE_CHAT,
          selection,
          queue: [
            {
              id: "attempt",
              text: "Keep these words",
              selection: {
                ...selection,
                kind: "opencode",
                profileId: null,
                profileRevision: null,
              },
              status: "undelivered",
            },
          ],
        },
      },
    },
    {
      type: "event",
      sequence: 2,
      event: {
        type: "item",
        item: {
          kind: "error",
          id: "chat:queue:attempt",
          text: "Variant High unconfirmed. Message not sent.",
        },
      },
    },
  );
  pending.resolve();
  await expect.element(page.getByText("Not sent: Keep these words")).toBeVisible();
  await expect.element(page.getByText("Variant High unconfirmed. Message not sent.")).toBeVisible();
  await expectPromptValue(composer, "Keep these words and this edit");
  expect(chat.sent).toHaveLength(1);
});

test("the submit control is Stop while a turn runs with an empty draft, Steer once there is text", async () => {
  const chat = await renderChat(recorded([], { state: workingChat() }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();

  // OpenCode's one control: with nothing typed, a running turn offers the stop square.
  await expect.element(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Steer" })).not.toBeInTheDocument();

  await userEvent.keyboard("Tighten it");
  // A draft turns the same control into steer; Stop is behind an empty field.
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
});

test("a deferred pointer abort keeps the keyboard in the composer", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: workingChat() }), {
    onAbort: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const stop = page.getByRole("button", { name: "Stop" });
  await expect.element(composer).toHaveFocus();

  await userEvent.click(stop);
  await vi.waitFor(() => expect(chat.aborts).toHaveLength(1));
  const stopping = page.getByRole("button", { name: "Stopping…" });
  await expect.element(stopping).toBeDisabled();
  await expect.element(composer).toHaveFocus();
  await expect.element(stopping).not.toHaveFocus();
  await userEvent.keyboard("still typing");
  await expectPromptValue(composer, "still typing");
  // A draft turns the control into steer while the abort is in flight.
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeEnabled();

  pending.resolve();
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeEnabled();
  await expect.element(composer).toHaveFocus();
});

test("a deferred keyboard abort returns the keyboard to the composer", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: workingChat() }), {
    onAbort: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const stop = page.getByRole("button", { name: "Stop" });
  await expect.element(composer).toHaveFocus();

  // Nothing is typed, so the disabled controls and Send are skipped and one Tab reaches Stop.
  await userEvent.keyboard("{Tab}");
  await expect.element(stop).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.aborts).toHaveLength(1));
  const stopping = page.getByRole("button", { name: "Stopping…" });
  await expect.element(stopping).toBeDisabled();
  await expect.element(composer).toHaveFocus();

  pending.resolve();
  await expect.element(page.getByRole("button", { name: "Stop" })).toBeEnabled();
  await expect.element(composer).toHaveFocus();
});

test("a pending abort says it is stopping and marks the composer row busy", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: workingChat() }), {
    onAbort: () => pending.promise,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const stop = page.getByRole("button", { name: "Stop" });
  const row = stop.element().closest<HTMLElement>("[aria-busy]")!;
  await expect.element(composer).toHaveFocus();

  await userEvent.click(stop);
  await vi.waitFor(() => expect(chat.aborts).toHaveLength(1));

  // The accessible name says what is happening; the row is busy.
  await expect.element(page.getByRole("button", { name: "Stopping…" })).toBeDisabled();
  await expect.poll(() => row.getAttribute("aria-busy")).toBe("true");

  // The field stays free: a draft turns the control into steer while the abort is pending.
  await userEvent.keyboard("Keep this");
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeEnabled();

  pending.resolve();
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeEnabled();
  await expect.poll(() => row.getAttribute("aria-busy")).toBe("false");
});

test("a rejected abort clears the stopping state and shows its sentence", async () => {
  const pending = Promise.withResolvers<void>();
  const chat = await renderChat(recorded([], { state: workingChat() }), {
    onAbort: async () => {
      await pending.promise;
      throw new Error("The agent refused the abort.");
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const stop = page.getByRole("button", { name: "Stop" });
  const row = stop.element().closest<HTMLElement>("[aria-busy]")!;

  await userEvent.click(stop);
  await vi.waitFor(() => expect(chat.aborts).toHaveLength(1));
  await expect.element(page.getByRole("button", { name: "Stopping…" })).toBeDisabled();
  await expect.poll(() => row.getAttribute("aria-busy")).toBe("true");

  pending.resolve();
  await expect.element(page.getByText("The agent refused the abort.")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop" })).toBeEnabled();
  await expect.poll(() => row.getAttribute("aria-busy")).toBe("false");
});

test("a driver without follow-up turns Ctrl/Cmd+Enter into steer", async () => {
  const chat = await renderChat(recorded([], { state: workingChat() }), {}, { followUp: false });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();

  // The synthetic driver's missing follow-up changes the chord, not the control: Stop stays
  // reachable.
  await expect.element(page.getByRole("button", { name: "Stop" })).toBeVisible();

  // Plain Enter still steers; the chord is the same action rather than a refused follow-up.
  await userEvent.keyboard("Steer this{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Steer this", mode: "steer" }]));
  await userEvent.keyboard("And this{Control>}{Enter}{/Control}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "And this", mode: "steer" }));
});

test("a steer after a model change asks for an explicit safe action", async () => {
  const a = { provider: "stub", id: "a", name: "A" };
  const b = { provider: "stub", id: "b", name: "B" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: a,
        models: [a, b],
        reasoning: "high",
        selection: { model: b, level: null },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });

  await userEvent.keyboard("Keep this text{Enter}");
  await expectPromptValue(composer, "Keep this text");
  expect(chat.sent).toEqual([]);
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice.getByRole("button", { name: "Steer on A · High" })).toBeVisible();
  await expect.element(choice.getByRole("button", { name: "Queue on B" })).toBeVisible();

  await choice.getByRole("button", { name: "Queue on B" }).click();
  await vi.waitFor(() =>
    expect(chat.sent).toEqual([{ text: "Keep this text", mode: "follow-up" }]),
  );

  await userEvent.click(composer);
  await userEvent.keyboard("Steer instead{Enter}");
  await page.getByRole("button", { name: "Steer on A · High" }).click();
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "Steer instead", mode: "steer" }));
});

test("a level-only steer asks on the levels, dismisses without the draft, and clears on a picker change", async () => {
  const a = { provider: "stub", id: "a", name: "A" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: a,
        models: [a],
        reasoning: "high",
        selection: { model: a, level: "low" },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });

  await userEvent.keyboard("Keep this text{Enter}");
  await expectPromptValue(composer, "Keep this text");
  expect(chat.sent).toEqual([]);
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice).toBeVisible();
  expect(choice.element().textContent).toContain(
    "The next turn is set to A · Low; the running turn is on A · High.",
  );
  await expect.element(choice.getByRole("button", { name: "Steer on A · High" })).toBeVisible();
  await expect.element(choice.getByRole("button", { name: "Queue on A · Low" })).toBeVisible();

  // The dismiss control leaves the words where the user wrote them.
  await choice.getByRole("button", { name: "Dismiss; keep the text" }).click();
  await expect.element(page.getByRole("group", { name: "Steer choice" })).not.toBeInTheDocument();
  await expectPromptValue(composer, "Keep this text");

  // A selection change through the picker is a different action now: do not keep the old offer.
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("group", { name: "Steer choice" })).toBeVisible();
  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: workingChat({
        model: a,
        models: [a],
        reasoning: "high",
        selection: { model: a, level: "max" },
      }),
    },
  });
  await expect.element(page.getByRole("group", { name: "Steer choice" })).not.toBeInTheDocument();
});

test("an unknown running model offers only a safe queue action and keeps the draft on dismiss", async () => {
  const sonnet = { provider: "stub", id: "sonnet", name: "Sonnet" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: null,
        models: [sonnet],
        selection: { model: sonnet, level: "high" },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.keyboard("Add a test{Enter}");
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice.getByText("Running model unknown.")).toBeVisible();
  await expect
    .element(choice.getByRole("button", { name: "Queue on Sonnet · High" }))
    .toBeVisible();
  await expect.element(choice.getByRole("button", { name: /Steer on/ })).not.toBeInTheDocument();
  await choice.getByRole("button", { name: "Dismiss; keep the text" }).click();
  await expectPromptValue(composer, "Add a test");
  await userEvent.keyboard("{Enter}");
  await choice.getByRole("button", { name: "Queue on Sonnet · High" }).click();
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Add a test", mode: "follow-up" }]));
});

test("an unknown running model does not offer a queue action the driver cannot perform", async () => {
  const model = { provider: "stub", id: "sonnet", name: "Sonnet" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({ model: null, models: [model], selection: { model, level: "high" } }),
    }),
    {},
    { followUp: false },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await userEvent.keyboard("Add a test{Enter}");
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice.getByText("Running model unknown.")).toBeVisible();
  await expect.element(choice.getByRole("button", { name: /Queue on/ })).not.toBeInTheDocument();
  expect(chat.sent).toEqual([]);
});

test("only delivery recoveries get a caption; a pending row is the queue's own bubble", async () => {
  const thinkModel = { provider: "stub", id: "stub", name: "Stub" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        steering: ["Tighten the assertion"],
        queue: [
          { id: "queued", text: "waiting words", selection: null, status: "queued", acceptedAt: 1 },
          { id: "sending", text: "already leaving", selection: null, status: "sending" },
          { id: "accepted", text: "already accepted", selection: null, status: "accepted" },
          { id: "completed", text: "already ran", selection: null, status: "completed" },
          { id: "undelivered", text: "lost words", selection: null, status: "undelivered" },
          { id: "uncertain", text: "maybe words", selection: null, status: "uncertain" },
        ],
        model: thinkModel,
      }),
    }),
    { onCancelQueued: async () => ({ text: null, status: "not-queued" }) },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // A normal send leaves no receipt row and no steering caption.
  await expect
    .element(page.getByText(/^(Queued|Sending|Accepted|Steering):/))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Tighten the assertion")).not.toBeInTheDocument();
  // The accepted and completed rows are the transcript's business, not this list's.
  await expect.element(page.getByText("already accepted")).not.toBeInTheDocument();
  await expect.element(page.getByText("already ran")).not.toBeInTheDocument();
  await expect.element(page.getByText("already leaving")).not.toBeInTheDocument();

  // Exactly the row that has not started is the queue's bubble, with its own actions.
  const queue = page.getByRole("region", { name: "1 queued message" });
  await expect.element(queue.getByText("waiting words")).toBeVisible();
  await expect.element(queue.getByRole("button", { name: "Steer" })).toBeVisible();
  await expect.element(queue.getByRole("button", { name: "Edit queued message" })).toBeVisible();

  // Only definitely unsent (`undelivered`) rows get a recovery row above the composer;
  // uncertain outcomes stay on their transcript item.
  await expect.element(page.getByText("Not sent: lost words")).toBeVisible();
  await expect.element(page.getByText("Delivery unknown: maybe words")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Edit in composer" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Dismiss unsent message" })).toBeVisible();
});

test.each(["unconfirmed", "unavailable"] as const)(
  "variant %s feedback is shown only for its definitely unsent message",
  async (reason) => {
    const model = { provider: "stub", id: "stub", name: "Stub" };
    const selection = { model, level: null, variant: { kind: "named" as const, name: "high" } };
    const chat = await renderChat(
      recorded([], {
        items: [
          {
            kind: "error",
            id: "chat:queue:failed",
            text: `Variant High ${reason}. Message not sent.`,
          },
          {
            kind: "error",
            id: "chat:queue:uncertain",
            text: `Variant High ${reason}. Message not sent.`,
          },
        ],
        state: {
          ...IDLE_CHAT,
          queue: [
            {
              id: "failed",
              text: "my message",
              selection: {
                ...selection,
                kind: "opencode",
                profileId: null,
                profileRevision: null,
              },
              status: "undelivered",
            },
            {
              id: "uncertain",
              text: "other message",
              selection: {
                ...selection,
                kind: "opencode",
                profileId: null,
                profileRevision: null,
              },
              status: "uncertain",
            },
          ],
        },
      }),
    );
    await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
    await expect.element(page.getByText("Not sent: my message")).toBeVisible();
    await expect.element(page.getByText("Delivery unknown: other message")).not.toBeInTheDocument();
  },
);

test("the queue shows one to three rows as they are and collapses four or more", async () => {
  const entries = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `q${index}`,
      text: `queued ${index}`,
      selection: null,
      status: "queued" as const,
    }));
  const chat = await renderChat(recorded([], { state: workingChat({ queue: entries(3) }) }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect.element(page.getByText("queued 2")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Show all/ })).not.toBeInTheDocument();

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: workingChat({ queue: entries(5) }),
    },
  });
  await expect.element(page.getByText("queued 3")).not.toBeInTheDocument();
  const toggle = page.getByRole("button", { name: "Show all 5 queued" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.element(page.getByText("queued 4")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Show fewer" }))
    .toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Show fewer" }).click();
  await expect.element(page.getByText("queued 4")).not.toBeInTheDocument();
});

test("a queued row shows its attachments, its captured target and its time", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: { provider: "stub", id: "a", name: "A" },
        models: [
          { provider: "stub", id: "a", name: "A" },
          { provider: "stub", id: "b", name: "B" },
        ],
        reasoning: null,
        queue: [
          {
            id: "q1",
            text: "run it on B",
            acceptedAt: Date.now(),
            selection: {
              kind: "pi",
              profileId: null,
              profileRevision: null,
              model: { provider: "stub", id: "b" },
              level: null,
            },
            attachments: [
              {
                id: "a1",
                mimeType: "text/plain",
                filename: "notes.txt",
                byteSize: 12,
              },
            ],
            status: "queued",
          },
        ],
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const queued = page.getByRole("listitem", { name: /Queued message 1 of 1/ });
  await expect.element(queued.getByText("run it on B")).toBeVisible();
  await expect.element(queued.getByText("notes.txt")).toBeVisible();
  // The row's own model is shown because the composer's next turn is on A.
  await expect.element(queued.getByText(/^B$/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Send now" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit queued message" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Remove from queue" })).toBeVisible();
});

test("editing a queued row keeps the ordinary draft and saves in place", async () => {
  const edits: Array<{ id: string; text: string; expectedRevision?: number | undefined }> = [];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [
          {
            id: "q1",
            text: "first words",
            revision: 3,
            selection: null,
            status: "queued",
          },
        ],
      }),
    }),
    {
      onEditQueued: async (input) => {
        edits.push(input);
        return {
          status: "updated",
          entry: {
            id: input.id,
            text: input.text,
            revision: 4,
            selection: null,
            status: "queued",
          },
        };
      },
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.keyboard("my own draft");

  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expectPromptValue(composer, "first words");
  await expect.element(composer).toHaveFocus();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await userEvent.keyboard(" again{Enter}");

  await vi.waitFor(() =>
    expect(edits).toEqual([{ id: "q1", text: "first words again", expectedRevision: 3 }]),
  );
  // Saving replaces the row; the ordinary draft comes back where it was.
  await expectPromptValue(composer, "my own draft");
  await expect.element(page.getByText("Editing in the composer")).not.toBeInTheDocument();
  expect(chat.sent).toEqual([]);
});

test("cancelling a queued edit restores the ordinary draft untouched", async () => {
  const edited = vi.fn<() => Promise<never>>();
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q1", text: "first words", selection: null, status: "queued" }],
      }),
    }),
    { onEditQueued: edited },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.keyboard("my own draft");
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expectPromptValue(composer, "first words");

  await page.getByRole("button", { name: "Cancel editing queued message" }).click();
  await expectPromptValue(composer, "my own draft");
  await expect.element(page.getByText("Editing in the composer")).not.toBeInTheDocument();
  expect(edited).not.toHaveBeenCalled();
  expect(chat.sent).toEqual([]);
});

test("an edited row that leaves the queue keeps the edit without sending it", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q1", text: "first words", selection: null, status: "queued" }],
      }),
    }),
    {
      onEditQueued: async () => ({
        status: "unavailable",
        reason: "not-queued",
      }),
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await userEvent.keyboard(" edited");
  await expectPromptValue(composer, "first words edited");

  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Queued message is no longer queued")).toBeVisible();
  await expectPromptValue(composer, "first words edited");
  expect(chat.sent).toEqual([]);
});

test("a queued row sends now through the queue contract", async () => {
  const sentNow: string[] = [];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q1", text: "send me", selection: null, status: "queued" }],
      }),
    }),
    {
      onSendQueuedNow: async (id) => {
        sentNow.push(id);
        return { status: "steered", entryId: id };
      },
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await page.getByRole("button", { name: "Steer" }).click();
  await vi.waitFor(() => expect(sentNow).toEqual(["q1"]));
});

test("removing a queued row leaves the composer's draft alone", async () => {
  const cancelled: string[] = [];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q1", text: "queued words", selection: null, status: "queued" }],
      }),
    }),
    {
      onCancelQueued: async (id) => {
        cancelled.push(id);
        return { text: "queued words", status: "canceled" };
      },
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.keyboard("newer words");
  await page.getByRole("button", { name: "Remove from queue" }).click();
  await vi.waitFor(() => expect(cancelled).toEqual(["q1"]));
  await expectPromptValue(composer, "newer words");
});

test("a row whose delivery already started reports that it is still queued", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q1", text: "leaving now", selection: null, status: "queued" }],
      }),
    }),
    { onCancelQueued: async () => ({ text: null, status: "not-queued" }) },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await page.getByRole("button", { name: "Remove from queue" }).click();
  await expect.element(page.getByText("Queued message is no longer queued")).toBeVisible();
});

test.each(["single", "multiple"] as const)(
  "long %s queue text scrolls by keyboard without hiding the composer at the desktop minimum",
  async (shape) => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    try {
      await page.viewport(1024, 640);
      const longText = `${"long message words ".repeat(1000)}end marker`;
      const queue =
        shape === "single"
          ? [{ id: "one", text: longText, selection: null, status: "undelivered" as const }]
          : [
              { id: "one", text: longText, selection: null, status: "undelivered" as const },
              { id: "two", text: longText, selection: null, status: "uncertain" as const },
              {
                id: "three",
                text: longText,
                selection: null,
                status: "boundary-unknown" as const,
              },
            ];
      const chat = await renderChat(
        recorded([], {
          state: { ...IDLE_CHAT, queue },
          items: [{ kind: "user-message", id: "history", text: "Earlier message" }],
        }),
        { onCancelQueued: async () => ({ text: null, status: "canceled" }) },
      );
      await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
      const region = page.getByRole("region", { name: "Not sent" });
      const scroller = region.element();
      const composer = page.getByRole("textbox", { name: "Message" }).element();
      const bounds = composer.getBoundingClientRect();
      expect(bounds.top).toBeGreaterThanOrEqual(0);
      expect(bounds.bottom).toBeLessThanOrEqual(640);
      expect(scroller.clientHeight).toBeLessThanOrEqual(160);
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      expect(scroller.textContent).toContain(longText);
      composer.focus();
      await userEvent.keyboard("{Shift>}{Tab}{Tab}{Tab}{/Shift}");
      await expect.element(region).toHaveFocus();
      await userEvent.keyboard("{End}");
      await expect.poll(() => scroller.scrollTop).toBeGreaterThan(0);
      await expect
        .poll(() => scroller.scrollTop + scroller.clientHeight)
        .toBeGreaterThanOrEqual(scroller.scrollHeight - 1);
      composer.focus();
      await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
    } finally {
      await page.viewport(original.width, original.height);
    }
  },
);

test("the running turn's action follows Ctrl between Steer and Queue", async () => {
  const chat = await renderChat(recorded([], { state: workingChat() }), {}, { followUp: true });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await userEvent.keyboard("Tighten it");
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeVisible();

  await userEvent.keyboard("{Control>}");
  const queue = page.getByRole("button", { name: "Queue" });
  await expect.element(queue).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Steer" })).not.toBeInTheDocument();
  await userEvent.keyboard("{/Control}");
  await expect.element(page.getByRole("button", { name: "Steer" })).toBeVisible();

  // The held modifier changes the action, not only its label.
  await userEvent.keyboard("{Control>}");
  await queue.click();
  await userEvent.keyboard("{/Control}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Tighten it", mode: "follow-up" }]));
});

test("an agent without steering queues the running turn from Enter", async () => {
  const chat = await renderChat(
    recorded([], { state: workingChat() }),
    {},
    { followUp: true, steer: false },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await userEvent.keyboard("Queue this{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Queue this", mode: "follow-up" }]));
});

test("Send now reports the server's refusal instead of moving the row", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q1", text: "send me", selection: null, status: "queued" }],
      }),
    }),
    {
      onSendQueuedNow: async () => ({
        status: "unavailable",
        reason: "blocked",
        message: "Sending is currently blocked.",
      }),
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await page.getByRole("button", { name: "Steer" }).click();
  await expect.element(page.getByText("Could not send queued message")).toBeVisible();
  await expect.element(page.getByText("Sending is currently blocked.")).toBeVisible();
});

test("an unanswered driver capability still queues a follow-up", async () => {
  // `undefined` is the store before its answer, or an agent without a record: not a refusal.
  const chat = await renderChat(recorded([], { state: workingChat() }), {}, {});
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();

  await userEvent.keyboard("Queue this{Control>}{Enter}{/Control}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Queue this", mode: "follow-up" }]));
});

test("send, steer and queue a follow-up from the keyboard; Shift+Enter is a newline", async () => {
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await expect.element(composer).toHaveAttribute("aria-placeholder", "Ask anything…");
  await expect.element(page.getByText("Enter send · Shift+Enter newline")).not.toBeInTheDocument();
  const send = page.getByRole("button", { name: "Send" });
  expect(send.element().textContent).toBe("");
  expect(send.element().querySelector("svg")).not.toBeNull();

  await userEvent.keyboard("Fix the test{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expectPromptValue(composer, "");

  // The server's stream accepts the prompt and starts the turn.
  chat.script.push(
    {
      type: "event",
      sequence: 1,
      event: { type: "item", item: { kind: "user-message", id: "u-live", text: "Fix the test" } },
    },
    { type: "event", sequence: 2, event: { type: "state", state: workingChat() } },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().state.turn).toBe("working"));
  // The field is empty again, so the submit control is the stop square.
  await expect.element(page.getByRole("button", { name: "Stop" })).toBeVisible();

  await userEvent.keyboard("Tighten the assertion{Enter}");
  await vi.waitFor(() =>
    expect(chat.sent[1]).toEqual({ text: "Tighten the assertion", mode: "steer" }),
  );

  await userEvent.keyboard("Then run lint{Control>}{Enter}{/Control}");
  await vi.waitFor(() =>
    expect(chat.sent[2]).toEqual({ text: "Then run lint", mode: "follow-up" }),
  );

  // A steer and a queued follow-up are the session's state; only the queue's own bubble shows them.
  chat.script.push({
    type: "event",
    sequence: 3,
    event: {
      type: "state",
      state: workingChat({
        steering: ["Tighten the assertion"],
        queue: [{ id: "q-lint", text: "Then run lint", selection: null, status: "queued" }],
      }),
    },
  });
  await expect.element(page.getByText("Then run lint")).toBeVisible();
  await expect.element(page.getByText(/^Steering:/)).not.toBeInTheDocument();
  await expect.element(page.getByText(/^Queued:/)).not.toBeInTheDocument();

  await userEvent.keyboard("line one{Shift>}{Enter}{/Shift}line two");
  await expectPromptValue(composer, "line one\nline two");
  expect(chat.sent).toHaveLength(3);
});

function PrefixHarness({
  store,
  onAbort,
  onAction,
}: {
  store: ReturnType<typeof scriptedChat>["store"];
  onAbort: () => Promise<void>;
  onAction: (action: string) => void;
}) {
  const keymap = useMemo(
    () => createConfigKeymap(resolveKeymap({ bindings: {}, direct: {} }, { host: "browser" })),
    [],
  );
  const handle = useCallback(
    (action: string) => {
      onAction(action);
      if (action === "abort-turn") void onAbort();
    },
    [onAbort, onAction],
  );
  usePrefixMode(keymap, handle, true);
  const [memory] = useState(chatTranscriptStore);
  return (
    // Swallow keydown at the bubble phase: only a capture-phase handler can still see the chord.
    <div className="h-screen w-full" onKeyDown={(event) => event.stopPropagation()}>
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={NO_FILES}
        memory={memory}
        onSend={async () => {}}
        onAbort={onAbort}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>
  );
}

test("prefix mode works while the composer has the keyboard: prefix . aborts and plain keys stay in the field", async () => {
  const script = scriptedChat(recorded([], { state: workingChat() }));
  const actions: string[] = [];
  const aborts: number[] = [];
  await render(
    <PrefixHarness
      store={script.store}
      onAction={(action) => actions.push(action)}
      onAbort={async () => {
        aborts.push(Date.now());
      }}
    />,
  );
  await vi.waitFor(() => expect(script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard("keep this");
  await expectPromptValue(composer, "keep this");

  // The window capture-phase handler sees the chord before the textarea and takes the dot.
  await prefixThen(".");
  await vi.waitFor(() => expect(aborts).toHaveLength(1));
  expect(actions).toContain("abort-turn");
  await expectPromptValue(composer, "keep this");

  // The composer still owns plain keys after the chord.
  await userEvent.keyboard("!");
  await expectPromptValue(composer, "keep this!");
});

/** The scrollable node LegendList owns, wherever it nests it under its test id. */
function scrollNode(): HTMLElement {
  const root = document.querySelector<HTMLElement>('[data-testid="chat-timeline"]');
  if (root === null) throw new Error("chat timeline missing");
  const candidates = [root, ...root.querySelectorAll<HTMLElement>("*")];
  const node = candidates.find(
    (element) => element.scrollHeight > element.clientHeight + 4 && element.clientHeight > 0,
  );
  if (node === undefined) throw new Error("chat timeline has no scrollable node");
  return node;
}

const atEnd = (node: HTMLElement) => node.scrollTop + node.clientHeight >= node.scrollHeight - 12;

/** The row under the top edge of the transcript: the one the user was reading. */
function topRowKey(): string | undefined {
  const node = scrollNode();
  const box = node.getBoundingClientRect();
  return [...node.querySelectorAll<HTMLElement>("[data-row-key]")].find(
    (row) => row.getBoundingClientRect().bottom > box.top + 1,
  )?.dataset["rowKey"];
}

test("auto-scroll follows the stream at the end and stays put after the user scrolls up", async () => {
  const chat = await renderChat(longChat(80));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  const node = scrollNode();
  const before = node.scrollTop;
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -1200 } });
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBeLessThan(before - 100));

  chat.script.push({
    type: "event",
    sequence: 1,
    event: { type: "item", item: { kind: "notice", id: "n-live", text: "A new line arrives." } },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  // The new row is offscreen because the view stayed where the user left it.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(scrollNode().scrollTop).toBeLessThan(before - 100);

  // Back at the end, the follow resumes for the next update.
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: 2000 }, times: 10 });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  chat.script.push({
    type: "event",
    sequence: 2,
    event: {
      type: "item",
      item: { kind: "user-message", id: "u-live", text: "After the scroll." },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(2));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
});

test.each([
  { name: "fully offscreen", delta: -3000, tailMounted: false },
  { name: "in overscan", delta: -100, tailMounted: true },
])(
  "a request arriving $name reveals itself, takes focus and can be answered",
  async ({ delta, tailMounted }) => {
    const chat = await renderChat(longChat(80));
    await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
    await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: delta } });
    await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(false));
    expect(scrollNode().querySelector('[data-row-key="long-79"]') !== null).toBe(tailMounted);
    const request = {
      kind: "user-request" as const,
      id: "history-request",
      request: "confirm" as const,
      title: "Proceed?",
      body: null,
      options: [],
      placeholder: null,
      prefill: null,
      expiresAt: null,
      status: "pending" as const,
    };
    chat.script.push({
      type: "event",
      sequence: 1,
      event: { type: "item", item: request },
    });
    const yes = page.getByRole("radio", { name: "Yes" });
    await expect.element(yes).toHaveFocus();
    await vi.waitFor(() => {
      const viewport = scrollNode().getBoundingClientRect();
      const control = yes.element().getBoundingClientRect();
      expect(control.top).toBeGreaterThanOrEqual(viewport.top);
      expect(control.bottom).toBeLessThanOrEqual(
        page.getByRole("textbox", { name: "Message" }).element().getBoundingClientRect().top,
      );
    });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(chat.responded).toEqual([{ requestId: "history-request", value: true }]),
    );
    chat.script.push({
      type: "event",
      sequence: 2,
      event: { type: "item", item: { ...request, status: "answered", answer: true } },
    });
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
    await expect.element(page.getByRole("radio")).not.toBeInTheDocument();
  },
);

test.each(["working", "settled"] as const)(
  "answering the newest request reveals an older pending request in a %s transcript",
  async (turn) => {
    const older = {
      kind: "user-request" as const,
      id: "older-request",
      request: "confirm" as const,
      title: "Older permission",
      body: null,
      options: [],
      placeholder: null,
      prefill: null,
      expiresAt: null,
      status: "pending" as const,
    };
    const newest = { ...older, id: "newer-request", title: "Newer permission" };
    const items: ChatItem[] = [
      { kind: "user-message", id: "old-prompt", text: "Start" },
      READ("fold-work", "older.ts"),
      ...Array.from({ length: 35 }, (_, index): ChatItem => ({
        kind: "notice",
        id: `old-before-${index}`,
        text: `Before permission ${index}`,
      })),
      older,
      ...Array.from({ length: 35 }, (_, index): ChatItem => ({
        kind: "notice",
        id: `old-after-${index}`,
        text: `After permission ${index}`,
      })),
      ...Array.from({ length: 40 }, (_, index): ChatItem => ({
        kind: "user-message",
        id: `later-${index}`,
        text: `Later prompt ${index}`,
      })),
      newest,
    ];
    const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, turn }, items }));
    const newerYes = page
      .getByRole("radiogroup", { name: "Newer permission" })
      .getByRole("radio", { name: "Yes" });
    await expect.element(newerYes).toHaveFocus();
    expect(page.getByRole("radiogroup", { name: "Older permission" }).elements()).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(chat.responded).toEqual([{ requestId: "newer-request", value: true }]),
    );
    chat.script.push({
      type: "event",
      sequence: 1,
      event: { type: "item", item: { ...newest, status: "answered", answer: true } },
    });
    const olderYes = page
      .getByRole("radiogroup", { name: "Older permission" })
      .getByRole("radio", { name: "Yes" });
    await expect.element(olderYes).toHaveFocus();
    await vi.waitFor(() => {
      const control = olderYes.element().getBoundingClientRect();
      expect(control.top).toBeGreaterThanOrEqual(scrollNode().getBoundingClientRect().top);
      expect(control.bottom).toBeLessThanOrEqual(
        page.getByRole("textbox", { name: "Message" }).element().getBoundingClientRect().top,
      );
    });
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(chat.responded).toEqual([
        { requestId: "newer-request", value: true },
        { requestId: "older-request", value: true },
      ]),
    );
    chat.script.push({
      type: "event",
      sequence: 2,
      event: { type: "item", item: { ...older, status: "answered", answer: true } },
    });
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
  },
);

test("expanding a fold near the end does not drag the tail back into view", async () => {
  const items: ChatItem[] = Array.from({ length: 40 }, (_, index) => ({
    kind: "assistant-message" as const,
    id: `fold-${index}`,
    streaming: false,
    text: `Answer ${index}.`,
  }));
  items.push(
    {
      kind: "tool-call",
      id: "fold-tool-1",
      name: "read",
      arguments: '{"path":"src/a.ts"}',
      status: "done",
      output: "a",
      diff: null,
    },
    {
      kind: "tool-call",
      id: "fold-tool-2",
      name: "read",
      arguments: '{"path":"src/b.ts"}',
      status: "done",
      output: "b",
      diff: null,
    },
    {
      kind: "assistant-message",
      id: "fold-last",
      streaming: true,
      text: "Still streaming.",
    },
  );
  const chat = await renderChat(recorded([], { state: workingChat(), items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  // The user is reading above the end: a fold expanding under them must not re-pin the tail.
  const end = scrollNode().scrollTop;
  // 20 px is inside the library's 10 % re-pin threshold, so a layout trigger would still re-pin.
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -20 } });
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBeLessThan(end - 10));
  const before = scrollNode().scrollTop;
  const call = page.getByRole("button", { name: "Read src/a.ts" });
  await expect.element(call).toBeVisible();
  // A native click: `userEvent.click` scrolls the row into view first, which would move the list.
  const callElement = call.element();
  if (!(callElement instanceof HTMLElement)) throw new Error("the tool row is not a button");
  callElement.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  // A layout change is not a data append: the tail must not re-pin over the user's position.
  expect(Math.abs(scrollNode().scrollTop - before)).toBeLessThan(2);
});

test("keyboard opening a focused fold just above the viewport keeps the reading row", async () => {
  const items: ChatItem[] = [
    ...Array.from({ length: 20 }, (_, index): ChatItem => ({
      kind: "notice",
      id: `before-${index}`,
      text: `Before ${index}`,
    })),
    { kind: "user-message", id: "above", text: "Do the work" },
    READ("above-work", "above.ts"),
    { kind: "assistant-message", id: "above-answer", text: "Done", streaming: false },
    ...Array.from({ length: 50 }, (_, index): ChatItem => ({
      kind: "notice",
      id: `after-${index}`,
      text: `After ${index}`,
    })),
  ];
  const memory = chatTranscriptStore();
  memory.remember({ key: "turn:above", index: 21 }, false);
  const chat = await renderChat(
    recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items }),
    {},
    { memory },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const fold = page.getByRole("button", { name: "Worked" });
  await expect.element(fold).toBeVisible();
  const button = fold.element();
  if (!(button instanceof HTMLElement)) throw new Error("the fold is not a button");
  button.focus();
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: 160 } });
  await vi.waitFor(() =>
    expect(button.getBoundingClientRect().bottom).toBeLessThan(
      scrollNode().getBoundingClientRect().top,
    ),
  );
  expect(document.activeElement).toBe(button);
  const reading = topRowKey();
  await userEvent.keyboard("{Enter}");
  await expect.element(fold).toHaveAttribute("aria-expanded", "true");
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(topRowKey()).toBe(reading);
});

/** A fresh transcript per test: the list's item identities must not outlive one render. */
const userAndAnswer = (): ChatItem[] => [
  { kind: "user-message", id: "u1", text: "Fix the auth test.", acceptedAt: Date.now() },
  {
    kind: "assistant-message",
    id: "a1",
    streaming: false,
    text: "Done.",
    receivedAt: Date.now(),
  },
];

const READ = (id: string, path: string): ChatItem => ({
  kind: "tool-call",
  id,
  name: "read",
  arguments: `{"path":"${path}"}`,
  status: "done",
  output: "contents",
  diff: null,
});

async function expectSteeredWorkVisible() {
  // Both segments keep their fold: the earlier one has settled, the last one is live, and the
  // work the user opened stays reachable through the steering updates.
  await expect.element(page.getByRole("button", { name: "Worked" }).first()).toBeVisible();
  // A segment with no work yet is a plain `Working` row, not a disclosure.
  await expect.element(page.getByText("Working", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Read old.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Read current.ts" })).toBeVisible();
}

test("steering queue changes never hide work while a turn runs, even with duplicate prompts", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "old", text: "same prompt" },
    READ("old-work", "old.ts"),
    { kind: "user-message", id: "current", text: "same prompt" },
    READ("current-work", "current.ts"),
  ];
  const chat = await renderChat(recorded([], { state: workingChat(), items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  // Open both folds: a steering update re-projects the turn and must not close what the user read.
  await userEvent.click(page.getByRole("button", { name: "Worked" }));
  await userEvent.click(page.getByRole("button", { name: /^Working/ }));
  await expectSteeredWorkVisible();
  chat.script.push({
    type: "event",
    sequence: 1,
    event: { type: "item", item: { kind: "user-message", id: "steer", text: "same prompt" } },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await expectSteeredWorkVisible(); // The message arrives before the queue update.
  chat.script.push({
    type: "event",
    sequence: 2,
    event: { type: "state", state: { ...workingChat(), steering: ["same prompt"] } },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(2));
  await expectSteeredWorkVisible();
  chat.script.push({ type: "event", sequence: 3, event: { type: "state", state: workingChat() } });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(3));
  await expectSteeredWorkVisible();
  chat.script.push({
    type: "event",
    sequence: 4,
    event: { type: "state", state: { ...IDLE_CHAT, turn: "settled" } },
  });
  // The live fold becomes the settled one under the same key, so the open work stays open.
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "Worked" }).elements()).toHaveLength(2),
  );
  await expect.element(page.getByRole("button", { name: "Read current.ts" })).toBeVisible();
});

test("a narrating turn folds to one row, keeps its last message and expands back to its work", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Fix the auth test." },
    { kind: "assistant-message", id: "a0", streaming: false, text: "Let me read the test first." },
    READ("t1", "src/a.ts"),
    READ("t2", "src/b.ts"),
    { kind: "assistant-message", id: "a1", streaming: false, text: "Now the module." },
    { kind: "assistant-message", id: "a2", streaming: false, text: "Fixed." },
  ];
  const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  const fold = page.getByRole("button", { name: "Worked" });
  await expect.element(fold).toBeVisible();
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  // T3's shape: the prompt, the fold and the turn's terminal message; the narration between them
  // is behind the fold with the work.
  await expect.element(page.getByText("Fix the auth test.")).toBeVisible();
  await expect.element(page.getByText("Fixed.")).toBeVisible();
  expect(page.getByText("Let me read the test first.").elements()).toHaveLength(0);
  expect(page.getByText("Now the module.").elements()).toHaveLength(0);
  expect(page.getByRole("button", { name: "Read src/a.ts" }).elements()).toHaveLength(0);

  await userEvent.click(fold);
  await expect.element(fold).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("Let me read the test first.")).toBeVisible();
  await expect.element(page.getByText("Now the module.")).toBeVisible();
  // Each call is its own row: the first disclosure is the chronology, the second its result.
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Read src/b.ts" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Read src/a.ts" }));
  await expect.element(page.getByText("contents")).toBeVisible();

  // Closing the fold hides the work again without losing the call's own disclosure.
  await userEvent.click(fold);
  expect(page.getByRole("button", { name: "Read src/a.ts" }).elements()).toHaveLength(0);
  await userEvent.click(fold);
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();
  await expect.element(page.getByText("contents")).toBeVisible();
});

test("the live turn is one row naming its action, opens to its work and becomes Worked", async () => {
  const readA: ChatToolCall = {
    kind: "tool-call",
    id: "t1",
    name: "read",
    arguments: '{"path":"src/a.ts"}',
    status: "running",
    output: "first file contents",
    diff: null,
  };
  const readB: ChatToolCall = {
    kind: "tool-call",
    id: "t2",
    name: "read",
    arguments: '{"path":"src/b.ts","offset":123,"limit":20}',
    status: "running",
    output: null,
    diff: null,
  };
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Fix the auth test." },
    readA,
    readB,
  ];
  const startedAt = Date.now() - 12_000;
  const chat = await renderChat(
    recorded([], { state: workingChat({ turnStartedAt: startedAt }), items }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The live turn is one row naming the last action that started, with the whole turn's time.
  // A running row adds its state to the accessible name, so the header is matched by its time.
  const live = page.getByRole("button", { name: /^Reading src\/b\.ts for (1[2-9]|[2-9]\d)s$/ });
  await expect.element(live).toBeVisible();
  await expect.element(live).toHaveAttribute("aria-expanded", "false");
  expect(page.getByRole("button", { name: /^Read src\/a\.ts/ }).elements()).toHaveLength(0);

  await userEvent.click(live);
  await expect.element(live).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(page.getByRole("button", { name: "Reading src/b.ts, running" }));
  await expect.element(page.getByText(/"offset": 123/)).toMatchTextContent(/"limit": 20/);
  live.element().focus();
  await expect
    .element(page.getByRole("button", { name: /^Reading src\/a\.ts, running$/ }))
    .toBeVisible();

  // B finished first: the same row and clock name A again.
  chat.script.push({
    type: "event",
    sequence: 1,
    event: { type: "item", item: { ...readB, status: "done" } },
  });
  await expect
    .element(page.getByRole("button", { name: /^Reading src\/a\.ts for (1[2-9]|[2-9]\d)s$/ }))
    .toBeVisible();

  // Every action finished while the turn continues: the row falls back to Working, still on the
  // turn's own clock.
  chat.script.push({
    type: "event",
    sequence: 2,
    event: { type: "item", item: { ...readA, status: "done" } },
  });
  await expect
    .element(page.getByRole("button", { name: /^Working for (1[2-9]|[2-9]\d)s$/ }))
    .toHaveFocus();
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();

  // The same fold settles: the row says Worked for the turn and the work stays open.
  chat.script.push({
    type: "event",
    sequence: 3,
    event: {
      type: "state",
      state: {
        ...IDLE_CHAT,
        turn: "settled",
        turnStartedAt: startedAt,
        turnEndedAt: startedAt + 12_000,
      },
    },
  });
  await expect.element(page.getByRole("button", { name: "Worked for 12s" })).toBeVisible();
  expect(page.getByRole("button", { name: /^Working/ }).elements()).toHaveLength(0);
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();
});

test("a fresh history opens a command's output in two clicks", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Check the three files." },
    READ("r1", "src/a.ts"),
    READ("r2", "src/b.ts"),
    READ("r3", "src/c.ts"),
    {
      kind: "tool-call",
      id: "t-run",
      name: "bash",
      arguments: '{"command":"pnpm test"}',
      status: "done",
      output: "Tests  8 passed (8)",
      diff: null,
    },
  ];
  const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // Closed, the turn is one row; nothing of its work is on screen.
  await expect.element(page.getByRole("button", { name: "Worked" })).toBeVisible();
  expect(page.getByText("Tests  8 passed (8)").elements()).toHaveLength(0);

  // First click: the flat chronology — three paths and the command, each its own row.
  await userEvent.click(page.getByRole("button", { name: "Worked" }));
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Read src/b.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Read src/c.ts" })).toBeVisible();
  const command = page.getByRole("button", { name: "pnpm test" });
  await expect.element(command).toBeVisible();
  expect(page.getByText("Tests  8 passed (8)").elements()).toHaveLength(0);

  // Second click: that call's own result, in place.
  await userEvent.click(command);
  await expect.element(page.getByText("Tests  8 passed (8)")).toBeVisible();
});

test("a running call's output updates under its open row and survives the finish", async () => {
  const startedAt = Date.now() - 5_000;
  const running: ChatToolCall = {
    kind: "tool-call",
    id: "t-run",
    name: "bash",
    arguments: '{"command":"pnpm test"}',
    status: "running",
    output: "1 failed",
    diff: null,
  };
  const items: ChatItem[] = [{ kind: "user-message", id: "u1", text: "Run the suite." }, running];
  const chat = await renderChat(
    recorded([], { state: workingChat({ turnStartedAt: startedAt }), items }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  const heading = page.getByRole("button", { name: /^Running pnpm for \d+s$/ });
  await expect.element(heading).toBeVisible();
  await userEvent.hover(heading);
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("pnpm test");
  await userEvent.click(heading);
  const command = page.getByRole("button", { name: "Running pnpm" });
  await userEvent.click(command);
  await expect.element(page.getByText("1 failed")).toBeVisible();

  // Each replacement of the call updates the body in place, without closing it.
  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: { ...running, output: "1 failed | 11 passed (12)" },
    },
  });
  await expect.element(page.getByText("1 failed | 11 passed (12)")).toBeVisible();

  // A finished call keeps the open body; the turn's header moves on to its duration.
  chat.script.push(
    {
      type: "event",
      sequence: 2,
      event: { type: "item", item: { ...running, status: "done", output: "Tests  8 passed (8)" } },
    },
    {
      type: "event",
      sequence: 3,
      event: {
        type: "state",
        state: {
          ...IDLE_CHAT,
          turn: "settled",
          turnStartedAt: startedAt,
          turnEndedAt: startedAt + 5_000,
        },
      },
    },
  );
  await expect.element(page.getByRole("button", { name: "Worked for 5s" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "pnpm test" })).toHaveFocus();
  await expect.element(page.getByText("Tests  8 passed (8)")).toBeVisible();
});

test("a live turn with nothing to hide is a plain Working row", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Say hi." },
    { kind: "assistant-message", id: "a1", text: "Hi", streaming: true },
  ];
  await renderChat(
    recorded([], { state: workingChat({ turnStartedAt: Date.now() - 12_000 }), items }),
  );

  // Nothing to disclose, so the row is not a control; the streaming answer stays outside it.
  // The base layer is the accessible text; the shimmer copy is hidden from assistive technology.
  await expect
    .poll(() => document.querySelector('[data-slot="text-shimmer-base"]')?.textContent)
    .toMatch(/^Working for \d+s$/);
  expect(page.getByRole("button", { name: /^Working/ }).elements()).toHaveLength(0);
  await expect.element(page.getByText("Hi", { exact: true })).toBeVisible();
});

test("a message's actions and time ride together, quiet until hover or keyboard focus", async () => {
  const chat = await renderChat(
    recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items: userAndAnswer() }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  const copies = page.getByRole("button", { name: "Copy message" });
  await vi.waitFor(() => expect(copies.elements()).toHaveLength(2));
  const actionsRow = copies.first().element().parentElement;
  if (actionsRow === null) throw new Error("the copy action has no row");
  // Mounted but quiet until the message is hovered or the keyboard reaches the action.
  expect(getComputedStyle(actionsRow).opacity).toBe("0");
  await expect.element(copies.first()).toHaveAttribute("tabindex", "0");
  // The clock is part of the same row, before Copy as the user's wireframe places it.
  const clock = actionsRow.querySelector("time");
  if (clock === null) throw new Error("the message has no clock");
  expect(clock.textContent).not.toBe("");
  expect(clock.getBoundingClientRect().left).toBeLessThan(
    copies.first().element().getBoundingClientRect().left,
  );

  const bubble = page.getByRole("article", { name: "Your message" }).element();
  const before = bubble.getBoundingClientRect();
  await userEvent.hover(bubble);
  await vi.waitFor(() => expect(getComputedStyle(actionsRow).opacity).toBe("1"));

  // Revealing the row moves nothing: the text keeps its place and height, and the row sits beside
  // the bubble rather than over it or under it.
  const after = bubble.getBoundingClientRect();
  expect(after.x).toBeCloseTo(before.x, 1);
  expect(after.y).toBeCloseTo(before.y, 1);
  expect(after.width).toBeCloseTo(before.width, 1);
  expect(after.height).toBeCloseTo(before.height, 1);
  const row = actionsRow.getBoundingClientRect();
  // The actions sit under the bubble on their own line, inside the lane's right edge.
  expect(row.top).toBeGreaterThanOrEqual(after.bottom - 1);
  expect(row.right).toBeLessThanOrEqual(after.right + 1);

  // Keyboard focus reveals the same row with the pointer elsewhere, so a hover-only action is
  // never the only way in. The log is the transcript's own tab stop; Tab reaches each message's
  // action in DOM order.
  await userEvent.hover(page.getByRole("textbox", { name: "Message" }));
  await vi.waitFor(() => expect(getComputedStyle(actionsRow).opacity).toBe("0"));
  const log = page.getByRole("log", { name: "Chat transcript" });
  log.element().focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(page.elementLocator(clock)).toHaveFocus();
  await expect
    .element(page.getByRole("tooltip"))
    .toMatchTextContent(new RegExp(String(new Date().getFullYear())));
  await userEvent.keyboard("{Tab}");
  await expect.element(copies.first()).toHaveFocus();
  await vi.waitFor(() => expect(getComputedStyle(actionsRow).opacity).toBe("1"));
  // The icon explains itself on keyboard focus, not only on hover.
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("Copy message");
  await userEvent.keyboard("{Tab}");
  const answerRow = copies.last().element().parentElement;
  if (answerRow === null) throw new Error("the answer's copy action has no row");
  // The answer's clock is its first action, before Copy.
  await vi.waitFor(() => expect(getComputedStyle(answerRow).opacity).toBe("1"));
  await userEvent.keyboard("{Tab}");
  await expect.element(copies.last()).toHaveFocus();
});

test("message controls fit under long text and remain reachable in a split pane", async () => {
  const acceptedAt = Date.now() - 86_400_000;
  const prompt = (text: string) => (
    <UserMessageItem
      item={{ kind: "user-message", id: text, text, acceptedAt }}
      onRewind={() => {}}
    />
  );
  const long = "abcdefgh".repeat(90);
  await render(
    <div className="overflow-auto" data-testid="pane">
      {prompt("hello world")}
      {prompt(long)}
      <AssistantMessageItem
        answer
        item={{ kind: "assistant-message", id: "short", streaming: false, text: "Done." }}
      />
      <AssistantMessageItem
        answer
        item={{
          kind: "assistant-message",
          id: "a",
          streaming: false,
          text: long,
          model: { provider: "alpha", id: "a-1" },
        }}
      />
    </div>,
  );
  const pane = page.getByTestId("pane").element();
  pane.style.width = "736px";
  const articles = page.getByRole("article").elements();
  const range = document.createRange();
  range.selectNodeContents(page.getByText("hello world").element());
  expect(range.getClientRects()).toHaveLength(1);
  const copies = page.getByRole("button", { name: "Copy message" }).elements();
  const measure = (width: number) => {
    pane.style.width = `${width}px`;
    expect(pane.scrollWidth).toBe(pane.clientWidth);
    return articles.map((article, index) => {
      const rect = article.getBoundingClientRect();
      const actions = copies[index]!.parentElement!;
      const box = actions.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(pane.getBoundingClientRect().left);
      expect(box.right).toBeLessThanOrEqual(pane.getBoundingClientRect().right + 1);
      return { box, rect, actions };
    });
  };
  for (const { box, rect } of measure(736).slice(0, 3)) {
    expect(box.top).toBeGreaterThanOrEqual(rect.bottom - 1);
    expect(box.right).toBeLessThanOrEqual(rect.right + 1);
  }
  const split = measure(320);
  for (const { box, rect } of split) expect(box.top).toBeGreaterThanOrEqual(rect.bottom);
  await vi.waitFor(() =>
    expect(split.every(({ actions }) => getComputedStyle(actions).opacity === "1")).toBe(true),
  );
  copies.at(-1)!.focus();
  const answerActions = copies.at(-1)!.parentElement!;
  const model = answerActions.querySelector<HTMLElement>('[role="img"]');
  if (model === null) throw new Error("the answer has no model key");
  model.focus();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("alpha/a-1");
  expect(answerActions.querySelector("time")).toBeNull();
});

test("answer Markdown keeps the lane through completion, hover and focus", async () => {
  const text = `${"A long paragraph. ".repeat(18)}\n\n\`\`\`ts\nconst value = "${"x".repeat(150)}";\n\`\`\``;
  const tree = (streaming: boolean) => (
    <div data-testid="lane" className="overflow-auto">
      <AssistantMessageItem
        answer
        item={{ kind: "assistant-message", id: "a", streaming, text, receivedAt: Date.now() }}
      />
    </div>
  );
  const screen = await render(tree(true));
  const lane = page.getByTestId("lane").element();
  const answer = page.getByRole("article", { name: "Agent message" });
  const measure = () => {
    const article = answer.element();
    expect(lane.scrollWidth).toBe(lane.clientWidth);
    expect(article.querySelector("pre")).not.toBeNull();
    return [
      article,
      article.querySelector("p")!,
      article.querySelector('[data-streamdown="code-block"]')!,
    ].map((node) => {
      const rect = node.getBoundingClientRect();
      expect(rect.width).toBeGreaterThanOrEqual(lane.clientWidth - 4);
      return [rect.left, rect.width];
    });
  };
  for (const width of [736, 580, 576, 320]) {
    lane.style.width = `${width}px`;
    await screen.rerender(tree(true));
    const before = measure();
    await screen.rerender(tree(false));
    expect(measure()).toEqual(before);
    await userEvent.hover(answer);
    expect(measure()).toEqual(before);
    await userEvent.unhover(answer);
    const copy = page.getByRole("button", { name: "Copy message" }).element();
    copy.focus();
    expect(measure()).toEqual(before);
    const controls = copy.parentElement!.getBoundingClientRect();
    expect(controls.top).toBeGreaterThanOrEqual(answer.element().getBoundingClientRect().bottom);
    expect(controls.bottom).toBeLessThanOrEqual(lane.getBoundingClientRect().bottom);
  }
});

test("a long prompt folds its text behind one control and copies all of it", async () => {
  const clipboard = stubClipboard(async () => undefined);
  const prompt = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of the prompt.`).join(
    "\n",
  );
  const chat = await renderChat(
    recorded([], {
      state: { ...IDLE_CHAT, turn: "settled" },
      items: [{ kind: "user-message", id: "u1", text: prompt, acceptedAt: Date.now() }],
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  const bubble = page.getByRole("article", { name: "Your message" });
  await expect.element(bubble).toBeVisible();
  const lane = bubble.element().parentElement?.parentElement;
  if (lane === null || lane === undefined) throw new Error("the message has no lane");
  // The bubble takes at most four fifths of the column, so a long prompt does not become the lane.
  expect(bubble.element().getBoundingClientRect().width).toBeLessThanOrEqual(
    lane.getBoundingClientRect().width * 0.8 + 1,
  );

  const show = page.getByRole("button", { name: "Show full message" });
  await expect.element(show).toBeVisible();
  const body = bubble.element().querySelector("[data-user-message-body]");
  if (!(body instanceof HTMLElement)) throw new Error("the prompt has no body");
  await vi.waitFor(() => expect(body.clientHeight).toBeLessThan(body.scrollHeight));
  const folded = body.clientHeight;
  await expect.element(show).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(show);
  await expect
    .element(page.getByRole("button", { name: "Show less" }))
    .toHaveAttribute("aria-expanded", "true");
  await vi.waitFor(() => expect(body.clientHeight).toBeGreaterThan(folded * 2));

  // Copy takes the whole prompt, never the visible part or a transfer wrapper.
  await userEvent.hover(bubble);
  await userEvent.click(page.getByRole("button", { name: "Copy message" }));
  await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith(prompt));
  clipboard.restore();
});

test("a long active path leaves the timer visible and is readable by keyboard", async () => {
  const path = "src/".repeat(60) + "index.ts";
  const items: ChatItem[] = [
    { kind: "user-message", id: "u", text: "Read" },
    {
      kind: "tool-call",
      id: "r",
      name: "read",
      arguments: JSON.stringify({ path }),
      status: "running",
      diff: null,
      output: null,
    },
  ];
  await renderChat(
    recorded([], { state: workingChat({ turnStartedAt: Date.now() - 12000 }), items }),
  );
  const heading = page.getByRole("button", { name: /^Reading src/ });
  await expect.element(heading).toBeVisible();
  const timer = page
    .getByText(/for \d+s$/)
    .element()
    .getBoundingClientRect();
  const bounds = heading.element().getBoundingClientRect();
  expect(timer.right).toBeLessThanOrEqual(bounds.right);
  expect(timer.left).toBeGreaterThan(bounds.left);
  page.getByRole("log").element().focus();
  await userEvent.keyboard("{Tab}{Tab}");
  await expect.element(heading).toHaveFocus();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent(`Reading ${path}`);
});

test("keyboard hints keep both search terms and scope in a narrow turn", async () => {
  const pattern = "very-long-query-".repeat(8);
  const glob = "**/*.ts";
  const path = `src/${"nested/".repeat(15)}tests`;
  const items: ChatItem[] = [
    { kind: "user-message", id: "u", text: "Find it" },
    {
      kind: "tool-call",
      id: "search",
      name: "grep",
      arguments: JSON.stringify({ pattern, glob, path }),
      status: "running",
      output: null,
      diff: null,
    },
  ];
  await renderChat(recorded([], { state: workingChat({ turnStartedAt: Date.now() }), items }));
  const log = page.getByRole("log").element();
  log.style.width = "320px";
  const header = page.getByRole("button", { name: /^Searching .* for / });
  await expect.element(header).toBeVisible();
  header.element().focus();
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toMatchTextContent(pattern);
  await expect.element(tooltip).toMatchTextContent(glob);
  await expect.element(tooltip).toMatchTextContent(path);
  await userEvent.keyboard("{Enter}");
  const call = page.getByRole("button", { name: /^Searching .*, running$/ });
  await expect.element(call).toBeVisible();
  await userEvent.keyboard("{Tab}");
  await expect.element(call).toHaveFocus();
  await expect.element(tooltip).toMatchTextContent(pattern);
  await expect.element(tooltip).toMatchTextContent(glob);
  await expect.element(tooltip).toMatchTextContent(path);
});

test("a truncated or live row's tooltip carries the whole target on keyboard focus", async () => {
  const command = "pnpm test --filter @corral/web --reporter=verbose ./src/modules/chat";
  const longPath =
    "src/modules/chat/chat-view.browser.test.tsx.and-a-name-that-does-not-fit-in-any-lane-at-all";
  const running: ChatToolCall = {
    kind: "tool-call",
    id: "t-run",
    name: "bash",
    arguments: JSON.stringify({ command }),
    status: "running",
    output: null,
    diff: null,
  };
  const read: ChatToolCall = {
    kind: "tool-call",
    id: "t-read",
    name: "read",
    arguments: JSON.stringify({ path: longPath }),
    status: "done",
    output: "contents",
    diff: null,
  };
  await render(
    <div className="w-80">
      <Button type="button">Start</Button>
      <TranscriptRow
        row={{ kind: "tool", key: "t-run", call: running, label: "Running pnpm", action: "run" }}
        expanded={new Set()}
        onToggleFold={() => {}}
        waiting={false}
      />
      <TranscriptRow
        row={{ kind: "item", key: "t-read", item: read }}
        expanded={new Set()}
        onToggleFold={() => {}}
        waiting={false}
      />
    </div>,
  );

  // A running command's row names only its program; the tooltip holds what to run. Keyboard focus
  // opens it, as it does on hover, so the full target does not need the mouse.
  const runRow = page.getByRole("button", { name: "Running pnpm" });
  await expect.element(runRow).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Start" }));
  await userEvent.keyboard("{Tab}");
  await expect.element(runRow).toHaveFocus();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent(command);

  // A path the row had to cut is complete in the tooltip, reached by focus alone.
  const readRow = page.getByRole("button", { name: `Read ${longPath}` });
  await expect.element(readRow).toBeVisible();
  const readLabel = [...readRow.element().querySelectorAll("span")][1];
  if (readLabel === undefined) throw new Error("the read row has no label");
  expect(readLabel.scrollWidth).toBeGreaterThan(readLabel.clientWidth);
  await userEvent.keyboard("{Tab}");
  await expect.element(readRow).toHaveFocus();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent(`Read ${longPath}`);
});

test("an answer shows no actions row while its text is still arriving", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Say hi.", acceptedAt: Date.now() },
    {
      kind: "assistant-message",
      id: "a1",
      text: "Hi",
      streaming: true,
      receivedAt: Date.now(),
      model: { provider: "alpha", id: "a-1" },
    },
  ];
  const chat = await renderChat(
    recorded([], { state: workingChat({ turnStartedAt: Date.now() - 3_000 }), items }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // Only the user's message carries actions; the streaming answer has no received time to claim.
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "Copy message" }).elements()).toHaveLength(1),
  );
  const answer = page.getByRole("article", { name: "Agent message" }).element();
  expect(answer.parentElement?.querySelector("time") ?? null).toBeNull();
});

test("only a turn's answer carries the actions row, so commentary leaves no gap", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Fix it." },
    { kind: "assistant-message", id: "a1", streaming: false, text: "First." },
    { kind: "assistant-message", id: "a2", streaming: false, text: "Second." },
  ];
  const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "Copy message" }).elements()).toHaveLength(2),
  );
  const messages = page.getByRole("article", { name: "Agent message" }).elements();
  expect(messages).toHaveLength(2);
  // The commentary has no actions row of its own; the answer under it does.
  expect(messages[0]?.parentElement?.querySelector("button") ?? null).toBeNull();
  expect(messages[1]?.parentElement?.querySelector("button") ?? null).not.toBeNull();
});

test("a turn's answer starts where its fold header does, and its commentary in the work column", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Fix it." },
    READ("t1", "src/a.ts"),
    { kind: "assistant-message", id: "a1", streaming: false, text: "First." },
    { kind: "assistant-message", id: "a2", streaming: false, text: "Second." },
  ];
  const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  const fold = page.getByRole("button", { name: "Worked" });
  await expect.element(fold).toBeVisible();
  const headerText = fold.element().querySelector("span");
  if (headerText === null) throw new Error("the fold header has no label");
  const answer = page.getByRole("article", { name: "Agent message" }).last();
  // The answer is the turn's text, so it takes the header's column rather than the work column.
  expect(
    Math.abs(
      answer.element().getBoundingClientRect().left - headerText.getBoundingClientRect().left,
    ),
  ).toBeLessThanOrEqual(1);

  await userEvent.click(fold);
  const commentary = page.getByRole("article", { name: "Agent message" }).first();
  const call = page.getByRole("button", { name: "Read src/a.ts" });
  const callText = [...call.element().querySelectorAll("span")][1];
  if (callText === undefined) throw new Error("the call row has no label");
  // A commentary block narrates the work, so it lines up with the rows it narrates.
  expect(
    Math.abs(
      commentary.element().getBoundingClientRect().left - callText.getBoundingClientRect().left,
    ),
  ).toBeLessThanOrEqual(1);
});

test("copy writes the message's own text and answers with a check", async () => {
  const clipboard = stubClipboard(async () => undefined);
  const chat = await renderChat(
    recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items: userAndAnswer() }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // `loaded` is the store's state, not the transcript's: the rows commit a render later, and
  // reading the button in between finds nothing under load.
  const copies = page.getByRole("button", { name: "Copy message" });
  await vi.waitFor(() => expect(copies.elements()).toHaveLength(2));
  const answerCopy = copies.last();
  await userEvent.hover(page.getByRole("article", { name: "Agent message" }));
  const glyph = () => answerCopy.element().querySelector("svg")?.innerHTML ?? "";
  const copyGlyph = glyph();
  expect(copyGlyph).not.toBe("");
  await userEvent.click(answerCopy);
  await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("Done."));
  // The check glyph is the action's only feedback — no toast and no label change — so the swap is
  // the observable result of the copy.
  await expect.poll(glyph).not.toBe(copyGlyph);
  clipboard.restore();
});

test.each(["missing", "denied"])(
  "a %s clipboard raises one toast and leaves the composer's line alone",
  async (failure) => {
    const clipboard =
      failure === "missing"
        ? removeClipboard()
        : stubClipboard(() => Promise.reject(new Error("The system denied clipboard access.")));
    const chat = await renderChat(
      recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items: userAndAnswer() }),
    );
    await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

    await userEvent.hover(page.getByRole("article", { name: "Agent message" }));
    await userEvent.click(page.getByRole("button", { name: "Copy message" }).last());
    // A one-off failure belongs to the window's toast stack, naming the operation and the cause.
    await expect.element(page.getByText("Could not copy message")).toBeVisible();
    await expect
      .element(
        page.getByText(
          failure === "denied" ? "The system denied clipboard access." : "Could not copy message",
        ),
      )
      .toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1);
    // Nothing is reported over the composer and no error enters the transcript.
    expect(page.getByRole("alert").elements()).toHaveLength(0);
    clipboard.restore();
  },
);

test("quoting a selection puts a blockquote at the composer's caret", async () => {
  const chat = await renderChat();
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(RECORDED_SEQUENCE));

  // This stream's text is the live turn's commentary, so the fold opens it first.
  await userEvent.click(page.getByRole("button", { name: /^Waiting for input/ }));
  const article = page.getByRole("article", { name: "Agent message" }).element();
  const paragraph = article.querySelector("p");
  if (paragraph === null) throw new Error("the answer has no paragraph");
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));

  // Only a selection inside an assistant message raises the action.
  const quote = page.getByRole("button", { name: "Quote selection" });
  await expect.element(quote).toBeVisible();
  await userEvent.click(quote);

  const composer = page.getByRole("textbox", { name: "Message" });
  await expectPromptValue(composer, "> Waits on the condition instead of a fixed delay.\n\n");
  await expect.element(composer).toHaveFocus();
  // The caret is on the line below the quote, where the comment goes.
  await vi.waitFor(() => {
    const field = composer.element();
    const selection = window.getSelection();
    expect(selection?.isCollapsed).toBe(true);
    expect(field.children.length).toBeGreaterThanOrEqual(3);
    expect(
      selection?.anchorNode !== null &&
        selection?.anchorNode !== undefined &&
        field.lastElementChild?.contains(selection.anchorNode),
    ).toBe(true);
  });
  await userEvent.keyboard("x");
  await expectPromptValue(composer, "> Waits on the condition instead of a fixed delay.\n\nx");
});

test("a selection outside an assistant message raises no quote action", async () => {
  const chat = await renderChat();
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(RECORDED_SEQUENCE));

  const range = document.createRange();
  range.selectNodeContents(page.getByRole("article", { name: "Your message" }).element());
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));

  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(page.getByRole("button", { name: "Quote selection" }).elements()).toHaveLength(0);
});

test("a session's own memory opens its folds", async () => {
  // The workspace keeps one memory per session; a tab switch mounts the pane again with it.
  const memory = chatTranscriptStore();
  memory.toggle("turn:u1");
  memory.toggle("t1");
  const chat = await renderChat(RECORDED_CHAT, {}, { memory });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // Both the turn and the read's own body were left open, so its output is already visible.
  await expect.element(page.getByText(/import \{ expect, it \}/)).toBeVisible();
});

test("another session's memory leaves the same transcript closed", async () => {
  const chat = await renderChat(RECORDED_CHAT, {}, { memory: chatTranscriptStore() });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // No memory means the live turn is one closed row: its calls are not rendered at all.
  await expect.element(page.getByRole("button", { name: /^Waiting for input/ })).toBeVisible();
  expect(page.getByRole("button", { name: "Read src/auth.test.ts" }).elements()).toHaveLength(0);
});

test("a session's memory reopens the transcript on the row it was reading", async () => {
  // A tab switch unmounts the pane; the workspace hands the new mount the row it was left on.
  const memory = chatTranscriptStore();
  memory.remember({ key: "long-100", index: 100 }, false);
  const chat = await renderChat(longChat(160), {}, { memory });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  await vi.waitFor(() => expect(topRowKey()).toBe("long-100"));
  // It is neither the tail nor the start: the end follow was not re-armed by the mount.
  expect(atEnd(scrollNode())).toBe(false);
  expect(scrollNode().scrollTop).toBeGreaterThan(0);
});

test("coming back to a session that was at the end resumes the end follow", async () => {
  // A session left at the end remembers that, not only its row: the next item must still arrive
  // at the bottom instead of leaving the view 81 px short of it.
  const memory = chatTranscriptStore();
  memory.remember({ key: "turn:long-100", index: 20 }, true);
  const chat = await renderChat(longChat(160), {}, { memory });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: { kind: "user-message", id: "u-return", text: "After the return." },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
});

test("a remembered row that no longer exists reopens near where it was", async () => {
  const snapshot = longChat(160)[0];
  if (snapshot?.type !== "snapshot") throw new Error("longChat does not start with a snapshot");
  const rows = chatRows({
    items: snapshot.snapshot.items.map((entry) => entry.item),
    turn: "working",
  });
  const expected = rows[30]?.key;
  expect(expected).toBeDefined();

  const memory = chatTranscriptStore();
  // The row is gone — its fold was closed again — so the row at the same index stands in for it.
  memory.remember({ key: "turn:gone", index: 30 }, false);
  const chat = await renderChat(longChat(160), {}, { memory });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  await vi.waitFor(() => expect(topRowKey()).toBe(expected));
  expect(scrollNode().scrollTop).toBeGreaterThan(0);
  expect(atEnd(scrollNode())).toBe(false);
});

test("a streaming reasoning row is not live while the agent waits on the user", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u-wait", text: "Fix the auth test." },
    { kind: "reasoning", id: "r-wait", text: "The race is the timeout.", streaming: true },
    {
      kind: "user-request",
      id: "q-wait",
      request: "confirm",
      title: "Run the suite?",
      body: null,
      options: [],
      placeholder: null,
      prefill: null,
      expiresAt: null,
      status: "pending",
    },
  ];
  const chat = await renderChat(recorded([], { state: workingChat(), items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The reasoning lives inside the live fold; open it to read the row.
  await userEvent.click(page.getByRole("button", { name: /^Waiting for input/ }));

  // The stream is open, but nothing is being thought: the row is quiet, headed by its preview.
  const log = page.getByRole("log", { name: "Chat transcript" });
  const row = log.getByRole("button", { name: /The race is the timeout\./ });
  await expect.element(row).toBeVisible();
  expect(log.getByRole("button", { name: "Thinking" }).elements()).toHaveLength(0);
  expect(log.element().querySelector('[data-component="text-shimmer"]')).toBeNull();
});

test("closing the tab and coming back keeps this session's scroll position", async () => {
  const memory = chatTranscriptStore();
  const first = await renderChat(longChat(160), {}, { memory });
  await vi.waitFor(() => expect(first.script.store.getSnapshot().loaded).toBe(true));

  // Read somewhere above the end.
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -1200 } });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(false));
  const reading = topRowKey();
  expect(reading).toBeDefined();
  expect(scrollNode().scrollTop).toBeGreaterThan(0);
  await first.unmount();

  // The pane mounts again on the way back to this tab, with this session's memory: the same row is
  // under the top edge, and the end follow was not re-armed by the mount.
  const second = await renderChat(longChat(160), {}, { memory });
  await vi.waitFor(() => expect(topRowKey()).toBe(reading));
  expect(atEnd(scrollNode())).toBe(false);
  await second.unmount();
});

test("the live rows shimmer only when motion is allowed", async () => {
  await emulateMotion("reduce");
  // The live rows are rendered on their own: the shimmer is the kit's media query, and the list
  // that mounts them is the other tests' subject.
  await render(
    <div className="h-screen w-full">
      <TranscriptRow
        row={{ kind: "working", key: "working", startedAt: null }}
        expanded={new Set()}
        onToggleFold={() => {}}
        waiting={false}
      />
      <TranscriptRow
        row={{
          kind: "item",
          key: "r-shimmer",
          item: { kind: "reasoning", id: "r-shimmer", text: "The race.", streaming: true },
        }}
        expanded={new Set(["r-shimmer"])}
        onToggleFold={() => {}}
        waiting={false}
      />
    </div>,
  );

  const roots = [...document.querySelectorAll<HTMLElement>('[data-component="text-shimmer"]')];
  const sweeps = [...document.querySelectorAll<HTMLElement>('[data-slot="text-shimmer-sweep"]')];
  if (roots.length !== 2 || sweeps.length !== 2)
    throw new Error("the two live labels did not mount");
  const [working, thinking] = roots;
  const [workingSweep, thinkingSweep] = sweeps;
  expect(working!.parentElement!.getBoundingClientRect().height).toBeCloseTo(
    thinking!.parentElement!.getBoundingClientRect().height,
    1,
  );
  expect(getComputedStyle(workingSweep!).animationName).toBe("none");
  expect(getComputedStyle(thinkingSweep!).animationName).toBe("none");

  await emulateMotion("no-preference");
  await vi.waitFor(() =>
    expect(getComputedStyle(workingSweep!).animationName).toBe("text-shimmer-window"),
  );
  expect(getComputedStyle(thinkingSweep!).animationName).toBe("text-shimmer-window");
});

test("a blocked turn reports waiting instead of suggesting ongoing work", async () => {
  await render(
    <div className="h-screen w-full">
      <TranscriptRow
        row={{
          kind: "turn",
          key: "turn:u1",
          rows: [],
          hidden: new Set<string>(),
          live: true,
          activeLabel: "Read src/a.ts",
          startedAt: Date.now() - 12_000,
          endedAt: null,
        }}
        expanded={new Set()}
        onToggleFold={() => {}}
        waiting
      />
    </div>,
  );

  await expect.element(page.getByText("Waiting for input")).toBeVisible();
});

test("a running call's label shimmers until the call finishes", async () => {
  const call: ChatToolCall = {
    kind: "tool-call",
    id: "t-running",
    name: "bash",
    arguments: '{"command":"pnpm test"}',
    status: "running",
    output: null,
    diff: null,
  };
  await render(
    <div className="h-screen w-full">
      <TranscriptRow
        row={{ kind: "tool", key: "t-running", call, label: "Run pnpm test", action: "run" }}
        expanded={new Set()}
        onToggleFold={() => {}}
        waiting={false}
      />
    </div>,
  );

  expect(
    document.querySelector('[data-component="text-shimmer"]')?.getAttribute("data-active"),
  ).toBe("true");
});

test("a call's body is what it produced, not the arguments its row already names", async () => {
  const run: ChatItem = {
    kind: "tool-call",
    id: "t-run",
    name: "bash",
    arguments: '{"command":"pnpm test"}',
    status: "running",
    output: "1 failed | 11 passed",
    diff: null,
  };
  const write: ChatItem = {
    kind: "tool-call",
    id: "t-write",
    name: "Write",
    arguments: '{"file_path":"src/new.ts","content":"export {}"}',
    status: "done",
    output: null,
    diff: null,
  };
  const patch: ChatItem = {
    kind: "tool-call",
    id: "t-patch",
    name: "apply_patch",
    arguments: "",
    status: "done",
    output: null,
    diff: {
      path: null,
      text: [
        "--- src/x.ts",
        "+++ src/x.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "--- src/y.ts",
        "+++ src/y.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
        "",
      ].join("\n"),
    },
  };
  await render(
    <div className="h-screen w-full">
      {[run, write, patch].map((item) => (
        <TranscriptRow
          key={item.id}
          row={{ kind: "item", key: item.id, item }}
          expanded={new Set([run.id, write.id, patch.id])}
          onToggleFold={() => {}}
          waiting={false}
        />
      ))}
    </div>,
  );

  // The command is the row's label, so the open body is the output it produced.
  await expect.element(page.getByText("1 failed | 11 passed")).toBeVisible();
  expect(page.getByText('{"command":"pnpm test"}').elements()).toHaveLength(0);
  // The row truncates a long command, so the body carries the whole command above its output.
  await expect.element(page.getByText("pnpm test", { exact: true })).toBeVisible();
  // A write carries a whole file, so its card heads the new text with the path it wrote.
  await expect.element(page.getByText("src/new.ts")).toBeVisible();
  await expect.element(page.getByText("export {}", { exact: true })).toBeVisible();
  expect(
    page.getByText('{"file_path":"src/new.ts","content":"export {}"}').elements(),
  ).toHaveLength(0);
  // A patch that changed several files names each of them in its own section.
  await expect.element(page.getByText("src/x.ts")).toBeVisible();
  await expect.element(page.getByText("src/y.ts")).toBeVisible();
  await expect.element(page.getByText("Changed 2 files")).toBeVisible();
});

test("a call with no inspectable body is a non-interactive row", async () => {
  const call: ChatToolCall = {
    kind: "tool-call",
    id: "t-empty",
    name: "read",
    arguments: '{"path":"src/a.ts"}',
    status: "done",
    output: null,
    diff: null,
  };
  const rendered = await render(
    <div className="h-screen w-full">
      <TranscriptRow
        row={{ kind: "tool", key: "t-empty", call, label: "Read src/a.ts", action: "read" }}
        expanded={new Set()}
        onToggleFold={() => {}}
        waiting={false}
      />
    </div>,
  );

  await expect.element(page.getByText("Read src/a.ts")).toBeVisible();
  expect(rendered.container.querySelector("[aria-expanded], button")).toBeNull();
});

test("an open call pins under its open turn while the call's body scrolls past", async () => {
  const long: ChatToolCall = {
    kind: "tool-call",
    id: "t-long",
    name: "bash",
    arguments: '{"command":"pnpm test --coverage"}',
    status: "done",
    output: Array.from({ length: 60 }, (_, line) => `line ${line + 1}`).join("\n"),
    diff: null,
  };
  const short: ChatToolCall = {
    kind: "tool-call",
    id: "t-short",
    name: "bash",
    arguments: '{"command":"pnpm lint"}',
    status: "done",
    output: "ok",
    diff: null,
  };
  const turn: ChatRow = {
    kind: "turn",
    key: "turn:u1",
    rows: [
      {
        kind: "tool",
        key: "t-long",
        call: long,
        label: "pnpm test --coverage",
        action: "run",
      },
      { kind: "tool", key: "t-short", call: short, label: "pnpm lint", action: "run" },
    ],
    hidden: new Set(["t-long", "t-short"]),
    live: false,
    activeLabel: null,
    startedAt: null,
    endedAt: null,
  };
  const rendered = await render(
    <div className="h-40">
      <div data-testid="scroller" className="h-full overflow-y-auto">
        <TranscriptRow
          row={turn}
          expanded={new Set(["turn:u1", "t-long"])}
          onToggleFold={() => {}}
          waiting={false}
        />
      </div>
    </div>,
  );
  const scroller = rendered.container.querySelector<HTMLElement>('[data-testid="scroller"]');
  if (scroller === null) throw new Error("the scroller is missing");
  const row = (name: string): HTMLElement => {
    const found = [...scroller.querySelectorAll<HTMLElement>("[aria-expanded]")].find((node) =>
      node.textContent?.includes(name),
    );
    if (found === undefined) throw new Error(`the ${name} row is missing`);
    return found;
  };
  const offset = (name: string) =>
    Math.round(row(name).getBoundingClientRect().top - scroller.getBoundingClientRect().top);

  scroller.scrollTop = 100;
  await vi.waitFor(() => expect(offset("Worked")).toBe(0));
  // The open call stacks under the turn's pinned row rather than covering it.
  const headerHeight = row("Worked").getBoundingClientRect().height;
  expect(Math.abs(offset("pnpm test --coverage") - headerHeight)).toBeLessThanOrEqual(1);
});

test("opening a turn fold at the end keeps the row that was clicked where it is", async () => {
  // A long turn, then a finished turn whose fold sits at the tail: the shape a settled transcript
  // ends in. The fold must not re-pin the end under the pointer that opened it.
  const items: ChatItem[] = [{ kind: "user-message", id: "u1", text: "Tell me about the build." }];
  for (let index = 0; index < 40; index += 1) {
    items.push({
      kind: "assistant-message",
      id: `tail-${index}`,
      streaming: false,
      text: `Answer ${index}. The quick brown fox jumps over the lazy dog, twice.`,
    });
  }
  items.push(
    { kind: "user-message", id: "u2", text: "Fix the auth test." },
    READ("t1", "src/a.ts"),
    READ("t2", "src/b.ts"),
    { kind: "assistant-message", id: "a1", streaming: false, text: "Done." },
  );
  const chat = await renderChat(recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  // The list measures its first window before it is stable; a disclosure before that lands on
  // estimates. Wait for the frame the rows are measured in.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  const fold = page.getByRole("button", { name: "Worked" }).element();
  if (!(fold instanceof HTMLElement)) throw new Error("the fold is not a button");
  const before = fold.getBoundingClientRect().top;
  // A native click: `userEvent.click` scrolls the row into view first, which would move the list.
  fold.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const after = page.getByRole("button", { name: "Worked" }).element().getBoundingClientRect().top;
  expect(Math.abs(after - before)).toBeLessThan(2);
});

test("the transcript scrolls from the keyboard and the end follow is released and re-taken", async () => {
  const chat = await renderChat(longChat(160));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  const log = page.getByRole("log", { name: "Chat transcript" });
  log.element().focus();
  await expect.element(log).toHaveFocus();

  const before = scrollNode().scrollTop;
  await userEvent.keyboard("{PageUp}");
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBeLessThan(before - 100));
  const afterPageUp = scrollNode().scrollTop;

  // An appended row must not drag the view back while the user is reading above the end.
  chat.script.push({
    type: "event",
    sequence: 1,
    event: { type: "item", item: { kind: "notice", id: "n-key", text: "Typed while reading." } },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(scrollNode().scrollTop).toBeLessThan(afterPageUp + 2);
  expect(atEnd(scrollNode())).toBe(false);

  // End takes the follow again, and the next row does arrive at the bottom.
  await userEvent.keyboard("{End}");
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  chat.script.push({
    type: "event",
    sequence: 2,
    event: {
      type: "item",
      item: { kind: "user-message", id: "u-key", text: "Back at the end." },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(2));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  // At the end, ArrowUp is the handler's 48 px step (a native arrow scroll is a different
  // amount), and the row appended after it must stay offscreen because the handler released.
  const atEndTop = scrollNode().scrollTop;
  await userEvent.keyboard("{ArrowUp}");
  await vi.waitFor(() => {
    const top = scrollNode().scrollTop;
    expect(atEndTop - top).toBeGreaterThanOrEqual(47);
    expect(atEndTop - top).toBeLessThanOrEqual(49);
  });
  chat.script.push({
    type: "event",
    sequence: 3,
    event: { type: "item", item: { kind: "notice", id: "n-arrow", text: "Above the tail." } },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(3));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(atEnd(scrollNode())).toBe(false);

  // Home and the arrow keys move without a pointer.
  await userEvent.keyboard("{Home}");
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBe(0));
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBeGreaterThan(20));
});

test("a modified Home moves only through the keyboard handler and releases the follow", async () => {
  const chat = await renderChat(longChat(160));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  const log = page.getByRole("log", { name: "Chat transcript" });
  log.element().focus();
  await expect.element(log).toHaveFocus();

  // Ctrl+Home has no native list scroll; the handler's Home branch is what moves it and releases.
  await userEvent.keyboard("{Control>}{Home}{/Control}");
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBe(0));
  chat.script.push({
    type: "event",
    sequence: 1,
    event: { type: "item", item: { kind: "notice", id: "n-home", text: "After Home." } },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(atEnd(scrollNode())).toBe(false);
});

test("an open live fold keeps the end in view as work arrives", async () => {
  const chat = await renderChat(longChat(160));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  // The last turn is the live one; open it and read the bottom, where the new work will land.
  await userEvent.click(page.getByRole("button", { name: /^Working/ }));
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: 2000 }, times: 10 });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: {
        kind: "tool-call",
        id: "late-call",
        name: "read",
        arguments: '{"path":"src/late.ts"}',
        status: "running",
        output: null,
        diff: null,
      },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
});

test("a wheel back to the bottom re-arms the follow after a keyboard release", async () => {
  const chat = await renderChat(longChat(160));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  const log = page.getByRole("log", { name: "Chat transcript" });
  log.element().focus();
  await expect.element(log).toHaveFocus();

  const before = scrollNode().scrollTop;
  await userEvent.keyboard("{PageUp}");
  await vi.waitFor(() => expect(scrollNode().scrollTop).toBeLessThan(before - 100));

  // The wheel returns to the bottom without End; that must re-arm the latch.
  await userEvent.wheel(log, { delta: { y: 2000 }, times: 10 });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: { kind: "user-message", id: "u-wheel", text: "After the wheel." },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
});

test("the composer's growth keeps the end pinned and a reader who was away in place", async () => {
  const chat = await renderChat(longChat(160));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const draft = "one\ntwo\nthree\nfour\nfive";

  // The dock grows, so the transcript's viewport shrinks: the end stays in view.
  const fullHeight = scrollNode().clientHeight;
  await composer.fill(draft);
  await vi.waitFor(() => expect(scrollNode().clientHeight).toBeLessThan(fullHeight));
  const grownHeight = scrollNode().clientHeight;
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0),
  );

  // Shrinking the dock grows the viewport; the end stays pinned instead of being released by the
  // clamp the browser applies to the scroll position.
  await composer.fill("");
  await vi.waitFor(() => expect(scrollNode().clientHeight).toBeGreaterThan(grownHeight));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0),
  );

  // A reader away from the end keeps the row they are reading when the dock grows.
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -1200 } });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(false));
  const reading = scrollNode().scrollTop;
  await composer.fill(draft);
  await vi.waitFor(() => expect(scrollNode().clientHeight).toBeLessThan(fullHeight));
  expect(scrollNode().scrollTop).toBe(reading);
  await expect.element(page.getByRole("button", { name: "Scroll to end" })).toBeVisible();
});

test("a scroll-to-end control counts what arrived while the view was away and returns on Enter", async () => {
  const chat = await renderChat(longChat(160));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  // At the end there is no control: the newest row is already in view.
  expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0);

  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -1500 } });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(false));

  // Away with nothing new, the control is the direction alone.
  await expect.element(page.getByRole("button", { name: "Scroll to end" })).toBeVisible();

  const push = (sequence: number, id: string) =>
    chat.script.push({
      type: "event",
      sequence,
      event: { type: "item", item: { kind: "user-message", id, text: `While away ${id}.` } },
    });
  push(1, "u-away-1");
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));
  await expect
    .element(page.getByRole("button", { name: "Scroll to end, 1 new row" }))
    .toBeVisible();
  chat.script.push({
    type: "event",
    sequence: 2,
    event: {
      type: "item",
      item: { kind: "assistant-message", id: "a-stream", streaming: true, text: "First" },
    },
  });
  chat.script.push({
    type: "event",
    sequence: 3,
    event: {
      type: "item",
      item: { kind: "assistant-message", id: "a-stream", streaming: true, text: "First token" },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(3));
  const control = page.getByRole("button", { name: "Scroll to end, 2 new rows" });
  await expect.element(control).toBeVisible();
  // It floats at the composer's top edge instead of taking a row of the composer's column: the
  // transcript's last rows stay where they are when it appears.
  const pill = control.element().getBoundingClientRect();
  const composerTop = page
    .getByRole("textbox", { name: "Message" })
    .element()
    .getBoundingClientRect().top;
  expect(pill.bottom).toBeLessThanOrEqual(composerTop);

  // The transcript's last Tab stop is the control, so the composer reaches it backwards.
  page.getByRole("textbox", { name: "Message" }).element().focus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(control).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0),
  );
  // The control unmounts under the keyboard, so the transcript takes the keys, not the body.
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toHaveFocus();

  // The follow is live again, so the next row arrives at the bottom and no count comes back.
  push(4, "u-away-3");
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(4));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
});

test("a request arriving while the view is away takes it and leaves no scroll-to-end control", async () => {
  const chat = await renderChat(longChat(80));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -3000 } });
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(false));
  await expect.element(page.getByRole("button", { name: "Scroll to end" })).toBeVisible();

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: {
        kind: "user-request",
        id: "away-request",
        request: "confirm",
        title: "Proceed?",
        body: null,
        options: [],
        placeholder: null,
        prefill: null,
        expiresAt: null,
        status: "pending",
      },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(1));

  // The jump already returned the view to what arrived; a control here would be a second answer.
  await expect.element(page.getByRole("radio", { name: "Yes" })).toHaveFocus();
  expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0);
});

test("a composition-confirming Enter never sends; the next real Enter sends once", async () => {
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  composer.element().focus();
  await userEvent.keyboard("hello");
  const field = composer.element();
  if (!(field instanceof HTMLElement)) throw new Error("the composer is not an element");

  const keydown = (isComposing: boolean) =>
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing,
        bubbles: true,
        cancelable: true,
      }),
    );

  // Chrome/Firefox order: the confirming keydown comes inside the composition.
  field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  keydown(true);
  field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  expect(chat.sent).toHaveLength(0);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "hello", mode: "prompt" }]));
  // The composition's Enter never sends, even once the real Enter's send has landed.
  expect(chat.sent).toHaveLength(1);

  // Safari order: the composition ends first, so the next Enter is the confirming one.
  await userEvent.keyboard("world");
  field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  keydown(false);
  expect(chat.sent).toHaveLength(1);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "world", mode: "prompt" }));
  expect(chat.sent).toHaveLength(2);
});

for (const size of [500, 2000, 5000]) {
  test(
    `a ${size}-item transcript stays virtualized and a streamed delta stays responsive`,
    { timeout: 60_000 },
    async () => {
      const { mounted, p95 } = await measureTranscriptPerf(size);
      expect(mounted).toBeLessThan(100);
      expect(p95).toBeLessThan(100);
    },
  );
}

test("a refused watch shows the store's failure and the view does not retry it in a loop", async () => {
  const { ORPCError } = await import("@orpc/client");
  const { createChatStore } = await import("@corral/client/chat-store");
  const { Store } = await import("@corral/client/store");
  let attempts = 0;
  const source = {
    state: new Store({ status: "connected" as const }),
    watch: () => {
      attempts += 1;
      return Promise.reject(
        new ORPCError("CHAT_UNAVAILABLE", {
          defined: true,
          data: { message: "This build has no chat driver for pi.", reason: "no-driver" },
        }),
      );
    },
  };
  const store = createChatStore(source, "session-refused");
  const memory = chatTranscriptStore();
  await render(
    <div className="h-screen w-full">
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={NO_FILES}
        memory={memory}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );
  await expect.element(page.getByText("This build has no chat driver for pi.")).toBeVisible();
  // The store retries once per connection change, then waits: two attempts, not a loop. A retry
  // queued by the failure would have run after one task boundary; none is queued after it.
  await vi.waitFor(() => expect(attempts).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(attempts).toBe(2);
  store.close();
});

test("the context ring beside Send carries the agent's reading and is not a submit", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({ context: { usedTokens: 45_000, maxTokens: 200_000 } }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const meter = page.getByRole("button", { name: "Context window 23% used" });
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(meter).toBeVisible();

  await userEvent.hover(meter);
  await expect.element(page.getByText("Context window · 23% · 45k/200k tokens")).toBeVisible();
  await userEvent.unhover(meter);

  // The ring is a reading inside the composer's form: a press must not submit the draft.
  await composer.fill("Fix the test");
  await userEvent.click(meter);
  await vi.waitFor(() => expect(chat.sent).toEqual([]));
  await expectPromptValue(composer, "Fix the test");
});

test("the composer row shows the driver's model and reasoning and opens their choosers", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One" },
      { provider: "stub", id: "stub-2", name: "Stub Two" },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "low", "medium", "high"],
  });
  const { openModel, openReasoning } = await renderChat(recorded([], { state }));

  const model = page.getByRole("button", { name: "Model Stub One" });
  const reasoning = page.getByRole("button", { name: "Reasoning Default (Medium)" });
  await expect.element(model).toBeEnabled();
  await expect.element(reasoning).toBeEnabled();

  await userEvent.click(model);
  expect(openModel).toHaveBeenCalledTimes(1);
  // The level control is its own menu now; the chooser is the chord's path.
  await userEvent.click(reasoning);
  await expect.element(page.getByRole("menu", { name: /^Reasoning/ })).toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "High", exact: true }))
    .toBeVisible();
  expect(openReasoning).not.toHaveBeenCalled();
});

test("without a driver list both composer controls are disabled", async () => {
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }));

  await expect.element(page.getByRole("button", { name: "Model none" })).toBeDisabled();
  const thinking = page.getByRole("button", { name: "Reasoning Unknown" });
  await expect.element(thinking).toBeDisabled();
  await expect.element(thinking).toHaveTextContent("Unknown");
  expect(chat.openReasoning).not.toHaveBeenCalled();
  expect(chat.openModel).not.toHaveBeenCalled();
});

const permission = {
  kind: "user-request",
  id: "p1",
  category: "permission",
  request: "select",
  title: "Read file?",
  target: "notes.md",
  scope: "Workspace",
  body: null,
  placeholder: null,
  prefill: null,
  expiresAt: null,
  status: "pending",
  options: [
    { label: "Allow once", value: "once", role: "primary" },
    { label: "Allow for session", value: "session", role: "session" },
    { label: "Deny", value: "no", role: "destructive" },
  ],
} satisfies ChatItem;
const question = {
  ...permission,
  category: "question",
  request: "input",
  id: "question",
  title: "Which branch?",
  options: [],
} satisfies ChatItem;
const declined = {
  declinedIds: [permission.id],
  newPendingPermissionIds: [],
  failedIds: [],
  alreadyResolvedIds: [],
};

test("a request arriving mid-draft leaves typing alone; switching requests keeps each answer separate", async () => {
  const decline = vi.fn<NonNullable<ChatViewProps["onDeclinePermissions"]>>(async () => declined);
  const chat = await renderChat(recorded([]), { onDeclinePermissions: decline });
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("ordinary draft");
  chat.script.push({ type: "event", sequence: 1, event: { type: "item", item: question } });
  const form = page.getByRole("form", { name: "Chat message" });
  const field = form.getByRole("textbox", { name: question.title });
  await expect.element(field).toBeVisible();
  await expect.element(message).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(decline).not.toHaveBeenCalled();
  await field.fill("feature");
  chat.script.push({ type: "event", sequence: 2, event: { type: "item", item: permission } });
  await expect.element(page.getByText("2 of 2")).toBeVisible();
  await expect.element(field).toHaveFocus();
  await form.getByRole("button", { name: "Previous" }).click();
  await expect.element(page.getByText("1 of 2")).toBeVisible();
  await form.getByRole("button", { name: "More options" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Allow for session" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  expect(chat.responded).toEqual([]);
  await expect.element(form.getByRole("radio", { name: "Allow once" })).toBeVisible();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(form.getByRole("radio", { name: "Allow once" })).toHaveFocus();
  await userEvent.keyboard("{End}{Home}{End}{Space}");
  await expect.element(field).toHaveValue("feature");
  await field.click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(chat.responded).toEqual([
      { requestId: "p1", value: "no" },
      { requestId: "question", value: "feature" },
    ]),
  );
  await expectPromptValue(message, "ordinary draft");
  expect(chat.sent).toEqual([]);
});

test.each(["already-resolved", "expired", "not-found"] as const)(
  "a failed answer keeps text and a %s retry retires the form",
  async (status) => {
    const answer = vi
      .fn<ChatViewProps["onRespond"]>()
      .mockRejectedValueOnce(new Error("Answer refused"))
      .mockResolvedValueOnce({ status });
    await renderChat(recorded([], { items: [question] }), { onRespond: answer });
    const field = page.getByRole("textbox", { name: question.title });
    await field.fill("my branch");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Answer refused");
    await expect.element(field).toHaveValue("my branch");
    expect(page.getByText("Answer refused").elements()).toHaveLength(1);
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await expect.element(field).not.toBeInTheDocument();
    await expect
      .element(page.getByText(`${question.title}: ${status.replace("-", " ")}`))
      .toBeVisible();
  },
);

test.each(["success", "new permission", "decline failed", "send failed"])(
  "redirect a permission: %s",
  async (outcome) => {
    const result = Promise.withResolvers<ChatDeclinePermissionsOutput>();
    const decline = vi.fn<NonNullable<ChatViewProps["onDeclinePermissions"]>>(
      (_ids: string[]) => result.promise,
    );
    const chat = await renderChat(recorded([], { items: [permission] }), {
      onDeclinePermissions: decline,
      onSend: async () => {
        if (outcome === "send failed") throw new Error("Delivery failed");
      },
    });
    const message = page.getByRole("textbox", { name: "Message" });
    await message.fill("Do something else");
    await userEvent.keyboard("{Enter}{Enter}");
    expect(decline.mock.calls).toEqual([[[permission.id]]]);
    expect(chat.sent).toEqual([]);
    const changed = outcome === "new permission";
    const failed = outcome === "decline failed";
    if (changed)
      chat.script.push({
        type: "event",
        sequence: 1,
        event: { type: "item", item: { ...permission, id: "p2", title: "New permission?" } },
      });
    result.resolve({
      ...declined,
      declinedIds: failed ? [] : [permission.id],
      newPendingPermissionIds: changed ? ["p2"] : [],
      failedIds: failed ? [{ id: permission.id, message: "Could not decline" }] : [],
    });
    const blocked = changed || failed;
    await vi.waitFor(() =>
      expect(chat.sent).toEqual(blocked ? [] : [{ text: "Do something else", mode: "prompt" }]),
    );
    await vi.waitFor(() =>
      expect(page.getByRole("radiogroup").elements()).toHaveLength(blocked ? 1 : 0),
    );
    await vi.waitFor(() =>
      expect(page.getByText(/Permissions changed|Could not decline/).elements()).toHaveLength(
        blocked ? 1 : 0,
      ),
    );
    expect(
      page
        .getByRole("radiogroup", { name: changed ? "New permission?" : permission.title })
        .elements(),
    ).toHaveLength(blocked ? 1 : 0);
    await expectPromptValue(message, outcome === "success" ? "" : "Do something else");
  },
);

test("pending and failed uploads never decline a permission", async () => {
  const decline = vi.fn<NonNullable<ChatViewProps["onDeclinePermissions"]>>(async () => declined);
  const upload = Promise.withResolvers<never>();
  const uploadFile = vi.fn<NonNullable<ChatViewProps["attachments"]>["upload"]>(
    () => upload.promise,
  );
  await renderChat(recorded([], { items: [permission] }), {
    onDeclinePermissions: decline,
    attachments: { upload: uploadFile, preview: async () => "" },
  });
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("Use this instead");
  const data = new DataTransfer();
  data.items.add(new File(["draft"], "draft.txt"));
  message
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  await userEvent.keyboard("{Enter}");
  expect(decline).not.toHaveBeenCalled();
  upload.reject(new Error("Upload refused"));
  await expect.element(page.getByRole("button", { name: "Retry draft.txt" })).toBeVisible();
  expect(decline).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
  expect(decline).not.toHaveBeenCalled();
});

test("resolved requests stay inside the work fold as read-only outcomes", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u", text: "Inspect files" },
    { ...permission, status: "answered", answer: "session" },
    { ...question, status: "dismissed" },
    { ...question, id: "expired", title: "Which folder?", status: "expired" },
  ];
  await renderChat(recorded([], { items }));
  const log = page.getByRole("log", { name: "Chat transcript" });
  const fold = log.getByRole("button", { name: /^Worked/ });
  await expect.element(fold).toBeVisible();
  expect(log.getByText(/Answered|Dismissed|Expired/).elements()).toHaveLength(0);
  await fold.click();
  await expect.element(log.getByText("Answered: Allow for session")).toBeVisible();
  await expect.element(log.getByText("Dismissed")).toBeVisible();
  await expect.element(log.getByText("Expired")).toBeVisible();
  expect(log.getByRole("radio").elements()).toHaveLength(0);
  expect(log.getByRole("textbox").elements()).toHaveLength(0);
});

test("search opens the turn and the matching command and marks only its output fragment", async () => {
  const script = scriptedChat(RECORDED_CHAT);
  chats.push(script);
  const view = (reveal?: ChatViewProps["reveal"]) => (
    <div className="h-screen">
      <ChatView
        store={script.store}
        agent="pi"
        followUp
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
        files={NO_FILES}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        reveal={reveal}
      />
    </div>
  );
  const screen = await render(view());
  await expect
    .element(page.getByRole("button", { name: /Waiting for input/ }))
    .toHaveAttribute("aria-expanded", "false");
  await screen.rerender(
    view({ query: "11 passed", itemId: "t2", subagentId: null, nonce: 1, seq: 4 }),
  );
  await expect
    .element(page.getByRole("button", { name: "pnpm vitest run src/auth.test.ts" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(
      () =>
        [...(CSS.highlights.get("chat-current") ?? [])]
          .find((range) => range instanceof Range)
          ?.cloneContents().textContent,
    )
    .toBe("11 passed");
});

test("the composer docks until the first read confirms an empty chat", async () => {
  const { script } = await renderChat([]);
  const field = page.getByRole("textbox", { name: "Message" });
  const middle = () => {
    const box = field.element().getBoundingClientRect();
    return box.top + box.height / 2;
  };
  expect(middle()).toBeGreaterThan(innerHeight * 0.75);
  script.push(...recorded([]));
  await expect.poll(middle).toBeLessThan(innerHeight * 0.65);
});

test("a new task with an initial prompt keeps the composer docked while the first chat snapshot is empty", async () => {
  const { script } = await renderChat([], {}, { followUp: true, hasInitialPrompt: true });
  const field = page.getByRole("textbox", { name: "Message" });
  const middle = () => {
    const box = field.element().getBoundingClientRect();
    return box.top + box.height / 2;
  };
  script.push(...recorded([]));
  await expect.poll(middle).toBeGreaterThan(innerHeight * 0.75);
});

test("a stopped chat shows the stored next-turn variant instead of the previous turn's", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: { provider: "stub", id: "stub-1", name: "Stub One" },
        models: [{ provider: "stub", id: "stub-1", name: "Stub One" }],
        variant: "low",
        selection: {
          model: { provider: "stub", id: "stub-1" },
          level: null,
          variant: { kind: "named", name: "balanced" },
        },
      }),
    }),
    {},
    { followUp: true, stopped: {}, variants: true },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect.element(page.getByText("Stub One", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Balanced", { exact: true })).toBeVisible();
  expect(page.getByText("Low", { exact: true }).elements()).toHaveLength(0);
});

test("a stopped chat treats persisted working and blocked state as history, so a new prompt can start", async () => {
  const chat = await renderChat(
    recorded([], {
      state: {
        ...workingChat(),
        sendBlocked: {
          reason: "boundary-unknown",
          message: "Later turns are paused.",
        },
      },
    }),
    {},
    { followUp: true, stopped: {} },
  );
  const field = page.getByRole("textbox", { name: "Message" });
  await userEvent.type(field, "continue after restart");
  const submit = page.getByRole("button", { name: "Send" });
  await expect.element(submit).toBeEnabled();
  await userEvent.click(submit);
  await vi.waitFor(() =>
    expect(chat.sent).toEqual([{ text: "continue after restart", mode: "prompt" }]),
  );
});

test("unconfirmed delivery exposes Stop session even while the draft is non-empty", async () => {
  const stopSession = vi.fn<() => Promise<void>>(async () => {});
  const chat = await renderChat(
    recorded([], {
      state: {
        ...workingChat(),
        sendBlocked: {
          reason: "boundary-unknown",
          message: "Later turns are paused.",
        },
      },
    }),
    { onStopSession: stopSession },
  );
  await userEvent.type(page.getByRole("textbox", { name: "Message" }), "keep this draft");
  const stop = page.getByRole("button", { name: "Stop session" });
  await expect.element(stop).toBeEnabled();
  await userEvent.click(stop);
  await vi.waitFor(() => expect(stopSession).toHaveBeenCalledOnce());
  expect(chat.sent).toHaveLength(0);
});

test("edit explains work, queued messages and unconfirmed delivery without navigation buttons", async () => {
  const script = scriptedChat(
    recorded([], {
      state: workingChat(),
      items: [
        { kind: "user-message", id: "u", text: "prompt" },
        { kind: "error", id: "blocked", text: "delivery problem" },
      ],
    }),
  );
  chats.push(script);
  await render(
    <div className="h-screen">
      <ChatView
        store={script.store}
        agent="pi"
        followUp
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
        files={NO_FILES}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onRewindMessage={() => {}}
      />
    </div>,
  );
  const edit = page.getByRole("button", { name: "Edit from here" });
  await expect.element(edit).toHaveAttribute("aria-disabled", "true");
  await expect.element(edit).toHaveAttribute("aria-description", "A turn or delegate is working.");
  script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: {
        ...IDLE_CHAT,
        queue: [{ id: "q", text: "pending", status: "queued", selection: null }],
      },
    },
  });
  await expect.element(edit).toHaveAttribute("aria-description", "Pending messages in the queue.");
  expect(page.getByRole("button", { name: "Go to queue" }).elements()).toHaveLength(0);
  // A send in flight is not a block: it adds no marker and no jump that would flash on every send.
  script.push({
    type: "event",
    sequence: 2,
    event: {
      type: "state",
      state: {
        ...workingChat(),
        sendBlocked: {
          reason: "dispatching",
          message: "A message is currently being delivered.",
          queueId: "q",
          itemId: "chat:queue:q",
        },
      },
    },
  });
  await expect.element(edit).toHaveAttribute("aria-description", "A turn or delegate is working.");
  expect(page.getByRole("button", { name: "Go to message" }).elements()).toHaveLength(0);
  expect(
    page.getByRole("button", { name: "A message is currently being delivered." }).elements(),
  ).toHaveLength(0);
  script.push({
    type: "event",
    sequence: 3,
    event: {
      type: "state",
      state: {
        ...IDLE_CHAT,
        sendBlocked: { reason: "boundary-unknown", message: "Not delivered", itemId: "blocked" },
      },
    },
  });
  await expect.element(edit).toHaveAttribute("aria-description", "Not delivered");
  expect(page.getByRole("button", { name: "Go to message" }).elements()).toHaveLength(0);
});

test("startupPhase renders provider starting copy until the driver settles or starts working", async () => {
  const script = scriptedChat(
    recorded([], {
      state: { ...IDLE_CHAT, startupPhase: "starting" },
      items: [],
    }),
  );
  chats.push(script);
  await render(
    <div className="h-screen">
      <ChatView
        store={script.store}
        agent="opencode"
        followUp
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
        files={NO_FILES}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
      />
    </div>,
  );
  await expect.element(page.getByText("Starting OpenCode").first()).toBeVisible();

  script.push({
    type: "event",
    sequence: 1,
    event: { type: "state", state: { ...IDLE_CHAT, startupPhase: "connecting" } },
  });
  await expect.element(page.getByText("Connecting to OpenCode").first()).toBeVisible();

  script.push({
    type: "event",
    sequence: 2,
    event: { type: "state", state: { ...IDLE_CHAT, startupPhase: "resuming" } },
  });
  await expect.element(page.getByText("Resuming OpenCode session").first()).toBeVisible();

  script.push({
    type: "event",
    sequence: 3,
    event: { type: "state", state: { ...IDLE_CHAT, startupPhase: null } },
  });
  await expect.element(page.getByText("Resuming OpenCode session").first()).not.toBeInTheDocument();
});

test("long agent errors wrap inside the lane and compaction notices show active shimmer then completed divider", async () => {
  const longToken = "E".repeat(220);
  const chat = await renderChat(
    recorded([], {
      items: [
        { kind: "notice", id: "compaction:live", text: "Compacting the conversation…" },
        { kind: "error", id: "err-long", text: `Failure:\n${longToken}` },
      ],
    }),
  );

  await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-compaction="active"]');
    expect(el).not.toBeNull();
    expect(el?.querySelector('[data-component="text-shimmer"]')).not.toBeNull();
  });

  const errorGroup = page.getByRole("group", { name: "Agent error" });
  await expect.element(errorGroup).toBeVisible();
  const errorBox = errorGroup.element();
  const lane = page.getByTestId("chat-timeline").element();
  expect(errorBox.scrollWidth).toBeLessThanOrEqual(lane.clientWidth);

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: { kind: "notice", id: "compaction:live", text: "Compacted the conversation." },
    },
  });
  await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-compaction="completed"]');
    expect(el).not.toBeNull();
    expect(el?.textContent).toContain("Compacted the conversation.");
    expect(el?.querySelector('[data-component="text-shimmer"]')).toBeNull();
  });
});

test("top-of-timeline older history divider supports click load, loading state, and inline retry on failure", async () => {
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 1,
    state: IDLE_CHAT,
    items: [{ kind: "user-message", id: "u-top", text: "Recent prompt" }],
    hasOlder: true,
    oldestSeq: 5,
    loadingOlder: false,
    olderFailure: null,
    failure: null,
    subagents: [],
  });
  const loadOlder = vi.fn<() => Promise<void>>(async () => {
    state.set({ ...state.getSnapshot(), loadingOlder: true, olderFailure: null });
  });
  const store = {
    subscribe: state.subscribe,
    getSnapshot: state.getSnapshot,
    setWatching: () => {},
    loadOlder,
    loadWindow: async () => {},
    reloadHistory: async () => {},
    close: () => {},
  };
  await render(
    <ToastProvider>
      <div className="h-screen w-full">
        <ChatView
          store={store}
          agent="pi"
          followUp
          onChangeModel={() => {}}
          onChangeReasoning={() => {}}
          files={NO_FILES}
          onSend={async () => {}}
          onAbort={async () => {}}
          onRespond={async () => ({ status: "answered" })}
        />
      </div>
    </ToastProvider>,
  );

  const loadButton = page.getByRole("button", { name: "Load earlier turns" });
  await expect.element(loadButton).toBeVisible();
  await expect.element(loadButton).toHaveTextContent("Load earlier turns");
  await userEvent.click(loadButton);
  expect(loadOlder).toHaveBeenCalledTimes(1);
  await expect.element(loadButton).toHaveTextContent("Loading earlier turns…");
  await expect.element(loadButton).toBeDisabled();

  state.set({
    ...state.getSnapshot(),
    loadingOlder: false,
    olderFailure: { code: "ERROR", message: "Earlier page timed out" },
  });
  await expect.element(page.getByText("Earlier page timed out")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Retry" }));
  expect(loadOlder).toHaveBeenCalledTimes(2);
});

test("expanded streaming reasoning renders markdown in a bounded scroller that follows live output until scrolled up", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `- Reasoning step **${i + 1}**`).join("\n");
  const chat = await renderChat(
    recorded([], {
      items: [
        { kind: "user-message", id: "u1", text: "Think deeply" },
        { kind: "reasoning", id: "r-live", text: lines, streaming: true },
      ],
      state: workingChat(),
    }),
  );

  await userEvent.click(page.getByRole("button", { name: /^Thinking/ }));
  const row = page.getByRole("button", { name: /Reasoning step \*\*1\*\*/ });
  await userEvent.click(row);

  const body = await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-reasoning-body]");
    if (el === null) throw new Error("reasoning body not mounted");
    return el;
  });
  await vi.waitFor(() => {
    expect(body.querySelectorAll("li").length).toBe(30);
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    expect(body.scrollTop + body.clientHeight).toBeGreaterThanOrEqual(body.scrollHeight - 6);
  });

  // Appending more reasoning while at the bottom keeps following the live edge.
  const moreLines = `${lines}\n${Array.from({ length: 15 }, (_, i) => `- Reasoning step **${i + 31}**`).join("\n")}`;
  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "item",
      item: { kind: "reasoning", id: "r-live", text: moreLines, streaming: true },
    },
  });
  await vi.waitFor(() => {
    expect(body.textContent).toContain("Reasoning step 45");
    expect(body.scrollTop + body.clientHeight).toBeGreaterThanOrEqual(body.scrollHeight - 6);
  });

  // Scrolling up manually stops auto-following subsequent deltas.
  body.scrollTop = 0;
  body.dispatchEvent(new Event("scroll"));
  const evenMore = `${moreLines}\n- Reasoning step **46**\n- Reasoning step **47**`;
  chat.script.push({
    type: "event",
    sequence: 2,
    event: {
      type: "item",
      item: { kind: "reasoning", id: "r-live", text: evenMore, streaming: true },
    },
  });
  await vi.waitFor(() => expect(body.textContent).toContain("Reasoning step 47"));
  expect(body.scrollTop).toBe(0);
});

test("closing the tab and coming back preserves offsetWithinRow inside a tall row", async () => {
  const memory = chatTranscriptStore();
  const tallAnswer = Array.from(
    { length: 80 },
    (_, i) => `Paragraph ${i + 1}: detailed explanation line for scroll offset preservation.`,
  ).join("\n\n");
  const items: ChatItem[] = [
    { kind: "user-message", id: "u-tall", text: "Explain everything" },
    { kind: "assistant-message", id: "a-tall", text: tallAnswer, streaming: false },
    { kind: "user-message", id: "u-after", text: "Thanks" },
    { kind: "assistant-message", id: "a-after", text: "Done.", streaming: false },
  ];

  const first = await renderChat(recorded([], { items }), {}, { memory });
  await vi.waitFor(() => expect(first.script.store.getSnapshot().loaded).toBe(true));
  await vi.waitFor(() => expect(atEnd(scrollNode())).toBe(true));

  // Scroll partway into the tall assistant row.
  const scroller = scrollNode();
  const tallRow = scroller.querySelector<HTMLElement>('[data-row-key="a-tall"]');
  if (tallRow === null) throw new Error("tall row not mounted");
  const targetOffset = 320;
  const rowOffsetTop =
    tallRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTop = rowOffsetTop + targetOffset;
  scroller.dispatchEvent(new Event("scroll"));

  await vi.waitFor(() => {
    const anchor = memory.read().anchor;
    expect(anchor?.key).toBe("a-tall");
    expect(anchor?.offsetWithinRow ?? 0).toBeGreaterThan(200);
  });
  const savedOffset = memory.read().anchor?.offsetWithinRow ?? 0;
  await first.unmount();

  const second = await renderChat(recorded([], { items }), {}, { memory });
  await vi.waitFor(() => expect(topRowKey()).toBe("a-tall"));
  await vi.waitFor(() => {
    const nextScroller = scrollNode();
    const nextRow = nextScroller.querySelector<HTMLElement>('[data-row-key="a-tall"]');
    if (nextRow === null) throw new Error("restored tall row missing");
    const restoredWithin =
      nextScroller.getBoundingClientRect().top - nextRow.getBoundingClientRect().top;
    expect(Math.abs(restoredWithin - savedOffset)).toBeLessThan(24);
  });
  await second.unmount();
});

test("re-arms follow and clears scroll-to-end when collapsing content brings the end back into view", async () => {
  const longWork: ChatItem[] = [
    { kind: "user-message", id: "u-1", text: "12312" },
    ...Array.from({ length: 40 }, (_, i): ChatItem => ({
      kind: "tool-call",
      id: `tc-${i}`,
      name: "bash",
      arguments: `{"command":"echo step ${i}"}`,
      status: "done",
      output: `step ${i}`,
      diff: null,
    })),
    { kind: "assistant-message", id: "a-1", text: "Done.", streaming: false },
  ];
  const chat = await renderChat(
    recorded([], {
      items: longWork,
      state: { ...IDLE_CHAT, turn: "settled", turnStartedAt: 1_000, turnEndedAt: 4_000 },
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // Expand the turn fold so the transcript overflows the viewport, then scroll up.
  const fold = page.getByRole("button", { name: /^Worked for 3s/ });
  await fold.click();
  const scroller = await vi.waitFor(() => scrollNode());
  await userEvent.wheel(page.getByTestId("chat-timeline"), { delta: { y: -800 } });
  await vi.waitFor(() => expect(atEnd(scroller)).toBe(false));
  await expect.element(page.getByRole("button", { name: "Scroll to end" })).toBeVisible();

  // Collapsing the fold shrinks the transcript so the entire conversation fits in view.
  await fold.click();
  await vi.waitFor(() => expect(atEnd(scroller)).toBe(true));
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0),
  );

  // Subsequent messages arrive with follow re-armed, so no stale `N new` pill appears.
  chat.script.push({
    type: "event",
    sequence: 1,
    event: { type: "item", item: { kind: "user-message", id: "u-2", text: "321" } },
  });
  chat.script.push({
    type: "event",
    sequence: 2,
    event: {
      type: "item",
      item: { kind: "assistant-message", id: "a-2", text: "Still works.", streaming: false },
    },
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(2));
  expect(page.getByRole("button", { name: /^Scroll to end/ }).elements()).toHaveLength(0);
});

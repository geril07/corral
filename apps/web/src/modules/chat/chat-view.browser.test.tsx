import type { ChatAnswer, ChatItem, ChatStreamMessage, ChatToolCall } from "@corral/protocol/chat";
import { resolveKeymap } from "@corral/client/resolve-keymap";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { createConfigKeymap } from "@corral/client/prefix-keymap";
import { useCallback, useMemo, useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { measureTranscriptPerf } from "../../../test/chat-transcript-perf.tsx";
import { stubClipboard } from "../../../test/clipboard.ts";
import type { ChatFiles } from "./local-links.tsx";
import { chatTranscriptStore, type ChatTranscriptStore } from "./chat-transcript.ts";
import { chatRows, type ChatRow } from "./chat-rows.ts";
import { TranscriptRow } from "./chat-items.tsx";
import { usePrefixMode } from "../keymap/index.ts";
import { prefixThen } from "../../../test/real-client.ts";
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
  onSend?: (text: string, mode: ChatSendMode) => Promise<void>;
  onAbort?: () => Promise<void>;
  onCancelQueued?: (id: string) => Promise<string | null>;
}

async function renderChat(
  messages: readonly ChatStreamMessage[] = RECORDED_CHAT,
  hooks: ChatActionHooks = {},
  options: { followUp?: boolean | undefined; memory?: ChatTranscriptStore } = { followUp: true },
) {
  const script = scriptedChat(messages);
  chats.push(script);
  const sent: Sent[] = [];
  const responded: Array<{ requestId: string; value: ChatAnswer }> = [];
  const aborts: number[] = [];
  const openModel = vi.fn<() => void>();
  const openReasoning = vi.fn<() => void>();
  const screen = await render(
    <div className="h-screen w-full">
      <ChatView
        store={script.store}
        agent="pi"
        followUp={options.followUp}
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
        onRespond={async (requestId, value) => {
          responded.push({ requestId, value });
        }}
        onChangeModel={openModel}
        onChangeReasoning={openReasoning}
        {...(hooks.onCancelQueued === undefined ? {} : { onCancelQueued: hooks.onCancelQueued })}
      />
    </div>,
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

  // User text is verbatim; the agent answer is Markdown with a highlighted code block and a list.
  await expect.element(page.getByText("The auth test is flaky on CI. Fix it.")).toBeVisible();
  await expect
    .element(page.getByRole("article", { name: "Agent message" }))
    .toMatchTextContent(/Waits on the condition instead of a fixed delay/);
  await expect.element(page.getByRole("listitem").first()).toMatchTextContent(/cookie write/);
  await vi.waitFor(() => {
    const token = document.querySelector("pre code span[style]");
    expect(token).not.toBeNull();
  });

  // The reasoning and the tool group live inside the live turn's fold; open it.
  await userEvent.click(page.getByRole("button", { name: /^Working/ }));

  // Reasoning is one collapsed row, `Thought` once it is no longer streaming.
  await expect.element(page.getByRole("button", { name: /Thought/ })).toBeVisible();
  await expect
    .element(
      page.getByText("The test waits a fixed 50 ms for the cookie, then races the assertion."),
    )
    .not.toBeInTheDocument();

  // Three consecutive finished calls fold into one verb summary; expanding shows each call.
  const group = page.getByRole("button", { name: /^Ran 1 command, changed 1 file/ });
  await expect.element(group).toBeVisible();
  await userEvent.click(group);
  await expect.element(page.getByRole("button", { name: /^Changed 1 file$/ })).toBeVisible();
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

  // A notice is a quiet line; an error is an alert.
  await expect.element(page.getByRole("note")).toMatchTextContent(/Compacted 12 earlier messages/);
  await expect
    .element(page.getByRole("alert").filter({ hasText: "The retry was refused once." }))
    .toBeVisible();
});

test("an answer shows its own model, while a selection change and a missing one do not", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "First." },
    {
      kind: "assistant-message",
      id: "a1",
      text: "From alpha.",
      streaming: false,
      model: { provider: "alpha", id: "a-1" },
    },
    { kind: "user-message", id: "u2", text: "Second." },
    { kind: "assistant-message", id: "a2", text: "No native model.", streaming: false },
  ];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({ model: { provider: "beta", id: "b-2", name: "Beta" } }),
      items,
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  await expect.element(page.getByText("alpha/a-1")).toBeVisible();
  // The second answer has no per-answer model, so the current selection is not shown for it.
  expect(page.getByText("beta/b-2").elements()).toHaveLength(0);

  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: workingChat({ model: { provider: "gamma", id: "c-3", name: "Gamma" } }),
    },
  });
  await vi.waitFor(() =>
    expect(page.getByRole("button", { name: "Model Gamma" }).elements()).toHaveLength(1),
  );
  await expect.element(page.getByText("alpha/a-1")).toBeVisible();
});

test("an unconfirmed turn is visible before a delayed working event", async () => {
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
  await expect
    .element(page.getByRole("status"))
    .toMatchTextContent(
      "Waiting for the previous message and turn to be confirmed. Later turns are paused.",
    );
  await expect.element(page.getByText("my message")).toBeVisible();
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
  await expect.element(page.getByRole("alert")).toHaveTextContent(warning);
  await userEvent.fill(page.getByRole("textbox"), "new words");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "new words", mode: "prompt" }]));
  await expect.element(page.getByRole("alert")).toHaveTextContent(warning);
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
        },
      ],
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The two facts are separate: the composer is on the next turn's choice, the answer on its own.
  await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reasoning high" })).toBeVisible();
  await expect.element(page.getByText("stub/stub-1")).toBeVisible();
});

test.each(["unavailable", "unconfirmed"] as const)(
  "a %s level on the current model shows its confirmed level",
  async (reason) => {
    const chat = await renderChat(
      recorded([], {
        state: workingChat({
          model: { provider: "stub", id: "stub-2", name: "Stub Two" },
          models: [
            {
              provider: "stub",
              id: "stub-2",
              name: "Stub Two",
              reasoningLevels: ["off", "medium", "high"],
            },
          ],
          reasoning: "medium",
          reasoningLevels: ["off", "medium", "high"],
          selection: { model: { provider: "stub", id: "stub-2" }, level: "max" },
          selectionIssue: { level: "max", reason },
        }),
      }),
    );
    await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

    // The stored request is not the level a turn would run on; the composer says what the agent
    // actually reports instead of offering the refused one as its choice.
    await expect.element(page.getByRole("button", { name: "Reasoning medium" })).toBeVisible();
    expect(page.getByRole("button", { name: "Reasoning max" }).elements()).toHaveLength(0);
  },
);

test.each([
  { reason: "unavailable", model: { provider: "stub", id: "stub-1", name: "Stub One" } },
  { reason: "unconfirmed", model: { provider: "stub", id: "stub-1", name: "Stub One" } },
  { reason: "unavailable", model: { provider: "other", id: "stub-2", name: "Other Two" } },
  { reason: "unconfirmed", model: null },
] as const)(
  "a $reason next-model level does not borrow the current model's report ($model)",
  async ({ reason, model }) => {
    const chat = await renderChat(
      recorded([], {
        state: workingChat({
          model,
          models: [{ provider: "stub", id: "stub-2", name: "Stub Two" }],
          reasoning: "high",
          reasoningLevels: ["off", "medium", "high"],
          selection: { model: { provider: "stub", id: "stub-2" }, level: "max" },
          selectionIssue: { level: "max", reason },
        }),
      }),
    );
    await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
    await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Thinking", exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Reasoning high" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Reasoning max" }).elements()).toHaveLength(0);
  },
);

test("a selection issue with no known model does not show a reasoning report", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: null,
        reasoning: "high",
        selection: null,
        selectionIssue: { level: "max", reason: "unconfirmed" },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect.element(page.getByRole("button", { name: "Model none" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Thinking", exact: true })).toBeVisible();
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
  await expect.element(page.getByRole("button", { name: "Reasoning medium" })).toBeVisible();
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
  await expect.element(page.getByRole("button", { name: "Thinking", exact: true })).toBeVisible();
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
  await userEvent.keyboard("fix: wait for the cookie{Enter}");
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
  await expect.element(composer).toHaveValue("Fix the test now");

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
  await expect.element(composer).toHaveValue("");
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

  // The disabled model row is skipped; Thinking is enabled and comes before Send.
  await userEvent.keyboard("{Tab}{Tab}");
  await expect.element(send).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  // The focused button hands the keyboard back before the action disables it.
  await expect.element(send).toBeDisabled();
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard(" now");
  await expect.element(composer).toHaveValue("Fix the test now");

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

  // The disabled model row is skipped; Thinking is enabled and comes before Send.
  await userEvent.keyboard("{Tab}{Tab}");
  await expect.element(send).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(composer).toHaveFocus();

  // The send is still pending; a deliberate move must survive it settling.
  log.element().focus();
  await expect.element(log).toHaveFocus();
  pending.resolve();
  await expect.element(composer).toHaveValue("");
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
  await expect.element(composer).toHaveValue("Fix the test");

  await userEvent.keyboard(" and run lint");
  await expect.element(composer).toHaveValue("Fix the test and run lint");

  pending.resolve();
  // Acceptance removes only the submitted snapshot; the text typed since stays.
  await expect.element(composer).toHaveValue(" and run lint");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "and run lint", mode: "prompt" }));
  await expect.element(composer).toHaveValue("");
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
  await expect.element(composer).toHaveValue("  Fix the test   and run lint");
  pending.resolve();
  // The raw snapshot is what acceptance removes; trimming it would keep the whole draft here.
  await expect.element(composer).toHaveValue(" and run lint");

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
  await expect.element(composer).toHaveValue("Fix the test ");
  pending.resolve();
  await expect.element(composer).toHaveValue(" ");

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
  await expect.element(composer).toHaveValue("Fix this test");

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
  await expect.element(page.getByRole("alert")).toHaveTextContent("The agent refused the send.");
  await expect.element(composer).toHaveValue("Fix the test and run lint");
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
          text: "Variant high unconfirmed. Message not sent.",
        },
      },
    },
  );
  pending.resolve();
  await expect.element(page.getByText("Not sent: Keep these words")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Not sent" }).getByRole("status"))
    .toHaveTextContent("Variant high unconfirmed. Message not sent.");
  await expect
    .element(page.getByRole("button", { name: "Cancel this queued message" }))
    .toBeDisabled();
  await expect.element(composer).toHaveValue("Keep these words and this edit");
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
  await expect.element(composer).toHaveValue("still typing");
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

  // Nothing is typed, so the toolbar's last control is Stop.
  await userEvent.keyboard("{Tab}{Tab}");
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
  await expect.element(page.getByRole("alert")).toHaveTextContent("The agent refused the abort.");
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
  await expect.element(composer).toHaveValue("Keep this text");
  expect(chat.sent).toEqual([]);
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice.getByRole("button", { name: "Steer on A · high" })).toBeVisible();
  await expect.element(choice.getByRole("button", { name: "Queue on B" })).toBeVisible();

  await choice.getByRole("button", { name: "Queue on B" }).click();
  await vi.waitFor(() =>
    expect(chat.sent).toEqual([{ text: "Keep this text", mode: "follow-up" }]),
  );

  await userEvent.click(composer);
  await userEvent.keyboard("Steer instead{Enter}");
  await page.getByRole("button", { name: "Steer on A · high" }).click();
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
  await expect.element(composer).toHaveValue("Keep this text");
  expect(chat.sent).toEqual([]);
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice).toBeVisible();
  expect(choice.element().textContent).toContain(
    "The next turn is set to A · low; the running turn is on A · high.",
  );
  await expect.element(choice.getByRole("button", { name: "Steer on A · high" })).toBeVisible();
  await expect.element(choice.getByRole("button", { name: "Queue on A · low" })).toBeVisible();

  // The dismiss control leaves the words where the user wrote them.
  await choice.getByRole("button", { name: "Dismiss; keep the text" }).click();
  await expect.element(page.getByRole("group", { name: "Steer choice" })).not.toBeInTheDocument();
  await expect.element(composer).toHaveValue("Keep this text");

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
    .element(choice.getByRole("button", { name: "Queue on Sonnet · high" }))
    .toBeVisible();
  await expect.element(choice.getByRole("button", { name: /Steer on/ })).not.toBeInTheDocument();
  await choice.getByRole("button", { name: "Dismiss; keep the text" }).click();
  await expect.element(composer).toHaveValue("Add a test");
  await userEvent.keyboard("{Enter}");
  await choice.getByRole("button", { name: "Queue on Sonnet · high" }).click();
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

test("an unknown running model does not offer queue while the chosen level is unconfirmed", async () => {
  const model = { provider: "stub", id: "sonnet", name: "Sonnet" };
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        model: null,
        models: [model],
        selection: { model, level: "high" },
        selectionIssue: { level: "high", reason: "unconfirmed" },
      }),
    }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await userEvent.keyboard("Add a test{Enter}");
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice.getByText("Running model unknown.")).toBeVisible();
  await expect.element(choice.getByRole("button", { name: /Queue on/ })).not.toBeInTheDocument();
  expect(chat.sent).toEqual([]);
});

test("queue rows name their delivery state and only an addressable queued row can be cancelled", async () => {
  const statuses = [
    ["queued", "Queued"],
    ["sending", "Sending"],
    ["accepted", "Accepted"],
    ["undelivered", "Not sent"],
    ["uncertain", "Delivery unknown"],
    ["uncertain-idle", "Delivery unknown"],
    ["boundary-unknown", "Turn outcome unknown"],
    ["boundary-unverified", "Turn outcome unknown"],
    ["accepted-idle", "Turn outcome unknown"],
  ] as const;
  const cancelled: string[] = [];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: statuses.map(([status]) => ({
          id: status,
          text: `message ${status}`,
          selection: null,
          status,
        })),
      }),
    }),
    {
      onCancelQueued: async (id) => {
        cancelled.push(id);
        return "message queued";
      },
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  for (const [status, label] of statuses) {
    // oxlint-disable-next-line no-await-in-loop -- each row is checked in display order
    await expect.element(page.getByText(`${label}: message ${status}`)).toBeVisible();
  }
  const buttons = page.getByRole("button", { name: "Cancel this queued message" });
  await expect.element(buttons.first()).toBeEnabled();
  // A definitely unsent ordinary row is recoverable: cancel returns its text instead of stranding it.
  await expect.element(buttons.nth(3)).toBeEnabled();
  for (let index = 1; index < statuses.length; index++) {
    if (index === 3) continue;
    // oxlint-disable-next-line no-await-in-loop -- check every non-cancellable status
    await expect.element(buttons.nth(index)).toHaveAttribute("aria-disabled", "true");
  }
  buttons.first().element().focus();
  await expect.element(buttons.first()).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(buttons.nth(1)).toHaveFocus();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("Sending");
  await userEvent.keyboard("{Enter} ");
  page.getByRole("textbox", { name: "Message" }).element().focus();
  await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  await userEvent.hover(buttons.nth(1));
  await expect.element(page.getByRole("tooltip", { name: "Sending" })).toBeVisible();
  buttons
    .nth(1)
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(getComputedStyle(buttons.nth(1).element()).opacity).toBe("0.5");
  expect(cancelled).toEqual([]);
  buttons.first().element().focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(cancelled).toEqual(["queued"]));
  await expect
    .element(page.getByRole("textbox", { name: "Message" }))
    .toHaveValue("message queued");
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
            text: `Variant high ${reason}. Message not sent.`,
          },
          {
            kind: "error",
            id: "chat:queue:uncertain",
            text: `Variant high ${reason}. Message not sent.`,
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
    await expect.element(page.getByText("Delivery unknown: other message")).toBeVisible();
    expect(
      [...document.querySelectorAll('[role="status"]')].filter(
        (node) => node.textContent === `Variant high ${reason}. Message not sent.`,
      ),
    ).toHaveLength(1);
  },
);

test("a queued row cancels only before delivery and returns its text to an empty composer", async () => {
  const cancelled: string[] = [];
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [
          { id: "q-queued", text: "fix the test", selection: null, status: "queued" },
          { id: "q-sending", text: "already leaving", selection: null, status: "sending" },
        ],
        followUp: ["fix the test"],
      }),
    }),
    {
      onCancelQueued: async (id) => {
        cancelled.push(id);
        return id === "q-queued" ? "fix the test" : null;
      },
    },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  const controls = page.getByRole("button", { name: "Cancel this queued message" });
  await expect.element(controls.first()).toBeEnabled();
  await expect.element(controls.nth(1)).toHaveAttribute("aria-disabled", "true");

  await controls.first().click();
  await vi.waitFor(() => expect(cancelled).toEqual(["q-queued"]));
  await expect.element(composer).toHaveValue("fix the test");
  await expect.element(composer).toHaveFocus();
});

test("a cancelled row does not overwrite text already in the composer", async () => {
  const chat = await renderChat(
    recorded([], {
      state: workingChat({
        queue: [{ id: "q-queued", text: "cancelled words", selection: null, status: "queued" }],
        followUp: ["cancelled words"],
      }),
    }),
    { onCancelQueued: async () => "cancelled words" },
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await userEvent.keyboard("newer words");

  await page.getByRole("button", { name: "Cancel this queued message" }).click();
  await expect.element(composer).toHaveValue("newer words");
});

test("a legacy follow-up without an id is visible but cannot be cancelled", async () => {
  const cancelled = vi.fn<() => Promise<string>>(async () => "legacy");
  const chat = await renderChat(recorded([], { state: workingChat({ followUp: ["legacy"] }) }), {
    onCancelQueued: cancelled,
  });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  await expect.element(page.getByText("Queued: legacy")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Cancel this queued message" }))
    .toHaveAttribute("aria-disabled", "true");
  expect(cancelled).not.toHaveBeenCalled();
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
              { id: "three", text: longText, selection: null, status: "queued" as const },
            ];
      const chat = await renderChat(
        recorded([], {
          state: { ...IDLE_CHAT, queue },
          items: [{ kind: "user-message", id: "history", text: "Earlier message" }],
        }),
        { onCancelQueued: async () => null },
      );
      await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
      const region = page.getByRole("region", {
        name: shape === "single" ? "Not sent" : "Not sent, Delivery unknown, Queued",
      });
      const scroller = region.element();
      const composer = page.getByRole("textbox", { name: "Message" }).element();
      const bounds = composer.getBoundingClientRect();
      expect(bounds.top).toBeGreaterThanOrEqual(0);
      expect(bounds.bottom).toBeLessThanOrEqual(640);
      expect(scroller.clientHeight).toBeLessThanOrEqual(160);
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      expect(scroller.textContent).toContain(longText);
      composer.focus();
      await userEvent.keyboard(
        shape === "single" ? "{Shift>}{Tab}{Tab}{/Shift}" : "{Shift>}{Tab}{Tab}{Tab}{Tab}{/Shift}",
      );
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

test("an unanswered driver capability still queues a follow-up", async () => {
  // `undefined` is the store before its answer, or an agent without a record: not a refusal.
  const chat = await renderChat(recorded([], { state: workingChat() }), {}, {});
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();

  await userEvent.keyboard("Queue this{Control>}{Enter}{/Control}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Queue this", mode: "follow-up" }]));
});

test("an empty transcript centres the composer and asks anything", async () => {
  const chat = await renderChat(recorded([]));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveAttribute("placeholder", "Ask anything…");

  const surface = document.querySelector<HTMLElement>('[data-slot="composer-surface"]')!;
  const box = surface.getBoundingClientRect();
  // A docked composer sits at the lane's end; this one is the empty transcript's hero.
  expect(box.top).toBeLessThan(window.innerHeight / 2);
  expect(window.innerHeight - box.bottom).toBeGreaterThan(100);
});

test("send, steer and queue a follow-up from the keyboard; Shift+Enter is a newline", async () => {
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }));
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();
  await expect.element(composer).toHaveAttribute("placeholder", "Ask anything…");
  await expect.element(page.getByText("Enter send · Shift+Enter newline")).not.toBeInTheDocument();
  const send = page.getByRole("button", { name: "Send" });
  expect(send.element().textContent).toBe("");
  expect(send.element().querySelector("svg")).not.toBeNull();

  await userEvent.keyboard("Fix the test{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "Fix the test", mode: "prompt" }]));
  await expect.element(composer).toHaveValue("");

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

  // Steering and queued messages are the session's state, so the composer shows them.
  chat.script.push({
    type: "event",
    sequence: 3,
    event: {
      type: "state",
      state: workingChat({ steering: ["Tighten the assertion"], followUp: ["Then run lint"] }),
    },
  });
  await expect.element(page.getByText("Steering: Tighten the assertion")).toBeVisible();
  await expect.element(page.getByText("Queued: Then run lint")).toBeVisible();

  await userEvent.keyboard("line one{Shift>}{Enter}{/Shift}line two");
  await expect.element(composer).toHaveValue("line one\nline two");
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
        onRespond={async () => {}}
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
  await expect.element(composer).toHaveValue("keep this");

  // The window capture-phase handler sees the chord before the textarea and takes the dot.
  await prefixThen(".");
  await vi.waitFor(() => expect(aborts).toHaveLength(1));
  expect(actions).toContain("abort-turn");
  await expect.element(composer).toHaveValue("keep this");

  // The composer still owns plain keys after the chord.
  await userEvent.keyboard("!");
  await expect.element(composer).toHaveValue("keep this!");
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
      expect(control.bottom).toBeLessThanOrEqual(viewport.bottom);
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
    await expect.element(page.getByText("Answered: Yes")).toBeVisible();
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
  const group = page.getByRole("button", { name: "Read 2 files" });
  await expect.element(group).toBeVisible();
  // A native click: `userEvent.click` scrolls the row into view first, which would move the list.
  const groupElement = group.element();
  if (!(groupElement instanceof HTMLElement)) throw new Error("the tool group is not a button");
  groupElement.click();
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
  { kind: "user-message", id: "u1", text: "Fix the auth test." },
  { kind: "assistant-message", id: "a1", streaming: false, text: "Done." },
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
  expect(page.getByRole("button", { name: "Read 2 files" }).elements()).toHaveLength(0);

  await userEvent.click(fold);
  await expect.element(fold).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("Let me read the test first.")).toBeVisible();
  await expect.element(page.getByText("Now the module.")).toBeVisible();
  const group = page.getByRole("button", { name: "Read 2 files" });
  await expect.element(group).toBeVisible();
  await userEvent.click(group);
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Read src/b.ts" })).toBeVisible();

  // Closing the fold hides the work again without losing the group's own disclosure.
  await userEvent.click(fold);
  expect(page.getByRole("button", { name: "Read 2 files" }).elements()).toHaveLength(0);
  await userEvent.click(fold);
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();
});

test("the live turn is one Working row that opens to its work and becomes Worked", async () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "u1", text: "Fix the auth test." },
    READ("t1", "src/a.ts"),
  ];
  const startedAt = Date.now() - 12_000;
  const chat = await renderChat(
    recorded([], { state: workingChat({ turnStartedAt: startedAt }), items }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The live turn is one row with the turn's time; its work is behind the disclosure.
  const live = page.getByRole("button", { name: /^Working for 1[2-4]s$/ });
  await expect.element(live).toBeVisible();
  await expect.element(live).toHaveAttribute("aria-expanded", "false");
  expect(page.getByRole("button", { name: "Read src/a.ts" }).elements()).toHaveLength(0);

  await userEvent.click(live);
  await expect.element(live).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByRole("button", { name: "Read src/a.ts" })).toBeVisible();

  // The same fold settles: the row says Worked for the turn and the work stays open.
  chat.script.push({
    type: "event",
    sequence: 1,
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

test("a message's copy action is mounted, tabbable and revealed by hover or focus", async () => {
  const chat = await renderChat(
    recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items: userAndAnswer() }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  const copies = page.getByRole("button", { name: "Copy message" });
  await vi.waitFor(() => expect(copies.elements()).toHaveLength(2));
  const userRow = copies.first().element().parentElement;
  if (userRow === null) throw new Error("the copy action has no row");
  // Mounted but quiet until the message is hovered or the keyboard reaches the action.
  expect(getComputedStyle(userRow).opacity).toBe("0");
  await expect.element(copies.first()).toHaveAttribute("tabindex", "0");

  await userEvent.hover(page.getByRole("article", { name: "Your message" }));
  await vi.waitFor(() => expect(getComputedStyle(userRow).opacity).toBe("1"));

  // Keyboard focus reveals the same row, so a hover-only action is never the only way in.
  page.getByRole("article", { name: "Agent message" }).element().focus();
  copies.last().element().focus();
  const answerRow = copies.last().element().parentElement;
  if (answerRow === null) throw new Error("the answer's copy action has no row");
  await vi.waitFor(() => expect(getComputedStyle(answerRow).opacity).toBe("1"));
  await expect.element(copies.last()).toHaveFocus();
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
  expect(answerCopy.element().querySelector("svg")?.getAttribute("class") ?? "").toContain(
    "lucide-copy",
  );
  await userEvent.click(answerCopy);
  await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("Done."));
  await expect
    .poll(() => answerCopy.element().querySelector("svg")?.getAttribute("class") ?? "")
    .toContain("lucide-check");
  clipboard.restore();
});

test("a refused copy says why above the composer", async () => {
  const clipboard = stubClipboard(() =>
    Promise.reject(new Error("The system denied clipboard access.")),
  );
  const chat = await renderChat(
    recorded([], { state: { ...IDLE_CHAT, turn: "settled" }, items: userAndAnswer() }),
  );
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  await userEvent.click(page.getByRole("button", { name: "Copy message" }).last());
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The system denied clipboard access.");
  clipboard.restore();
});

test("quoting a selection puts a blockquote at the composer's caret", async () => {
  const chat = await renderChat();
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(RECORDED_SEQUENCE));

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
  await expect
    .element(composer)
    .toHaveValue("> Waits on the condition instead of a fixed delay.\n\n");
  await expect.element(composer).toHaveFocus();
  // The caret is on the line below the quote, where the comment goes.
  await vi.waitFor(() => {
    const field = composer.element();
    if (!(field instanceof HTMLTextAreaElement)) throw new Error("the composer is not a textarea");
    expect(field.selectionStart).toBe(field.value.length);
  });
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
  memory.toggle("group:t1");
  const chat = await renderChat(RECORDED_CHAT, {}, { memory });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  await expect.element(page.getByRole("button", { name: "Changed 1 file" })).toBeVisible();
});

test("another session's memory leaves the same transcript closed", async () => {
  const chat = await renderChat(RECORDED_CHAT, {}, { memory: chatTranscriptStore() });
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // No memory means the live turn is one closed row: its group is not rendered at all.
  await expect.element(page.getByRole("button", { name: /^Working/ })).toBeVisible();
  expect(page.getByRole("button", { name: /^Ran 1 command/ }).elements()).toHaveLength(0);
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
  await userEvent.click(page.getByRole("button", { name: /^Working/ }));

  // The stream is open, but nothing is being thought: the row is `Thought`, and quiet.
  const log = page.getByRole("log", { name: "Chat transcript" });
  const row = log.getByRole("button", { name: "Thought" });
  await expect.element(row).toBeVisible();
  expect(log.getByRole("button", { name: "Thinking" }).elements()).toHaveLength(0);
  const label = row.element().querySelector("span:last-of-type");
  expect(label === null ? "" : getComputedStyle(label).animationName).toBe("none");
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
        onRespond={async () => {}}
        onAnswered={() => {}}
        onFailure={() => {}}
        waiting={false}
      />
      <TranscriptRow
        row={{
          kind: "item",
          key: "r-shimmer",
          item: { kind: "reasoning", id: "r-shimmer", text: "The race.", streaming: true },
        }}
        expanded={new Set()}
        onToggleFold={() => {}}
        onRespond={async () => {}}
        onAnswered={() => {}}
        onFailure={() => {}}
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

test("a live turn keeps its label and time but stops the shimmer while the agent waits", async () => {
  await render(
    <div className="h-screen w-full">
      <TranscriptRow
        row={{
          kind: "turn",
          key: "turn:u1",
          rows: [],
          hidden: new Set<string>(),
          live: true,
          startedAt: Date.now() - 12_000,
          endedAt: null,
        }}
        expanded={new Set()}
        onToggleFold={() => {}}
        onRespond={async () => {}}
        onAnswered={() => {}}
        onFailure={() => {}}
        waiting
      />
    </div>,
  );

  const base = document.querySelector('[data-slot="text-shimmer-base"]');
  if (!(base instanceof HTMLElement)) throw new Error("the live label has no base layer");
  await expect.element(page.elementLocator(base)).toMatchTextContent(/^Working for \d+s$/);
  // The request owns the keyboard; the turn is open, but no work is happening.
  expect(
    document.querySelector('[data-component="text-shimmer"]')?.getAttribute("data-active"),
  ).toBe("false");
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
        onRespond={async () => {}}
        onAnswered={() => {}}
        onFailure={() => {}}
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
          onRespond={async () => {}}
          onAnswered={() => {}}
          onFailure={() => {}}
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

test("an open call pins under its open group while the call's body scrolls past", async () => {
  const long: ChatItem = {
    kind: "tool-call",
    id: "t-long",
    name: "bash",
    arguments: '{"command":"pnpm test --coverage"}',
    status: "done",
    output: Array.from({ length: 60 }, (_, line) => `line ${line + 1}`).join("\n"),
    diff: null,
  };
  const short: ChatItem = {
    kind: "tool-call",
    id: "t-short",
    name: "bash",
    arguments: '{"command":"pnpm lint"}',
    status: "done",
    output: "ok",
    diff: null,
  };
  const group: ChatRow = {
    kind: "group",
    key: "group:t-long",
    items: [long, short],
    label: "Ran 2 commands",
    action: "run",
    failed: false,
  };
  const rendered = await render(
    <div className="h-40">
      <div data-testid="scroller" className="h-full overflow-y-auto">
        <TranscriptRow
          row={group}
          expanded={new Set(["group:t-long", "t-long"])}
          onToggleFold={() => {}}
          onRespond={async () => {}}
          onAnswered={() => {}}
          onFailure={() => {}}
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
  await vi.waitFor(() => expect(offset("Ran 2 commands")).toBe(0));
  // The open call stacks under the group's pinned row rather than covering it.
  const groupHeight = row("Ran 2 commands").getBoundingClientRect().height;
  expect(Math.abs(offset("pnpm test --coverage") - groupHeight)).toBeLessThanOrEqual(1);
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

test("an activity row carries a 16 px glyph and a 12 px disclosure", async () => {
  const chat = await renderChat();
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().loaded).toBe(true));

  // The group lives inside the live turn's fold; open it to measure the row.
  await userEvent.click(page.getByRole("button", { name: /^Working/ }));

  // The group's own row: the action glyph in T3's 24 px slot, then the one disclosure chevron.
  const groupRow = page.getByRole("button", { name: /^Ran 1 command/ });
  await expect.element(groupRow).toBeVisible();
  const group = groupRow.element();
  const glyphs = [...group.querySelectorAll("svg")].map((svg) => svg.getBoundingClientRect().width);
  expect(glyphs[0]).toBe(16);
  expect(glyphs[1]).toBe(12);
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
  push(2, "u-away-2");
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(2));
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
  push(3, "u-away-3");
  await vi.waitFor(() => expect(chat.script.store.getSnapshot().sequence).toBe(3));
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
  if (!(field instanceof HTMLTextAreaElement)) throw new Error("the composer is not a textarea");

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
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(chat.sent).toHaveLength(0);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent).toEqual([{ text: "hello", mode: "prompt" }]));

  // Safari order: the composition ends first, so the next Enter is the confirming one.
  await userEvent.keyboard("world");
  field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  keydown(false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(chat.sent).toHaveLength(1);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(chat.sent[1]).toEqual({ text: "world", mode: "prompt" }));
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
        onRespond={async () => {}}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );
  await expect.element(page.getByText("This build has no chat driver for pi.")).toBeVisible();
  // The store retries once per connection change, then waits: two attempts, not a loop.
  await vi.waitFor(() => expect(attempts).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 100));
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
  await expect.element(composer).toHaveValue("Fix the test");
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
  const reasoning = page.getByRole("button", { name: "Reasoning medium" });
  await expect.element(model).toBeEnabled();
  await expect.element(reasoning).toBeEnabled();

  await userEvent.click(model);
  await userEvent.click(reasoning);
  expect(openModel).toHaveBeenCalledTimes(1);
  expect(openReasoning).toHaveBeenCalledTimes(1);
});

test("without a driver list the model control is disabled and Thinking still opens its picker", async () => {
  const chat = await renderChat(recorded([], { state: IDLE_CHAT }));

  await expect.element(page.getByRole("button", { name: "Model none" })).toBeDisabled();
  const thinking = page.getByRole("button", { name: "Thinking" });
  await expect.element(thinking).toBeEnabled();
  await expect.element(thinking).toHaveTextContent("Thinking");
  await userEvent.click(thinking);
  expect(chat.openReasoning).toHaveBeenCalledTimes(1);
  expect(chat.openModel).not.toHaveBeenCalled();
});

import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatAttachmentRef } from "@corral/protocol/chat";
import { AttachmentUploadError } from "@corral/client/chat-attachments";
import { Store } from "@corral/client/store";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatViewHarness } from "../../../test/chat-view-harness.tsx";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { ToastProvider } from "../../common/ui/index.ts";
import type { ChatAttachmentApi } from "./chat-attachments.tsx";

function chat(upload?: ChatAttachmentApi["upload"]) {
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 0,
    state: IDLE_CHAT,
    items: [],
    hasOlder: false,
    oldestSeq: null,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  const update = (patch: Partial<ChatStoreSnapshot>) =>
    state.set({ ...state.getSnapshot(), ...patch });
  const loadOlder = vi.fn<() => Promise<void>>(async () => update({ olderFailure: null }));
  const store = {
    subscribe: state.subscribe,
    getSnapshot: state.getSnapshot,
    setWatching: () => {},
    loadOlder,
    loadWindow: async () => {},
    reloadHistory: async () => {},
    close: () => {},
  };
  const onRefresh = vi.fn<() => void>(() => update({ loaded: true, live: true, failure: null }));
  const onSend = vi.fn<() => Promise<void>>(async () => {});
  const view = (connected = true, supportsAttachments = true) => (
    <ToastProvider>
      <div className="h-screen">
        <ChatViewHarness
          store={store}
          agent="pi"
          followUp
          connected={connected}
          supportsAttachments={supportsAttachments}
          onRefresh={onRefresh}
          files={{
            resolve: async () => [],
            open: async () => {},
            read: async () => {
              throw new Error("unexpected read");
            },
          }}
          attachments={{
            upload:
              upload ??
              (async () => {
                throw new Error("unexpected upload");
              }),
            preview: async () => "",
          }}
          onSend={onSend}
          onRespond={async () => ({ status: "answered" })}
          onAbort={async () => {}}
          onChangeModel={() => {}}
          onChangeReasoning={() => {}}
        />
      </div>
    </ToastProvider>
  );
  return { update, loadOlder, onRefresh, onSend, view };
}
function paste(...files: File[]) {
  const clipboardData = new DataTransfer();
  for (const file of files) clipboardData.items.add(file);
  page
    .getByRole("textbox")
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
}
test("a send waits for pending uploads and retries only the failed file without duplicating its toast", async () => {
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  const upload = vi.fn<ChatAttachmentApi["upload"]>(async (file: File) => {
    if (file.name === "bad.txt") {
      await gate.promise;
      if (++attempts < 3) throw new TypeError("Failed to fetch");
    }
    return { id: file.name, filename: file.name, byteSize: file.size, mimeType: "text/plain" };
  });
  const { view, onSend } = chat(upload);
  await render(view());
  const field = page.getByRole("textbox");
  await field.fill("draft");
  paste(new File(["a"], "ok.txt"), new File(["b"], "bad.txt"));
  await expect.element(page.getByRole("status", { name: "Preparing bad.txt" })).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  expect(onSend).not.toHaveBeenCalled();
  gate.resolve();
  const retry = page.getByRole("button", { name: "Retry bad.txt" });
  await expect.element(retry).toBeVisible();
  expect(onSend).not.toHaveBeenCalled();
  await retry.click();
  await vi.waitFor(() => expect(attempts).toBe(2));
  await expect.element(page.getByText(/Could not upload file bad.txt/)).toBeVisible();
  // The toast's swipe gesture must not take the click that opens the technical detail.
  await page.getByText("Details").click();
  await expect.element(page.getByText(/Failed to fetch/)).toBeVisible();
  expect(page.getByRole("button", { name: "Dismiss notification" }).elements()).toHaveLength(1);
  await expectPromptValue(field, "draft");
  await expect.element(page.getByRole("button", { name: "Remove ok.txt" })).toBeVisible();
  await retry.click();
  await page.getByRole("button", { name: "Send" }).click();
  expect(onSend).toHaveBeenCalledWith("draft", "prompt", "draft", ["ok.txt", "bad.txt"]);
  expect(upload.mock.calls.map(([file]) => file.name)).toEqual([
    "ok.txt",
    "bad.txt",
    "bad.txt",
    "bad.txt",
  ]);
});

test("pressing Enter with a failed file retries it and sends once it succeeds", async () => {
  let attempts = 0;
  const upload = vi.fn<ChatAttachmentApi["upload"]>(async (file: File) => {
    if (++attempts === 1) throw new TypeError("Failed to fetch");
    return { id: file.name, filename: file.name, byteSize: file.size, mimeType: "text/plain" };
  });
  const { view, onSend } = chat(upload);
  await render(view());
  const field = page.getByRole("textbox");
  await field.fill("retry me");
  paste(new File(["x"], "retry.txt"));
  await expect.element(page.getByRole("button", { name: "Retry retry.txt" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(onSend).toHaveBeenCalledWith("retry me", "prompt", "retry me", ["retry.txt"]),
  );
  expect(upload).toHaveBeenCalledTimes(2);
  await expect.element(field).toHaveValue("");
});
test("upload progress replaces the spinner and removal aborts the transport", async () => {
  const gate = Promise.withResolvers<ChatAttachmentRef>();
  let signal: AbortSignal | undefined;
  const upload = vi.fn<ChatAttachmentApi["upload"]>(async (_file, options) => {
    signal = options?.signal;
    options?.onProgress?.(0.5);
    return gate.promise;
  });
  const { view } = chat(upload);
  await render(view());
  paste(new File(["a"], "progress.txt"));
  const status = page.getByRole("status", { name: "Preparing progress.txt" });
  await expect.element(status).toHaveTextContent("50%");
  await page.getByRole("button", { name: "Remove progress.txt" }).click();
  expect(signal?.aborted).toBe(true);
  await expect.element(page.getByRole("group", { name: "Attached files" })).not.toBeInTheDocument();
  gate.resolve({
    id: "progress.txt",
    filename: "progress.txt",
    byteSize: 1,
    mimeType: "text/plain",
  });
});

test("a refusal the same bytes cannot pass offers removal instead of a retry", async () => {
  const upload = vi.fn<ChatAttachmentApi["upload"]>(async () => {
    throw new AttachmentUploadError({
      code: "unsupported-type",
      fileName: "notes.bin",
      details: "upload failed (HTTP 415, unsupported_media_type)",
    });
  });
  const { view } = chat(upload);
  await render(view());
  paste(new File(["x"], "notes.bin"));
  await expect.element(page.getByText("Unsupported file type")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Retry notes.bin" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Remove notes.bin" })).toBeVisible();
});

test("empty and unsupported pasted files name the rejected file", async () => {
  const { view } = chat();
  const screen = await render(view());
  paste(new File([], "empty.txt"));
  await expect.element(page.getByText("empty.txt: The file is empty.")).toBeVisible();
  await screen.rerender(view(true, false));
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  paste(new File(["x"], "other.txt"));
  await expect
    .element(page.getByText("other.txt: This agent does not support attachments."))
    .toBeVisible();
});
test("failed older page has one retry, independent of subscription recovery", async () => {
  const { view, update, loadOlder, onRefresh } = chat();
  const screen = await render(view());
  update({ olderFailure: { code: "ERROR", message: "Older page failed" } });
  await expect.element(page.getByText("Older page failed")).toBeVisible();
  await screen.rerender(view());
  await page.getByRole("button", { name: "Retry" }).click();
  expect(loadOlder).toHaveBeenCalledOnce();
  expect(onRefresh).not.toHaveBeenCalled();
});
test.each([true, false])(
  "chat read failure (loaded=%s) yields to the global outage and recovers on refresh",
  async (loaded) => {
    const { view, update, onRefresh } = chat();
    update({
      loaded,
      live: false,
      failure: { code: "ERROR", message: "Read failed" },
      items: loaded ? [{ kind: "user-message", id: "1", text: "Previous message" }] : [],
    });
    const screen = await render(view(false));
    await expect.element(page.getByText("Read failed")).not.toBeInTheDocument();
    await screen.rerender(view());
    const status = page.getByText(
      loaded ? "Chat may be out of date" : "Could not load chat history",
    );
    await expect.element(status).toBeVisible();
    expect(page.getByText("Previous message").elements()).toHaveLength(loaded ? 1 : 0);
    await page.getByRole("button", { name: "Retry" }).click();
    expect(onRefresh).toHaveBeenCalledOnce();
    await expect.element(status).not.toBeInTheDocument();
  },
);

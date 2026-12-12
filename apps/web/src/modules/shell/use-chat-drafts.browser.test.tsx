import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { Button, Textarea } from "../../common/ui/index.ts";
import { useChatDrafts } from "./use-chat-drafts.ts";

function DraftHarness() {
  const drafts = useChatDrafts();
  const key = "terminal:revision-test:A";
  return (
    <>
      <Textarea
        aria-label="Draft"
        value={drafts.get(key)}
        onChange={(event) => drafts.change(key, event.target.value)}
      />
      <Button
        type="button"
        onClick={() => {
          const revision = drafts.revision(key);
          window.addEventListener(
            "complete-test-send",
            () => drafts.clearIfUnchanged(key, revision),
            {
              once: true,
            },
          );
        }}
      >
        Start send
      </Button>
    </>
  );
}

test.each(["hello again", "hello", "hello appended"])(
  "a later replacement %s survives an asynchronous send completion",
  async (replacement) => {
    window.localStorage.removeItem("corral.chat-draft.terminal:revision-test:A");
    await render(<DraftHarness />);
    const draft = page.getByRole("textbox", { name: "Draft" });
    await draft.fill("hello");
    await page.getByRole("button", { name: "Start send" }).click();
    if (replacement === "hello") await draft.fill("");
    await draft.fill(replacement);
    window.dispatchEvent(new Event("complete-test-send"));
    await expect.element(draft).toHaveValue(replacement);
  },
);

test("a remote storage notification does not replace a locally edited draft", async () => {
  const key = "corral.chat-draft.terminal:revision-test:A";
  await render(<DraftHarness />);
  const draft = page.getByRole("textbox", { name: "Draft" });
  await draft.fill("local unsaved");
  window.localStorage.setItem(key, "other page");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue: "other page",
      storageArea: window.localStorage,
    }),
  );
  window.dispatchEvent(new Event("focus"));
  await expect.element(draft).toHaveValue("local unsaved");
});

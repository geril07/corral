import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createTerminalRecoveryStore } from "./terminal-chat-recovery.ts";
import { mountTwoPageFixture } from "./two-page-recovery-fixture.tsx";

test("two same-origin pages share a pending recovery and clear the submitted draft before RPC", async () => {
  const host = document.createElement("div");
  host.style.height = "600px";
  document.body.append(host);
  const first = mountTwoPageFixture(host);
  const other = window.open("about:blank", "_blank");
  if (other === null) throw new Error("could not open second page");
  try {
    other.document.body.style.height = "600px";
    const url = new URL("./two-page-recovery-fixture.tsx", import.meta.url).href;
    // The import executes in the other window, with its own React root and recovery singleton.
    const load = (other as Window & typeof globalThis).Function("url", "return import(url)") as (
      url: string,
    ) => Promise<typeof import("./two-page-recovery-fixture.tsx")>;
    const secondModule = await load(url);
    const second = secondModule.mountTwoPageFixture(other.document.body);
    try {
      const composer = page.getByRole("textbox", { name: "Message" });
      await composer.fill("slow pending send");
      await expect
        .poll(
          () =>
            other.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
              ?.value,
        )
        .toBe("slow pending send");
      await userEvent.keyboard("{Enter}");
      await expect.poll(first.calls).toBe(1);
      await expect.element(page.getByText("Sending…")).toBeVisible();
      await expect.element(composer).toHaveValue("");
      await expect
        .poll(
          () =>
            other.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
              ?.value,
        )
        .toBe("");
      await vi.waitFor(() =>
        expect(other.document.body.textContent).toContain("slow pending send"),
      );
      // A page that did not write the pending row cannot claim it: reopening shows it as unknown.
      await vi.waitFor(() => expect(other.document.body.textContent).toContain("Not confirmed"));
      other.focus();
      const send = other.document.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
      expect(send).not.toBeNull();
      expect(send?.disabled).toBe(true);
      expect(second.calls()).toBe(0);
      first.reject(new Error("lost reply"));
      await expect.element(page.getByText("Not confirmed", { exact: true })).toBeVisible();
      await vi.waitFor(() => expect(other.document.body.textContent).toContain("Not confirmed"));
    } finally {
      second.close();
    }
  } finally {
    other.close();
    first.close();
    host.remove();
  }
});

test("a confirmed send clears the pending recovery in both pages", async () => {
  const host = document.createElement("div");
  host.style.height = "600px";
  document.body.append(host);
  const first = mountTwoPageFixture(host);
  const other = window.open("about:blank", "_blank");
  if (other === null) throw new Error("could not open second page");
  try {
    other.document.body.style.height = "600px";
    const url = new URL("./two-page-recovery-fixture.tsx", import.meta.url).href;
    const load = (other as Window & typeof globalThis).Function("url", "return import(url)") as (
      url: string,
    ) => Promise<typeof import("./two-page-recovery-fixture.tsx")>;
    const secondModule = await load(url);
    const second = secondModule.mountTwoPageFixture(other.document.body);
    try {
      const composer = page.getByRole("textbox", { name: "Message" });
      await composer.fill("confirmed send");
      await expect
        .poll(
          () =>
            other.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
              ?.value,
        )
        .toBe("confirmed send");
      await userEvent.keyboard("{Enter}");
      await expect.poll(first.calls).toBe(1);
      await expect.element(page.getByText("Sending…")).toBeVisible();
      await vi.waitFor(() => expect(other.document.body.textContent).toContain("confirmed send"));
      first.resolve();
      // A clean resolve ends the record instead of turning it into an unconfirmed warning.
      await expect.poll(() => page.getByText("confirmed send").elements().length).toBe(0);
      await vi.waitFor(() =>
        expect(other.document.body.textContent).not.toContain("confirmed send"),
      );
      await vi.waitFor(() =>
        expect(other.document.body.textContent).not.toContain("Not confirmed"),
      );
      expect(page.getByText("Not confirmed", { exact: true }).elements()).toHaveLength(0);
      expect(
        Object.keys(window.localStorage).filter((key) =>
          key.startsWith("corral.terminal-chat-recovery.v2:"),
        ),
      ).toEqual([]);
      expect(second.calls()).toBe(0);
    } finally {
      second.close();
    }
  } finally {
    other.close();
    first.close();
    host.remove();
  }
});

test.each(["unchanged", "newer", "same", "appended"])(
  "a definite terminal refusal preserves the %s draft",
  async (change) => {
    const host = document.createElement("div");
    host.style.height = "600px";
    document.body.append(host);
    const fixture = mountTwoPageFixture(host);
    try {
      const composer = page.getByRole("textbox", { name: "Message" });
      await composer.fill("original text");
      await userEvent.keyboard("{Enter}");
      await expect.poll(fixture.calls).toBe(1);
      await expect.element(composer).toHaveValue("");
      if (change !== "unchanged")
        await composer.fill(
          change === "same"
            ? "original text"
            : change === "appended"
              ? "original text appended"
              : "newer text",
        );
      fixture.reject({
        defined: true,
        code: "TERMINAL_CHAT_REFUSED",
        data: { message: "The terminal has a draft.", uncertain: false },
      });
      await expect.element(page.getByText("The terminal has a draft.")).toBeVisible();
      await expect
        .element(composer)
        .toHaveValue(
          change === "newer"
            ? "newer text"
            : change === "appended"
              ? "original text appended"
              : "original text",
        );
      await expect
        .poll(() => page.getByRole("article", { name: "Message not sent" }).elements().length)
        .toBe(change === "unchanged" ? 0 : 1);
    } finally {
      fixture.close();
      host.remove();
    }
  },
);

test("a refusal after A to B to A does not restore into the reopened composer", async () => {
  const host = document.createElement("div");
  host.style.height = "600px";
  document.body.append(host);
  const fixture = mountTwoPageFixture(host);
  try {
    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill("original text");
    await userEvent.keyboard("{Enter}");
    await expect.poll(fixture.calls).toBe(1);
    fixture.setBinding("B");
    await expect.element(page.getByText("Saved text from another conversation")).toBeVisible();
    fixture.setBinding("A");
    await expect.element(page.getByText("Sending…")).toBeVisible();
    fixture.reject({
      defined: true,
      code: "TERMINAL_CHAT_REFUSED",
      data: { message: "The terminal has a draft.", uncertain: false },
    });
    await expect.element(page.getByText("The terminal has a draft.")).toBeVisible();
    await expect.element(composer).toHaveValue("");
    await expect
      .element(page.getByRole("article", { name: "Message not sent" }))
      .toHaveTextContent("original text");
  } finally {
    fixture.close();
    host.remove();
  }
});

test("a stale rendered draft cannot invoke the RPC or erase a newer shared value", async () => {
  const host = document.createElement("div");
  host.style.height = "600px";
  document.body.append(host);
  const key = "corral.chat-draft.terminal:two-pages:A";
  const fixture = mountTwoPageFixture(host, () => {
    window.localStorage.setItem(key, "newer shared draft");
  });
  try {
    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill("old rendered draft");
    await expect.poll(() => window.localStorage.getItem(key)).toBe("old rendered draft");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText("Message not sent. The draft changed or could not be saved."))
      .toBeVisible();
    expect(fixture.calls()).toBe(0);
    await expect.element(composer).toHaveValue("newer shared draft");
    expect(window.localStorage.getItem(key)).toBe("newer shared draft");
  } finally {
    fixture.close();
    host.remove();
  }
});

test.each(["lost", "refused"])(
  "a %s result retains the exact submitted text for copy after reconstruction",
  async (outcome) => {
    const host = document.createElement("div");
    host.style.height = "600px";
    document.body.append(host);
    const fixture = mountTwoPageFixture(host);
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const text = "  alpha\n beta  \n";
    try {
      const composer = page.getByRole("textbox", { name: "Message" });
      await composer.fill(text);
      await userEvent.keyboard("{Enter}");
      await expect.poll(fixture.calls).toBe(1);
      expect(fixture.text()).toBe(text.trim());
      await expect.element(page.getByText("Sending…")).toBeVisible();
      await composer.fill("newer input");
      fixture.reject(
        outcome === "lost"
          ? new Error("lost reply")
          : {
              defined: true,
              code: "TERMINAL_CHAT_REFUSED",
              data: { message: "The terminal has a draft.", uncertain: false },
            },
      );
      await expect
        .element(
          page.getByText(outcome === "lost" ? "Not confirmed" : "Message not sent", {
            exact: true,
          }),
        )
        .toBeVisible();
      await expect.element(composer).toHaveValue("newer input");
      const reconstructed = createTerminalRecoveryStore(window.localStorage);
      expect(reconstructed.getSnapshot().find((entry) => entry.kind === "attempt")).toMatchObject({
        text,
        state: outcome === "lost" ? "uncertain" : "refused",
      });
      await page.getByRole("button", { name: "Details" }).click();
      await page.getByRole("button", { name: "Copy" }).click();
      expect(copy).toHaveBeenCalledWith(text);
      const reopened = window.open("about:blank", "_blank");
      if (reopened === null) throw new Error("could not reopen second page");
      try {
        reopened.document.body.style.height = "600px";
        const url = new URL("./two-page-recovery-fixture.tsx", import.meta.url).href;
        const load = (reopened as Window & typeof globalThis).Function(
          "url",
          "return import(url)",
        ) as (url: string) => Promise<typeof import("./two-page-recovery-fixture.tsx")>;
        const module = await load(url);
        const restored = module.mountTwoPageFixture(reopened.document.body);
        const restoredCopy = vi
          .spyOn(reopened.navigator.clipboard, "writeText")
          .mockResolvedValue();
        try {
          const label = outcome === "lost" ? "Unconfirmed message" : "Message not sent";
          await vi.waitFor(() =>
            expect(
              reopened.document.querySelector(`article[aria-label="${label}"]`)?.textContent,
            ).toBe(text),
          );
          const details = [...reopened.document.querySelectorAll("button")].find(
            (button) => button.textContent === "Details",
          );
          if (details === undefined) throw new Error("restored Details button missing");
          details.click();
          await vi.waitFor(() =>
            expect(
              [...reopened.document.querySelectorAll("button")].some(
                (button) => button.textContent === "Copy",
              ),
            ).toBe(true),
          );
          const explanation = reopened.document.body.textContent ?? "";
          expect(
            explanation.includes("Not confirmed. Check the terminal before sending again."),
          ).toBe(outcome === "lost");
          const copyButton = [...reopened.document.querySelectorAll("button")].find(
            (button) => button.textContent === "Copy",
          );
          if (copyButton === undefined) throw new Error("restored Copy button missing");
          copyButton.click();
          await vi.waitFor(() => expect(restoredCopy).toHaveBeenCalledWith(text));
        } finally {
          restoredCopy.mockRestore();
          restored.close();
        }
      } finally {
        reopened.close();
      }
    } finally {
      copy.mockRestore();
      fixture.close();
      host.remove();
    }
  },
);

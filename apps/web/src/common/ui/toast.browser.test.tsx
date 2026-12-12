import { expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";
import { render } from "vitest-browser-react";
import { toast, ToastProvider } from "./index.ts";

/** Raises one toast from a control, as a module would from its own handler. */
function Harness({
  title,
  type,
  timeout = 0,
}: {
  title: string;
  type?: string | undefined;
  timeout?: number | undefined;
}) {
  return (
    <ToastProvider>
      <button type="button" onClick={() => toast.add({ title, type, timeout })}>
        Raise
      </button>
    </ToastProvider>
  );
}

/** Two controls for one id: the second raise must replace the first, not stack on it. */
function Raiser() {
  return (
    <ToastProvider>
      <button type="button" onClick={() => toast.add({ id: "copy", title: "Path", timeout: 0 })}>
        First
      </button>
      <button type="button" onClick={() => toast.add({ id: "copy", title: "Branch", timeout: 0 })}>
        Second
      </button>
    </ToastProvider>
  );
}

/** Two different ids: two cards at once, which is the only state that shows their order. */
function Pair() {
  return (
    <ToastProvider>
      <button
        type="button"
        onClick={() => toast.add({ id: "a", title: "Older notice", timeout: 0 })}
      >
        Raise older
      </button>
      <button
        type="button"
        onClick={() => toast.add({ id: "b", title: "Newer notice", timeout: 0 })}
      >
        Raise newer
      </button>
    </ToastProvider>
  );
}

/** A sticky notice with one recoverable action, as the discard Undo raises it. */
function ActionHarness() {
  const [runs, setRuns] = useState(0);
  return (
    <ToastProvider>
      <button
        type="button"
        onClick={() =>
          toast.add({
            id: "discard",
            title: "Discarded",
            timeout: 0,
            actionProps: { children: "Undo", onClick: () => setRuns((count) => count + 1) },
          })
        }
      >
        Raise
      </button>
      <button type="button" onClick={() => toast.close("discard")}>
        Close
      </button>
      <span data-testid="runs">{runs}</span>
    </ToastProvider>
  );
}

/** The card carrying `text`, read from the document the toast portal appends to. */
function toastCard(text: string): HTMLElement {
  const element = [...document.querySelectorAll<HTMLElement>('[data-slot="toast"]')].find(
    (candidate) => candidate.textContent?.includes(text) ?? false,
  );
  if (element === undefined) throw new Error(`the ${text} card is missing`);
  return element;
}

test("a raised toast shows its title, and dismisses on request", async () => {
  const { unmount } = await render(<Harness title="Workspace path copied" type="success" />);
  await userEvent.click(page.getByRole("button", { name: "Raise" }));
  await expect.element(page.getByText("Workspace path copied")).toBeVisible();
  expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1);

  await userEvent.click(page.getByRole("button", { name: "Dismiss notification" }));
  await expect.poll(() => document.querySelector('[data-slot="toast"]')).toBeNull();
  await unmount();
});

test("an untyped toast is a plain notice without an action", async () => {
  const { unmount } = await render(<Harness title="Plain notice" />);
  await userEvent.click(page.getByRole("button", { name: "Raise" }));
  await expect.element(page.getByText("Plain notice")).toBeVisible();
  expect(document.querySelector('[data-slot="toast-action"]')).toBeNull();
  await unmount();
});

test("a sticky notice carries its one action, which runs before the card is closed", async () => {
  const { unmount } = await render(<ActionHarness />);
  await userEvent.click(page.getByRole("button", { name: "Raise" }));
  const undo = page.getByRole("button", { name: "Undo" });
  await expect.element(undo).toBeVisible();
  await userEvent.click(undo);
  await expect.element(page.getByTestId("runs")).toHaveTextContent("1");
  // The action does not dismiss on its own: the raiser decides what the click means.
  await expect.element(undo).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Close" }));
  await expect.poll(() => document.querySelector('[data-slot="toast"]')).toBeNull();
  await unmount();
});

test("one id keeps a single toast: a second raise replaces the first", async () => {
  const { unmount } = await render(<Raiser />);
  await userEvent.click(page.getByRole("button", { name: "First" }));
  await expect.element(page.getByText("Path")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Second" }));
  await expect.element(page.getByText("Branch")).toBeVisible();
  await expect.element(page.getByText("Path")).not.toBeInTheDocument();
  expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1);
  await unmount();
});

test("two toasts stack with the newer one in front and only the front dismissable", async () => {
  const { unmount } = await render(<Pair />);
  await userEvent.click(page.getByRole("button", { name: "Raise older" }));
  await expect.element(page.getByText("Older notice")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Raise newer" }));
  await expect.element(page.getByText("Newer notice")).toBeVisible();
  await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(2);

  // Collapsed: the newer card rests in front of the older one, whose dismiss is unreachable.
  const newer = toastCard("Newer notice").getBoundingClientRect();
  const older = toastCard("Older notice").getBoundingClientRect();
  expect(newer.bottom).toBeGreaterThan(older.bottom);
  expect(page.getByRole("button", { name: "Dismiss notification" }).elements()).toHaveLength(1);

  // Hovering expands the stack: the older card sits above the newer one and both dismissals appear.
  await userEvent.hover(page.getByText("Newer notice"));
  await expect
    .poll(() => toastCard("Older notice").getBoundingClientRect().bottom)
    .toBeLessThanOrEqual(toastCard("Newer notice").getBoundingClientRect().top);
  expect(page.getByRole("button", { name: "Dismiss notification" }).elements()).toHaveLength(2);
  await unmount();
});

test("a toast with a timeout leaves on its own", async () => {
  const { unmount } = await render(<Harness title="Gone shortly" timeout={100} />);
  await userEvent.click(page.getByRole("button", { name: "Raise" }));
  await expect.element(page.getByText("Gone shortly")).toBeVisible();
  await expect.poll(() => document.querySelector('[data-slot="toast"]')).toBeNull();
  await unmount();
});

import { afterEach, expect, test, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { Button } from "./button.tsx";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./dialog.tsx";
import { TaskDialog } from "./task-dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu.tsx";

type ReducedMotion = "no-preference" | "reduce";

/** Chromium's media emulation is the only way to change what a CSS media query sees. */
async function emulateMotion(reducedMotion: ReducedMotion) {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: reducedMotion }],
  });
}

/** Clearing the feature list restores the host preference instead of emulating the default. */
async function clearMotion() {
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
}

function elementAt(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`${selector} has not rendered yet`);
  return element;
}

function transitionAt(selector: string): { property: string; duration: string } {
  const style = getComputedStyle(elementAt(selector));
  return { property: style.transitionProperty, duration: style.transitionDuration };
}

/**
 * Observes the Base UI exit phase synchronously when `data-ending-style` lands, so short exit
 * durations (80–100 ms) cannot finish before Playwright's input round-trip returns.
 */
function watchExit(
  element: HTMLElement,
  onEnding?: () => void,
): { sawEnding: () => boolean; endingDuration: () => string | null; disconnect: () => void } {
  let sawEnding = false;
  let endingDuration: string | null = null;
  const observer = new MutationObserver(() => {
    if (!sawEnding && element.hasAttribute("data-ending-style")) {
      sawEnding = true;
      endingDuration = getComputedStyle(element).transitionDuration;
      onEnding?.();
    }
  });
  observer.observe(element, { attributes: true, attributeFilter: ["data-ending-style"] });
  return {
    sawEnding: () => sawEnding,
    endingDuration: () => endingDuration,
    disconnect: () => observer.disconnect(),
  };
}

afterEach(async () => {
  await clearMotion();
});

test("a menu enters and exits only when motion is allowed", async () => {
  await emulateMotion("reduce");
  await render(
    <DropdownMenu>
      <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Rename…</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );

  await userEvent.click(page.getByRole("button", { name: "Open menu" }));
  const menu = '[data-slot="dropdown-menu-content"]';
  await vi.waitFor(() => expect(document.querySelector(menu)).not.toBeNull());
  expect(transitionAt(menu)).toEqual({ property: "none", duration: "0s" });

  await emulateMotion("no-preference");
  await vi.waitFor(() =>
    expect(transitionAt(menu)).toEqual({ property: "opacity, transform", duration: "0.1s, 0.1s" }),
  );

  // Closing runs the shorter exit transition through Base UI's ending state before unmounting.
  const exit = watchExit(elementAt(menu));
  try {
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.querySelector(menu)).toBeNull());
    expect(exit.sawEnding()).toBe(true);
    expect(exit.endingDuration()).toBe("0.08s");
  } finally {
    exit.disconnect();
  }
});

test("a dialog and its scrim enter only when motion is allowed", async () => {
  await emulateMotion("reduce");
  await render(
    <Dialog>
      <DialogTrigger>Open dialog</DialogTrigger>
      <DialogContent>
        <DialogTitle>Rename task</DialogTitle>
      </DialogContent>
    </Dialog>,
  );

  await userEvent.click(page.getByRole("button", { name: "Open dialog" }));
  const dialog = '[data-slot="dialog-content"]';
  const scrim = '[data-slot="dialog-overlay"]';
  await vi.waitFor(() => expect(document.querySelector(dialog)).not.toBeNull());
  expect(transitionAt(dialog)).toEqual({ property: "none", duration: "0s" });
  expect(transitionAt(scrim)).toEqual({ property: "none", duration: "0s" });

  await emulateMotion("no-preference");
  await vi.waitFor(() =>
    expect(transitionAt(dialog)).toEqual({ property: "opacity, scale", duration: "0.12s, 0.12s" }),
  );
  expect(transitionAt(scrim)).toEqual({ property: "opacity", duration: "0.12s" });
});

test("a dialog fades out before it unmounts", async () => {
  await emulateMotion("no-preference");
  await render(
    <Dialog>
      <DialogTrigger>Open dialog</DialogTrigger>
      <DialogContent>
        <DialogTitle>Rename task</DialogTitle>
      </DialogContent>
    </Dialog>,
  );

  await userEvent.click(page.getByRole("button", { name: "Open dialog" }));
  const dialog = '[data-slot="dialog-content"]';
  const scrim = '[data-slot="dialog-overlay"]';
  await vi.waitFor(() => expect(document.querySelector(dialog)).not.toBeNull());

  const dialogExit = watchExit(elementAt(dialog));
  const scrimExit = watchExit(elementAt(scrim));
  try {
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    // The popup leaves the DOM only after the exit transition, so nothing closes with a cut.
    await vi.waitFor(() => expect(document.querySelector(dialog)).toBeNull());
    expect(dialogExit.sawEnding()).toBe(true);
    expect(scrimExit.sawEnding()).toBe(true);
    expect(dialogExit.endingDuration()).toBe("0.1s");
    expect(scrimExit.endingDuration()).toBe("0.1s");
  } finally {
    dialogExit.disconnect();
    scrimExit.disconnect();
  }
});

test("TaskDialog animates in when mounted already open", async () => {
  await emulateMotion("no-preference");
  await render(
    <TaskDialog title="Settings" onClose={() => undefined}>
      <button type="button">Save</button>
    </TaskDialog>,
  );
  const dialog = elementAt('[data-slot="dialog-content"]');
  const scrim = elementAt('[data-slot="dialog-overlay"]');
  // Base UI omits `data-starting-style` on mount-open dialogs; CSS `@starting-style` drives enter.
  expect(dialog.getAnimations().length).toBeGreaterThan(0);
  expect(scrim.getAnimations().length).toBeGreaterThan(0);
  await vi.waitFor(() => expect(dialog.getAnimations()).toHaveLength(0));
});

test("TaskDialog unmounts its owner only once the exit completes", async () => {
  await emulateMotion("no-preference");
  const close = vi.fn<() => void>();
  await render(
    <TaskDialog title="Settings" onClose={close}>
      <button type="button">Save</button>
    </TaskDialog>,
  );
  const dialog = '[data-slot="dialog-content"]';
  let calledDuringExit: boolean | undefined;
  const exit = watchExit(elementAt(dialog), () => {
    calledDuringExit = close.mock.calls.length > 0;
  });
  try {
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    // Still mounted while the exit runs, so the caller reacts to close only after it finishes.
    expect(exit.sawEnding()).toBe(true);
    expect(calledDuringExit).toBe(false);
    expect(document.querySelector(dialog)).toBeNull();
  } finally {
    exit.disconnect();
  }
});

test("a button does not move while it is pressed", async () => {
  await render(<Button>Save</Button>);
  const button = page.getByRole("button", { name: "Save" }).element();
  const box = button.getBoundingClientRect();
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const movement = () => {
    const style = getComputedStyle(button);
    return { transform: style.transform, translate: style.translate };
  };
  const press = (type: "mousePressed" | "mouseReleased") =>
    cdp().send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });

  expect(movement()).toEqual({ transform: "none", translate: "none" });
  // Only a trusted press puts the button in :active, so the check reads the state a user sees.
  await press("mousePressed");
  await vi.waitFor(() => expect(button.matches(":active")).toBe(true));
  expect(movement()).toEqual({ transform: "none", translate: "none" });
  await press("mouseReleased");
});

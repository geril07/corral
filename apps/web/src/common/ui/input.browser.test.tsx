import { expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { Input } from "./input.tsx";

test("a field takes keyboard focus and text, and exposes its invalid and disabled state", async () => {
  const screen = await render(
    <div>
      <Input aria-label="Plain" />
      <Input aria-label="Invalid" aria-invalid />
      <Input aria-label="Off" disabled />
    </div>,
  );

  await userEvent.keyboard("{Tab}");
  const plain = page.getByRole("textbox", { name: "Plain" });
  await expect.element(plain).toHaveFocus();
  const focused = getComputedStyle(plain.element());
  expect(focused.outlineStyle).not.toBe("none");
  expect(Number.parseFloat(focused.outlineWidth)).toBeGreaterThan(0);

  await userEvent.keyboard("orbital");
  await expect.element(plain).toHaveValue("orbital");

  const invalid = page.getByRole("textbox", { name: "Invalid" });
  await expect.element(invalid).toHaveAttribute("aria-invalid", "true");
  await userEvent.click(invalid);
  await userEvent.keyboard("paste");
  await expect.element(invalid).toHaveValue("paste");

  await expect.element(page.getByRole("textbox", { name: "Off" })).toBeDisabled();
  await screen.unmount();
});

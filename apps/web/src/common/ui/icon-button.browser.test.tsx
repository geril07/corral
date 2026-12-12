import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { IconButton } from "./icon-button.tsx";
import { TooltipProvider } from "./tooltip.tsx";

test("an unavailable action stays in the tab order and explains why without activating", async () => {
  const activate = vi.fn<() => void>();
  const { unmount } = await render(
    <TooltipProvider>
      <IconButton
        label="New task"
        size="chrome"
        icon="add"
        disabledReason="Creating tasks is unavailable here."
        onClick={activate}
      />
    </TooltipProvider>,
  );
  const action = page.getByRole("button", { name: "New task" });
  await userEvent.keyboard("{Tab}");
  await expect.element(action).toHaveFocus();
  await expect.element(action).toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("tooltip"))
    .toMatchTextContent("Creating tasks is unavailable here.");
  await userEvent.keyboard("{Enter}{Space}");
  expect(activate).not.toHaveBeenCalled();
  await unmount();
});

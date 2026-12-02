import type { ConfigSnapshot } from "@corral/client/config-store";
import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { realServerClients } from "../../../test/real-client.ts";
import { KeymapProvider } from "../keymap/index.ts";
import { ShellStatus, type ShellStatusProps } from "./shell-status.tsx";

const { newClient } = realServerClients();
/** The shell status reads the config for its problems icon; this snapshot has no problems. */
async function configSnapshot(): Promise<ConfigSnapshot> {
  const client = newClient();
  await expect.poll(() => client.config.getSnapshot().loaded).toBe(true);
  return client.config.getSnapshot();
}

function Status({
  snapshot,
  placement,
  armed = false,
}: {
  snapshot: ConfigSnapshot;
  placement: ShellStatusProps["placement"];
  armed?: boolean;
}) {
  return (
    <KeymapProvider config={snapshot}>
      <ShellStatus
        placement={placement}
        armed={armed}
        prefix="alt+a"
        onOpenConfigProblems={() => {}}
      />
    </KeymapProvider>
  );
}

test("the armed prefix floats without a row or a layout shift", async () => {
  const snapshot = await configSnapshot();
  const screen = await render(
    <div>
      <div data-testid="content" />
      <Status snapshot={snapshot} placement="strip" />
    </div>,
  );
  const content = page.getByTestId("content").element();
  const top = content.getBoundingClientRect().top;
  expect(document.querySelector('[data-slot="shell-status"]')).toBeNull();
  await expect.element(page.getByRole("status", { name: "prefix mode" })).not.toBeInTheDocument();

  await screen.rerender(
    <div>
      <div data-testid="content" />
      <Status snapshot={snapshot} placement="strip" armed />
    </div>,
  );
  await expect.element(page.getByRole("status", { name: "prefix mode" })).toBeVisible();
  const surface = document.querySelector<HTMLElement>('[data-slot="shell-status"]')!;
  expect(getComputedStyle(surface).position).toBe("absolute");
  expect(content.getBoundingClientRect().top).toBe(top);
});

test("the footer keeps one row: the badge replaces the disarmed chord", async () => {
  const snapshot = await configSnapshot();
  const screen = await render(<Status snapshot={snapshot} placement="footer" />);
  const surface = document.querySelector<HTMLElement>('[data-slot="shell-status"]')!;
  const height = surface.getBoundingClientRect().height;
  await expect.element(page.getByText("alt+a")).toBeVisible();

  await screen.rerender(<Status snapshot={snapshot} placement="footer" armed />);
  await expect.element(page.getByRole("status", { name: "prefix mode" })).toBeVisible();
  expect(document.querySelector('[data-slot="shell-status"] kbd')).toBeNull();
  expect(surface.getBoundingClientRect().height).toBe(height);
});

test("the footer carries no dismiss or failure row of its own", async () => {
  const snapshot = await configSnapshot();
  await render(<Status snapshot={snapshot} placement="footer" />);

  expect(document.querySelector('[data-slot="shell-status"] [role="alert"]')).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "Dismiss status" }))
    .not.toBeInTheDocument();
});

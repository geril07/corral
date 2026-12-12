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

test("the armed prefix is a status that leaves the content where it was", async () => {
  const snapshot = await configSnapshot();
  const screen = await render(
    <div>
      <div data-testid="content" />
      <Status snapshot={snapshot} placement="strip" />
    </div>,
  );
  const content = page.getByTestId("content").element();
  const top = content.getBoundingClientRect().top;
  await expect.element(page.getByRole("status", { name: "prefix mode" })).not.toBeInTheDocument();

  await screen.rerender(
    <div>
      <div data-testid="content" />
      <Status snapshot={snapshot} placement="strip" armed />
    </div>,
  );
  await expect.element(page.getByRole("status", { name: "prefix mode" })).toBeVisible();
  // The floating badge must not take a row from the terminal underneath.
  expect(content.getBoundingClientRect().top).toBe(top);
});

const chord = () => page.getByText("alt+a");

test("the footer reports the armed prefix as a status that carries the chord", async () => {
  const snapshot = await configSnapshot();
  const screen = await render(<Status snapshot={snapshot} placement="footer" />);
  await expect.element(chord()).toBeVisible();
  expect(chord().element().closest('[role="status"]')).toBeNull();

  await screen.rerender(<Status snapshot={snapshot} placement="footer" armed />);
  const status = page.getByRole("status", { name: "prefix mode" });
  await expect.element(status).toBeVisible();
  await expect.element(status).toHaveTextContent("alt+a");
  // The chord is part of the status badge now, not a separate hint.
  expect(chord().element().closest('[role="status"]')).toBe(status.element());
});

test("the footer carries no dismiss or failure row of its own", async () => {
  const snapshot = await configSnapshot();
  await render(<Status snapshot={snapshot} placement="footer" />);

  expect(page.getByRole("alert").elements()).toHaveLength(0);
  await expect
    .element(page.getByRole("button", { name: "Dismiss status" }))
    .not.toBeInTheDocument();
});

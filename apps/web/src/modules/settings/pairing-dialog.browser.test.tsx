import type { PairingCodeInfo } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { PairingDialog } from "./pairing-dialog.tsx";

function pairingCode(value: string): PairingCodeInfo {
  return { code: value, url: null, expiresAt: Date.now() + 90_000 };
}

const tree = (loadPairingCode: () => Promise<PairingCodeInfo>) => (
  <PairingDialog
    endpoints={[]}
    accessSupported={false}
    loadPairingCode={loadPairingCode}
    onClose={() => {}}
  />
);

test("a new loader identity does not mint another code", async () => {
  const first = vi.fn<() => Promise<PairingCodeInfo>>(async () => pairingCode("AAAA-1111-2222"));
  const second = vi.fn<() => Promise<PairingCodeInfo>>(async () => pairingCode("BBBB-3333-4444"));

  const screen = await render(tree(first));
  await expect.element(page.getByText("AAAA-1111-2222")).toBeVisible();

  // A loader whose caller hands over a new function each render must not restart the request;
  // that is the loop that kept minting codes while the dialog stayed open.
  await screen.rerender(tree(second));
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  await expect.element(page.getByText("AAAA-1111-2222")).toBeVisible();
});

import type { ConfigSnapshot } from "@corral/client/config-store";
import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import { resolveKeymap } from "@corral/client/resolve-keymap";
import { defaultClientConfig } from "@corral/protocol/config";
import { createMemoryHistory } from "@tanstack/react-router";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ConnectionRecoveryDialog, CorralClientProvider } from "../modules/connection/index.ts";
import { App } from "./app.tsx";

test("Root renders PairingScreen on pairing-required and calls forceReconnect after re-pairing", async () => {
  const connectionState = new Store<ConnectionState>({ status: "pairing-required" });
  const configStore = new Store<ConfigSnapshot>({
    loaded: true,
    path: "/tmp/config.toml",
    exists: false,
    revision: "",
    config: defaultClientConfig("/tmp/data"),
    keymap: resolveKeymap(defaultClientConfig("/tmp/data").keys, { host: "browser" }),
    profiles: [],
    agents: [],
    problems: [],
  });
  const forceReconnect = vi.fn<() => void>();
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ deviceId: "dev-2", serverId: "srv-1" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
  );
  const client = {
    server: {
      url: "wss://corral.example",
      auth: { kind: "ticket" as const, httpOrigin: "https://corral.example", fetch: fetchImpl },
    },
    connection: {
      state: connectionState,
    },
    config: configStore,
    forceReconnect,
  } as unknown as CorralClient;

  await render(<App client={client} history={createMemoryHistory({ initialEntries: ["/"] })} />);

  await expect.element(page.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  await userEvent.type(page.getByLabelText("Pairing code"), "WXYZ-1111-2222");
  await userEvent.click(page.getByRole("button", { name: "Connect" }));

  await expect.poll(() => forceReconnect.mock.calls.length).toBe(1);
  expect(fetchImpl).toHaveBeenCalledWith(
    "https://corral.example/auth/pair",
    expect.objectContaining({ method: "POST" }),
  );
});

test("ConnectionRecoveryDialog hides the local access token field for ticket-auth clients", async () => {
  const connectionState = new Store<ConnectionState>({
    status: "disconnected",
    attempt: 2,
    startedAt: Date.now() - 5_000,
  });
  const recover = vi.fn<() => void>();
  const client = {
    server: {
      url: "wss://corral.example",
      auth: { kind: "ticket" as const, httpOrigin: "https://corral.example" },
    },
    connection: { state: connectionState },
    recover,
  } as unknown as CorralClient;

  await render(
    <CorralClientProvider client={client}>
      <ConnectionRecoveryDialog onClose={() => {}} />
    </CorralClientProvider>,
  );

  await expect.element(page.getByRole("dialog", { name: "Cannot reach the server" })).toBeVisible();
  await expect.element(page.getByLabelText("Access token")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Retry now" }));
  expect(recover).toHaveBeenCalledTimes(1);
});

import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { PairedDeviceInfo, PairingCodeInfo, ServerInfo } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { CorralClientProvider } from "../connection/index.ts";
import { DevicesSection } from "./devices-section.tsx";

function createFakeClient({
  serverInfo,
  devices = [],
  pairingCode,
  onRevoke,
  fetchImpl,
  ticketTarget = false,
}: {
  serverInfo: ServerInfo;
  devices?: PairedDeviceInfo[];
  pairingCode?: PairingCodeInfo;
  onRevoke?: (id: string) => void;
  fetchImpl?: typeof fetch;
  ticketTarget?: boolean;
}) {
  const connectionState = new Store<ConnectionState>({ status: "connected" });
  let currentDevices = [...devices];
  const infoSpy = vi.fn<() => Promise<ServerInfo>>(async () => serverInfo);
  const listSpy = vi.fn<() => Promise<{ devices: PairedDeviceInfo[] }>>(async () => ({
    devices: currentDevices,
  }));
  const createPairingCodeSpy = vi.fn<() => Promise<PairingCodeInfo>>(
    async () =>
      pairingCode ?? {
        code: "ABCD-1234-EFGH",
        url: "https://corral.example/#/pair?code=ABCD-1234-EFGH",
        expiresAt: Date.now() + 120_000,
      },
  );
  const revokeSpy = vi.fn<(input: { id: string }) => Promise<{ revoked: boolean }>>(
    async ({ id }) => {
      currentDevices = currentDevices.filter((device) => device.id !== id);
      onRevoke?.(id);
      return { revoked: true };
    },
  );

  const client = {
    server: ticketTarget
      ? {
          url: "wss://corral.example",
          auth: {
            kind: "ticket" as const,
            httpOrigin: "https://corral.example",
            fetch: fetchImpl,
          },
        }
      : { url: "ws://127.0.0.1:4321", capability: "local-cap" },
    connection: {
      state: connectionState,
      api: {
        server: { info: infoSpy },
        devices: {
          list: listSpy,
          createPairingCode: createPairingCodeSpy,
          revoke: revokeSpy,
        },
      },
    },
  } as unknown as CorralClient;

  return { client, infoSpy, listSpy, createPairingCodeSpy, revokeSpy };
}

test("does not call devices RPCs when server lacks devices.pairing.v1 feature", async () => {
  const { client, listSpy } = createFakeClient({
    serverInfo: {
      serverId: "srv-1",
      protocolVersion: 1,
      features: [],
      principal: {
        kind: "local-bootstrap",
        id: "local",
        scopes: ["read", "write", "terminal:read", "terminal:write"],
      },
    },
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await expect
    .element(page.getByText("This server does not support device pairing."))
    .toBeVisible();
  expect(listSpy).not.toHaveBeenCalled();
});

test("lists devices with This device badge, revokes another device, and signs out self via /auth/logout", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const { client, revokeSpy } = createFakeClient({
    ticketTarget: true,
    fetchImpl,
    serverInfo: {
      serverId: "srv-1",
      protocolVersion: 1,
      features: ["devices.pairing.v1"],
      principal: {
        kind: "paired-device",
        id: "dev-self",
        scopes: ["read", "write", "terminal:read", "terminal:write"],
      },
    },
    devices: [
      {
        id: "dev-self",
        name: "Phone Safari",
        createdAt: Date.UTC(2026, 0, 1, 10, 0),
        lastUsedAt: Date.UTC(2026, 0, 2, 12, 0),
        current: true,
      },
      {
        id: "dev-other",
        name: "Tablet Chrome",
        createdAt: Date.UTC(2026, 0, 1, 9, 0),
        lastUsedAt: null,
        current: false,
      },
    ],
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await expect.element(page.getByText("Phone Safari")).toBeVisible();
  await expect.element(page.getByText("This device")).toBeVisible();
  await expect.element(page.getByText("Tablet Chrome")).toBeVisible();
  await expect.element(page.getByText(/Last active Never/)).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Revoke" }));
  await expect
    .element(page.getByRole("alertdialog", { name: "Revoke Tablet Chrome?" }))
    .toBeVisible();
  await userEvent.click(
    page
      .getByRole("alertdialog", { name: "Revoke Tablet Chrome?" })
      .getByRole("button", { name: "Revoke" }),
  );

  await expect.poll(() => revokeSpy.mock.calls.length).toBe(1);
  expect(revokeSpy).toHaveBeenCalledWith({ id: "dev-other" });
  await expect.element(page.getByText("Tablet Chrome")).not.toBeInTheDocument();

  await userEvent.click(page.getByRole("button", { name: "Sign out" }));
  await expect
    .element(page.getByRole("alertdialog", { name: "Sign out this device?" }))
    .toBeVisible();
  await userEvent.click(
    page
      .getByRole("alertdialog", { name: "Sign out this device?" })
      .getByRole("button", { name: "Sign out" }),
  );

  await expect.poll(() => fetchImpl.mock.calls.length).toBe(1);
  expect(fetchImpl).toHaveBeenCalledWith(
    "https://corral.example/auth/logout",
    expect.objectContaining({ method: "POST", credentials: "same-origin" }),
  );
});

test("opens pairing modal with QR code, code, and countdown, and handles url === null", async () => {
  const { client } = createFakeClient({
    serverInfo: {
      serverId: "srv-1",
      protocolVersion: 1,
      features: ["devices.pairing.v1"],
      principal: {
        kind: "local-bootstrap",
        id: "local",
        scopes: ["read", "write", "terminal:read", "terminal:write"],
      },
    },
    pairingCode: {
      code: "ABCD-1234-EFGH",
      url: "https://corral.example/#/pair?code=ABCD-1234-EFGH",
      expiresAt: Date.now() + 90_000,
    },
  });

  const first = await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await expect.element(page.getByRole("button", { name: "Pair device" })).toBeEnabled();
  await userEvent.click(page.getByRole("button", { name: "Pair device" }));

  await expect.element(page.getByRole("dialog", { name: "Pair device" })).toBeVisible();
  await expect.element(page.getByRole("img", { name: "Pairing QR code" })).toBeVisible();
  await expect.element(page.getByText("ABCD-1234-EFGH")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Copy code" })).toBeVisible();
  await expect.element(page.getByText(/Expires in/)).toBeVisible();
  await first.unmount();

  const localOnly = createFakeClient({
    serverInfo: {
      serverId: "srv-1",
      protocolVersion: 1,
      features: ["devices.pairing.v1"],
      principal: {
        kind: "local-bootstrap",
        id: "local",
        scopes: ["read", "write", "terminal:read", "terminal:write"],
      },
    },
    pairingCode: {
      code: "LOCAL-5678-CODE",
      url: null,
      expiresAt: Date.now() + 90_000,
    },
  });

  await render(
    <CorralClientProvider client={localOnly.client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await expect.element(page.getByRole("button", { name: "Pair device" })).toBeEnabled();
  await userEvent.click(page.getByRole("button", { name: "Pair device" }));

  await expect.element(page.getByText("LOCAL-5678-CODE")).toBeVisible();
  await expect.element(page.getByText(/--host 0\.0\.0\.0/)).toBeVisible();
  await expect.element(page.getByRole("img", { name: "Pairing QR code" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Copy code" })).toBeVisible();
});

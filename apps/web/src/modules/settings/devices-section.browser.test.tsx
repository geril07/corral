import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type {
  PairedDeviceInfo,
  PairingCodeInfo,
  ServerAccessInfo,
  ServerInfo,
} from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { stubClipboard } from "../../../test/clipboard.ts";
import { TaskDialog, ToastProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { DevicesSection } from "./devices-section.tsx";

const LOOPBACK_ACCESS: ServerAccessInfo = {
  listenHost: "127.0.0.1",
  listenPort: 4321,
  loopbackOnly: true,
  domains: [],
  endpoints: [],
};

const FULL_FEATURES = ["devices.pairing.v1", "devices.access.v1", "devices.rename.v1"] as const;

function localBootstrapInfo(features: readonly string[]): ServerInfo {
  return {
    serverId: "srv-1",
    protocolVersion: 1,
    features: [...features],
    principal: {
      kind: "local-bootstrap",
      id: "local",
      scopes: ["read", "write", "terminal:read", "terminal:write"],
    },
  };
}

function createFakeClient({
  serverInfo,
  devices = [],
  pairingCode,
  access = LOOPBACK_ACCESS,
  onRevoke,
  fetchImpl,
  ticketTarget = false,
}: {
  serverInfo: ServerInfo;
  devices?: PairedDeviceInfo[];
  pairingCode?: PairingCodeInfo;
  access?: ServerAccessInfo;
  onRevoke?: (id: string) => void;
  fetchImpl?: typeof fetch;
  ticketTarget?: boolean;
}) {
  const connectionState = new Store<ConnectionState>({ status: "connected" });
  let currentDevices = [...devices];
  let currentAccess = access;
  const infoSpy = vi.fn<() => Promise<ServerInfo>>(async () => serverInfo);
  const listSpy = vi.fn<() => Promise<{ devices: PairedDeviceInfo[] }>>(async () => ({
    devices: currentDevices,
  }));
  const accessSpy = vi.fn<() => Promise<ServerAccessInfo>>(async () => currentAccess);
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
  const renameSpy = vi.fn<
    (input: { id: string; name: string }) => Promise<{ device: PairedDeviceInfo }>
  >(async ({ id, name }) => {
    const found = currentDevices.find((device) => device.id === id);
    if (found === undefined) throw new Error(`unknown device ${id}`);
    const device = { ...found, name };
    currentDevices = currentDevices.map((entry) => (entry.id === id ? device : entry));
    return { device };
  });
  const addDomainSpy = vi.fn<(input: { domain: string }) => Promise<ServerAccessInfo>>(
    async ({ domain }) => {
      const normalized = new URL(domain.includes("://") ? domain : `https://${domain}`);
      if (normalized.protocol !== "https:") {
        throw new Error("invalid public domain: only HTTPS is supported");
      }
      currentAccess = {
        ...currentAccess,
        domains: [
          ...currentAccess.domains,
          { origin: normalized.origin, source: "saved", createdAt: Date.now() },
        ],
      };
      return currentAccess;
    },
  );
  const removeDomainSpy = vi.fn<(input: { origin: string }) => Promise<ServerAccessInfo>>(
    async ({ origin }) => {
      currentAccess = {
        ...currentAccess,
        domains: currentAccess.domains.filter((entry) => entry.origin !== origin),
        endpoints: currentAccess.endpoints.filter((entry) => entry.origin !== origin),
      };
      return currentAccess;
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
      : { url: "ws://127.0.0.1:4321", accessToken: "local-cap" },
    connection: {
      state: connectionState,
      api: {
        server: { info: infoSpy },
        devices: {
          list: listSpy,
          access: accessSpy,
          createPairingCode: createPairingCodeSpy,
          revoke: revokeSpy,
          rename: renameSpy,
          addDomain: addDomainSpy,
          removeDomain: removeDomainSpy,
        },
      },
    },
  } as unknown as CorralClient;

  return {
    client,
    infoSpy,
    listSpy,
    accessSpy,
    createPairingCodeSpy,
    revokeSpy,
    renameSpy,
    addDomainSpy,
    removeDomainSpy,
  };
}

function freshPairingCode(code = "ABCD-1234-EFGH"): PairingCodeInfo {
  return {
    code,
    url: `https://corral.example/#/pair?code=${code}`,
    expiresAt: Date.now() + 90_000,
  };
}

/** A promise the test settles, so a request can be held in flight across an assertion. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const toastCards = () => [...document.querySelectorAll<HTMLElement>('[data-slot="toast"]')];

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

  const localDialog = page.getByRole("dialog", { name: "Pair device" });
  await expect.element(page.getByText("LOCAL-5678-CODE")).toBeVisible();
  await expect.element(localDialog.getByText(/--host 0\.0\.0\.0/)).toBeVisible();
  await expect.element(page.getByRole("img", { name: "Pairing QR code" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Copy code" })).toBeVisible();
});

test("shows the read-only listen address and the honest local-only description", async () => {
  const { client } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    access: { ...LOOPBACK_ACCESS, listenHost: "::1", listenPort: 4321 },
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  const address = page.getByText("[::1]:4321");
  await expect.element(address).toBeVisible();
  expect(address.element().tagName).toBe("CODE");
  await expect
    .element(
      page.getByText(
        "Local only. Add an HTTPS domain for a reverse proxy, or start with --host 0.0.0.0 for LAN.",
      ),
    )
    .toBeVisible();
});

test("adds and removes a saved HTTPS domain, refuses a non-HTTPS one, and keeps CLI domains read-only", async () => {
  const { client, addDomainSpy, removeDomainSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    access: {
      ...LOOPBACK_ACCESS,
      domains: [{ origin: "https://cli.example", source: "cli", createdAt: null }],
      endpoints: [
        {
          origin: "https://cli.example",
          kind: "https-domain",
          label: "cli.example",
          source: "cli",
        },
      ],
    },
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await expect.element(page.getByText("https://cli.example")).toBeVisible();
  await expect.element(page.getByText("CLI")).toBeVisible();
  expect(page.getByRole("button", { name: "Remove" }).elements()).toHaveLength(0);

  const input = page.getByRole("textbox", { name: "Public HTTPS domain" });
  await input.fill("corral.example.com");
  await userEvent.click(page.getByRole("button", { name: "Add" }));

  await expect.element(page.getByText("https://corral.example.com")).toBeVisible();
  expect(addDomainSpy).toHaveBeenCalledWith({ domain: "corral.example.com" });
  await expect.element(input).toHaveValue("");

  await userEvent.click(page.getByRole("button", { name: "Remove" }));
  await expect.element(page.getByText("https://corral.example.com")).not.toBeInTheDocument();
  expect(removeDomainSpy).toHaveBeenCalledWith({ origin: "https://corral.example.com" });

  await input.fill("http://insecure.example");
  await userEvent.click(page.getByRole("button", { name: "Add" }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("invalid public domain: only HTTPS is supported");
});

test("switching Reach via in the pairing dialog updates the QR link and keeps the code", async () => {
  const clipboard = stubClipboard(async () => undefined);
  try {
    const { client, createPairingCodeSpy } = createFakeClient({
      serverInfo: localBootstrapInfo(FULL_FEATURES),
      access: {
        ...LOOPBACK_ACCESS,
        domains: [{ origin: "https://corral.example", source: "cli", createdAt: null }],
        endpoints: [
          {
            origin: "https://corral.example",
            kind: "https-domain",
            label: "corral.example",
            source: "cli",
          },
          {
            origin: "http://192.168.1.42:4321",
            kind: "lan",
            label: "192.168.1.42 (wlan0)",
            source: "detected",
          },
        ],
      },
      pairingCode: {
        code: "ABCD-1234-EFGH",
        url: "https://corral.example/#/pair?code=ABCD-1234-EFGH",
        expiresAt: Date.now() + 90_000,
      },
    });

    await render(
      <ToastProvider>
        <CorralClientProvider client={client}>
          <DevicesSection active />
        </CorralClientProvider>
      </ToastProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Pair device" }));
    const dialog = page.getByRole("dialog", { name: "Pair device" });
    await expect.element(dialog).toBeVisible();
    await expect.element(page.getByRole("img", { name: "Pairing QR code" })).toBeVisible();
    await expect.element(page.getByText("ABCD-1234-EFGH")).toBeVisible();
    await expect.element(dialog.getByText("https://corral.example")).toBeVisible();
    await expect.poll(() => createPairingCodeSpy.mock.calls.length).toBe(1);

    await page.getByRole("combobox", { name: "Reach via" }).click();
    await page.getByRole("option", { name: "LAN · 192.168.1.42 (wlan0)" }).click();

    await expect.element(page.getByText("http://192.168.1.42:4321")).toBeVisible();
    await expect.element(page.getByText("ABCD-1234-EFGH")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Copy link" }));
    expect(clipboard.writeText).toHaveBeenLastCalledWith(
      "http://192.168.1.42:4321/#/pair?code=ABCD-1234-EFGH",
    );
    // The toast is the only confirmation; the dialog must not add a second copy line.
    await expect.element(page.getByText("Link copied")).toBeVisible();
    expect(page.getByText("Link copied").elements()).toHaveLength(1);
    expect(dialog.getByText("Link copied").elements()).toHaveLength(0);
  } finally {
    clipboard.restore();
  }
});

test("a clipboard refusal is one error toast, not a second line in the dialog", async () => {
  const clipboard = stubClipboard(() =>
    Promise.reject(new Error("The system denied clipboard access.")),
  );
  try {
    const { client } = createFakeClient({
      serverInfo: localBootstrapInfo(FULL_FEATURES),
      pairingCode: freshPairingCode(),
    });

    await render(
      <ToastProvider>
        <CorralClientProvider client={client}>
          <DevicesSection active />
        </CorralClientProvider>
      </ToastProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Pair device" }));
    const dialog = page.getByRole("dialog", { name: "Pair device" });
    await userEvent.click(dialog.getByRole("button", { name: "Copy code" }));

    // The visible card and the library's visually hidden alert for a high-priority toast both
    // carry the sentence; the dialog must not add a third copy.
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("The system denied clipboard access.");
    expect(toastCards()).toHaveLength(1);
    expect(toastCards()[0]?.getAttribute("data-tone")).toBe("error");
    expect(dialog.getByText(/clipboard/i).elements()).toHaveLength(0);
  } finally {
    clipboard.restore();
  }
});

test("Pair device opens at once and asks for the code inside the dialog", async () => {
  const pending = deferred<PairingCodeInfo>();
  const { client, createPairingCodeSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
  });
  createPairingCodeSpy.mockReturnValueOnce(pending.promise);

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  const trigger = page.getByRole("button", { name: "Pair device" });
  const triggerElement = trigger.element();
  await userEvent.click(trigger);
  const dialog = page.getByRole("dialog", { name: "Pair device" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("status")).toHaveTextContent("Generating...");
  // The trigger only opens the dialog; the wait belongs to the dialog's own body. The open dialog
  // hides it from the accessibility tree, so its label is read from the element captured above.
  expect(triggerElement.textContent).toBe("Pair device");
  expect(page.getByText("Generating...").elements()).toHaveLength(1);

  pending.resolve(freshPairingCode());
  await expect.element(dialog.getByText("ABCD-1234-EFGH")).toBeVisible();
  await expect.element(dialog.getByRole("status")).toMatchTextContent(/Expires in/);
});

test("a failed pairing request stays in the dialog with Retry", async () => {
  const { client, createPairingCodeSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
  });
  createPairingCodeSpy.mockRejectedValueOnce(new Error("Pairing is unavailable right now."));

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await userEvent.click(page.getByRole("button", { name: "Pair device" }));
  const dialog = page.getByRole("dialog", { name: "Pair device" });
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("Pairing is unavailable right now.");

  await userEvent.click(dialog.getByRole("button", { name: "Retry" }));
  await expect.element(dialog.getByText("ABCD-1234-EFGH")).toBeVisible();
  await expect.element(dialog.getByRole("alert")).not.toBeInTheDocument();
});

test("closing Pair device while the code is pending never shows that code", async () => {
  const pending = deferred<PairingCodeInfo>();
  const { client, createPairingCodeSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
  });
  createPairingCodeSpy.mockReturnValueOnce(pending.promise);

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await userEvent.click(page.getByRole("button", { name: "Pair device" }));
  const dialog = page.getByRole("dialog", { name: "Pair device" });
  await expect.element(dialog).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Close" }));
  await expect.element(dialog).not.toBeInTheDocument();

  pending.resolve(freshPairingCode());
  await expect.element(dialog).not.toBeInTheDocument();
  expect(page.getByText("ABCD-1234-EFGH").elements()).toHaveLength(0);
});

test("the Pair device dialog dims the Settings surface with its own scrim", async () => {
  const { client } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    pairingCode: freshPairingCode(),
  });

  await render(
    <CorralClientProvider client={client}>
      <TaskDialog title="Settings" layout="settings" onClose={() => undefined}>
        <DevicesSection active />
      </TaskDialog>
    </CorralClientProvider>,
  );

  await expect.element(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Pair device" }));
  await expect.element(page.getByRole("dialog", { name: "Pair device" })).toBeVisible();

  const overlays = [...document.querySelectorAll<HTMLElement>('[data-slot="dialog-overlay"]')];
  expect(overlays).toHaveLength(2);
  const nested = overlays.at(-1);
  if (nested === undefined) throw new Error("the Pair device scrim is missing");
  const box = nested.getBoundingClientRect();
  expect(box.left).toBe(0);
  expect(box.top).toBe(0);
  expect(box.width).toBe(window.innerWidth);
  expect(box.height).toBe(window.innerHeight);
  // The Settings scrim stays underneath, so the workspace outside it remains dimmed too.
  expect(overlays[0]?.getBoundingClientRect().width).toBe(window.innerWidth);
});

test("renames a paired device through the Rename dialog", async () => {
  const { client, renameSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    devices: [
      {
        id: "dev-other",
        name: "Phone Safari",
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

  await userEvent.click(page.getByRole("button", { name: "Rename" }));
  const dialog = page.getByRole("dialog", { name: "Rename device" });
  await expect.element(dialog).toBeVisible();
  const field = dialog.getByRole("textbox", { name: "Device name" });
  await expect.element(field).toHaveValue("Phone Safari");

  await field.fill("Work iPhone");
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect.element(page.getByText("Work iPhone")).toBeVisible();
  await expect.element(page.getByText("Phone Safari")).not.toBeInTheDocument();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(renameSpy).toHaveBeenCalledWith({ id: "dev-other", name: "Work iPhone" });
});

test("an older server with only devices.pairing.v1 skips access and hides Rename", async () => {
  const { client, accessSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(["devices.pairing.v1"]),
    devices: [
      {
        id: "dev-other",
        name: "Phone Safari",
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

  await expect.element(page.getByRole("button", { name: "Pair device" })).toBeEnabled();
  await expect.element(page.getByText("Phone Safari")).toBeVisible();
  expect(accessSpy).not.toHaveBeenCalled();
  expect(page.getByRole("button", { name: "Rename" }).elements()).toHaveLength(0);
  await expect.element(page.getByText("Server access")).not.toBeInTheDocument();
});

test("the pairing dialog shows the exact target origin even with one endpoint", async () => {
  const { client } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    access: {
      ...LOOPBACK_ACCESS,
      domains: [{ origin: "https://only.example", source: "cli", createdAt: null }],
      endpoints: [
        {
          origin: "https://only.example",
          kind: "https-domain",
          label: "only.example",
          source: "cli",
        },
      ],
    },
    pairingCode: {
      code: "ABCD-1234-EFGH",
      url: "https://only.example/#/pair?code=ABCD-1234-EFGH",
      expiresAt: Date.now() + 90_000,
    },
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await userEvent.click(page.getByRole("button", { name: "Pair device" }));
  const dialog = page.getByRole("dialog", { name: "Pair device" });
  await expect.element(dialog.getByText("https://only.example")).toBeVisible();
  // One endpoint needs no picker; the origin above still tells the user what the QR encodes.
  expect(page.getByRole("combobox", { name: "Reach via" }).elements()).toHaveLength(0);
});

test("removing the current host's domain asks for confirmation first", async () => {
  const currentOrigin = `${window.location.protocol}//${window.location.host}`;
  const { client, removeDomainSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    access: {
      ...LOOPBACK_ACCESS,
      domains: [{ origin: currentOrigin, source: "saved", createdAt: 1 }],
      endpoints: [
        {
          origin: currentOrigin,
          kind: "https-domain",
          label: window.location.host,
          source: "saved",
        },
      ],
    },
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await userEvent.click(page.getByRole("button", { name: "Remove" }));
  const dialog = page.getByRole("alertdialog", { name: `Remove ${currentOrigin}?` });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/break authentication here/)).toBeVisible();
  expect(removeDomainSpy).not.toHaveBeenCalled();

  await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
  await expect.poll(() => removeDomainSpy.mock.calls.length).toBe(1);
  expect(removeDomainSpy).toHaveBeenCalledWith({ origin: currentOrigin });
});

test("Reach via falls back when the selected endpoint disappears", async () => {
  const primaryEndpoint = {
    origin: "https://corral.example",
    kind: "https-domain" as const,
    label: "corral.example",
    source: "cli" as const,
  };
  const lanEndpoint = {
    origin: "http://192.168.1.42:4321",
    kind: "lan" as const,
    label: "192.168.1.42 (wlan0)",
    source: "detected" as const,
  };
  const initialAccess: ServerAccessInfo = {
    ...LOOPBACK_ACCESS,
    domains: [{ origin: "https://corral.example", source: "cli", createdAt: null }],
    endpoints: [primaryEndpoint, lanEndpoint],
  };
  const fallbackAccess: ServerAccessInfo = { ...initialAccess, endpoints: [primaryEndpoint] };

  const { client, accessSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    access: initialAccess,
    pairingCode: {
      code: "ABCD-1234-EFGH",
      url: "https://corral.example/#/pair?code=ABCD-1234-EFGH",
      expiresAt: Date.now() - 1_000,
    },
  });

  await render(
    <CorralClientProvider client={client}>
      <DevicesSection active />
    </CorralClientProvider>,
  );

  await userEvent.click(page.getByRole("button", { name: "Pair device" }));
  const dialog = page.getByRole("dialog", { name: "Pair device" });
  await page.getByRole("combobox", { name: "Reach via" }).click();
  await page.getByRole("option", { name: "LAN · 192.168.1.42 (wlan0)" }).click();
  await expect.element(dialog.getByText("http://192.168.1.42:4321")).toBeVisible();

  accessSpy.mockResolvedValueOnce(fallbackAccess);
  await userEvent.click(dialog.getByRole("button", { name: "Generate new code" }));

  await expect.element(dialog.getByText("https://corral.example")).toBeVisible();
  await expect.element(dialog.getByText("http://192.168.1.42:4321")).not.toBeInTheDocument();
});

test("a Rename NOT_FOUND shows the server's own sentence", async () => {
  const { client, renameSpy } = createFakeClient({
    serverInfo: localBootstrapInfo(FULL_FEATURES),
    devices: [
      {
        id: "dev-other",
        name: "Phone Safari",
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

  renameSpy.mockRejectedValueOnce({
    defined: true,
    code: "NOT_FOUND",
    data: { id: "dev-other", message: "This device no longer exists." },
  });

  await userEvent.click(page.getByRole("button", { name: "Rename" }));
  const dialog = page.getByRole("dialog", { name: "Rename device" });
  await dialog.getByRole("textbox", { name: "Device name" }).fill("Work iPhone");
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect.element(dialog.getByText("This device no longer exists.")).toBeVisible();
});

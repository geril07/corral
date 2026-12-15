import {
  checkAuthSession,
  redeemPairingCode,
  type TicketServerTarget,
} from "@corral/client/auth-client";
import {
  resolveServerTarget,
  SERVER_TARGET_STORAGE_KEY,
  serverTargetFailure,
} from "@corral/client/bootstrap";
import { createCorralClient, type CorralClient } from "@corral/client/corral-client";
import { installMobileWakeup } from "@corral/client/mobile-wakeup";
import { resolveServerUrl } from "@corral/client/server-url";
import type { ServerTarget } from "@corral/protocol/server-target";
import type { DesktopBridge } from "@corral/protocol/desktop-bridge";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
// oxlint-disable-next-line import/no-unassigned-import -- the Tailwind entry and design tokens
import "./global.css";
import { ToastProvider } from "../common/ui/index.ts";
import { ChatReview } from "../modules/chat/index.ts";
import { formatPairingError, PairingScreen } from "../modules/connection/pairing-screen.tsx";
import { putAccessTokenInHash, StartupNotice } from "../modules/connection/startup-notice.tsx";
import { detectKeymapHost } from "../modules/keymap/index.ts";
import { App } from "./app.tsx";
import { selectBootstrapMode, takePairingCodeFromHash } from "./remote-bootstrap.ts";

declare global {
  interface Window {
    /** Defined by the desktop preload; absent in a plain browser. */
    corral?: DesktopBridge;
  }
}

const root = document.getElementById("root")!;
const storage = {
  read: (): unknown => {
    const raw = window.sessionStorage.getItem(SERVER_TARGET_STORAGE_KEY);
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  },
  write: (target: ServerTarget) =>
    window.sessionStorage.setItem(SERVER_TARGET_STORAGE_KEY, JSON.stringify(target)),
};

function applyHash(hash: string): void {
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}${hash}`,
  );
}

function readTarget(): Promise<ServerTarget> {
  return resolveServerTarget({
    location: window.location,
    bridge: window.corral,
    storage,
    applyHash,
  });
}

function createRemoteClient(): CorralClient {
  const server: TicketServerTarget = {
    url: resolveServerUrl(window.location),
    auth: { kind: "ticket", httpOrigin: window.location.origin },
  };
  return createCorralClient({ server });
}

function RemoteApp({
  initialClient,
  initialError,
}: {
  initialClient?: CorralClient | undefined;
  initialError?: string | undefined;
}) {
  const [client, setClient] = useState<CorralClient | undefined>(initialClient);

  useEffect(() => {
    if (client === undefined) return undefined;
    // Do not dispose on `pagehide`: mobile bfcache fires `pagehide` before `pageshow`,
    // and `installMobileWakeup` listens to `pageshow` to recover the socket on return.
    return installMobileWakeup({
      client,
      target: window,
      document,
    });
  }, [client]);

  if (client !== undefined) {
    return <App client={client} />;
  }

  return (
    <PairingScreen
      httpOrigin={window.location.origin}
      initialError={initialError}
      onPaired={() => {
        window.sessionStorage.removeItem(SERVER_TARGET_STORAGE_KEY);
        setClient(createRemoteClient());
      }}
    />
  );
}

async function startRemote(): Promise<void> {
  const origin = window.location.origin;
  const fromHash = takePairingCodeFromHash(window.location.hash);
  if (fromHash.code !== undefined) {
    // Strip the one-use code from the visible URL and history before redeeming it.
    applyHash(fromHash.hash);
    try {
      await redeemPairingCode(origin, { code: fromHash.code });
      window.sessionStorage.removeItem(SERVER_TARGET_STORAGE_KEY);
      createRoot(root).render(<RemoteApp initialClient={createRemoteClient()} />);
    } catch (error) {
      createRoot(root).render(<RemoteApp initialError={formatPairingError(error)} />);
    }
    return;
  }

  const session = await checkAuthSession(origin);
  if (session.authenticated) {
    createRoot(root).render(<RemoteApp initialClient={createRemoteClient()} />);
  } else {
    createRoot(root).render(<RemoteApp />);
  }
}

async function start(): Promise<void> {
  // The standalone fixture host must also work with just Vite, without an auth proxy.
  if (import.meta.env.DEV && window.location.pathname === "/chat-review") {
    createRoot(root).render(
      <ToastProvider>
        <ChatReview />
      </ToastProvider>,
    );
    return;
  }

  const mode = selectBootstrapMode({
    hasBridge: window.corral !== undefined,
    search: window.location.search,
    hash: window.location.hash,
    hasStoredTarget: window.sessionStorage.getItem(SERVER_TARGET_STORAGE_KEY) !== null,
  });

  if (mode === "remote") {
    await startRemote();
    return;
  }

  const server = await readTarget();
  const client = createCorralClient({
    server,
    keymapHost: detectKeymapHost(),
    // A restarted server has a new access token. Desktop re-reads the endpoint file over IPC;
    // browser/dev re-reads the pair and a newly pasted hash bootstrap.
    refreshServer: async () => {
      try {
        return await readTarget();
      } catch {
        return undefined;
      }
    },
  });
  createRoot(root).render(<App client={client} />);
}

function showStartupProblem(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  createRoot(root).render(
    <StartupNotice
      problem={{ kind: "boot", failure: serverTargetFailure(error), message }}
      onReload={() => window.location.reload()}
      onUseAccessToken={(accessToken) => {
        putAccessTokenInHash(accessToken);
        window.location.reload();
      }}
    />,
  );
}

void start().catch(showStartupProblem);

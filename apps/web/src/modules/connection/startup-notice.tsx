import { isTicketServerTarget } from "@corral/client/auth-client";
import { ACCESS_TOKEN_HASH_PARAM, type ServerTargetFailure } from "@corral/client/bootstrap";
import type { ConnectionState } from "@corral/client/connection-state";
import { isAccessToken, PROTOCOL_VERSION } from "@corral/protocol/handshake";
import { useEffect, useState, type ComponentProps } from "react";
import { useNow } from "../../common/hooks/use-now.ts";
import { Button, ContentLane, FormField, Input, TaskDialog } from "../../common/ui/index.ts";
import { useCorralClient, useConnection } from "../../common/hooks/client-context.tsx";
import { isDesktopHost } from "./host.ts";

/** Everything the framed notice can be about. */
export type NoticeProblem =
  | { kind: "boot"; failure: ServerTargetFailure | undefined; message: string }
  | {
      kind: "connecting";
      attempt: number;
      startedAt: number;
      serverUrl?: string | undefined;
    }
  | {
      kind: "unreachable";
      attempt: number;
      startedAt: number;
      serverUrl?: string | undefined;
    }
  | {
      kind: "access-token-refused";
      attempt: number;
      startedAt: number;
      serverUrl?: string | undefined;
    }
  | { kind: "invalid-access-token"; detail?: string | undefined; serverUrl?: string | undefined }
  | { kind: "protocol-mismatch"; serverProtocolVersion: number | undefined }
  | { kind: "pairing-required"; serverUrl?: string | undefined }
  | { kind: "forbidden"; serverUrl?: string | undefined };

export type NoticeHost = "browser" | "desktop";

interface NoticeContent {
  heading: string;
  cause: string;
  hint?: string | undefined;
  status?: string | undefined;
  instruction?: string | undefined;
  field: boolean;
}

/** The #/<current route>?accessToken=… form `resolveServerTarget` reads on the next load. */
export function hashWithAccessToken(hash: string, accessToken: string): string {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const queryAt = raw.indexOf("?");
  const route = (queryAt === -1 ? raw : raw.slice(0, queryAt)) || "/";
  const params = new URLSearchParams(queryAt === -1 ? "" : raw.slice(queryAt + 1));
  params.set(ACCESS_TOKEN_HASH_PARAM, accessToken);
  return `#${route.startsWith("/") ? route : `/${route}`}?${params.toString()}`;
}

/** Writes an access token where the bootstrap will read it, without adding a history entry. */
export function putAccessTokenInHash(accessToken: string): void {
  const hash = hashWithAccessToken(window.location.hash, accessToken);
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}${hash}`,
  );
}

/** The access token field, shared by the boot notice and the running recovery dialog. */
export function AccessTokenForm({
  onSubmit,
  hint,
  submitLabel = "Use access token",
  autoFocus = true,
}: {
  onSubmit: (accessToken: string) => void;
  hint?: string | undefined;
  submitLabel?: string;
  autoFocus?: boolean;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const accessToken = value.trim();
        if (accessToken === "") return;
        if (!isAccessToken(accessToken)) {
          setError(
            "That is not a valid access token: paste the token from endpoint.json (no spaces or line breaks).",
          );
          return;
        }
        setError(undefined);
        onSubmit(accessToken);
      }}
    >
      <FormField label="Access token">
        <Input
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
          aria-invalid={error !== undefined}
          placeholder="Paste the access token from endpoint.json"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={autoFocus}
        />
      </FormField>
      {error !== undefined && (
        <p className="m-0 text-xs leading-relaxed text-destructive" role="alert">
          {error}
        </p>
      )}
      {hint !== undefined && (
        <p className="m-0 text-xs leading-relaxed text-muted-foreground">{hint}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={value.trim() === ""}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function formatElapsed(now: number, startedAt: number): string {
  return `${Math.max(0, Math.floor((now - startedAt) / 1000))} s`;
}

function bootContent(failure: ServerTargetFailure | undefined, message: string): NoticeContent {
  switch (failure?.kind) {
    case "no-access-token":
      return {
        heading: "No server access token",
        cause: "This page opened without the access token it needs to reach a Corral server.",
        hint: "Open the page with #/<route>?accessToken=… or paste the access token from endpoint.json below. It stays in this tab and is never sent to another server.",
        field: true,
      };
    case "empty-access-token":
      return {
        heading: "The server access token is empty",
        cause: "The address named an access token, but its value was empty.",
        hint: "Paste the access token Corral published in endpoint.json below.",
        field: true,
      };
    case "other-server":
      return {
        heading: "The saved access token belongs to another server",
        cause: `The saved access token belongs to ${failure.storedUrl}, not ${failure.url}.`,
        hint: "Paste the access token for the server this page points at, or open that server's URL with its own access token.",
        field: true,
      };
    case "invalid-url":
      return {
        heading: "The server address is not valid",
        cause: `Corral can only connect to a ws:// or wss:// address, not "${failure.given ?? "the one in this page's URL"}".`,
        hint: "Fix ?server= in this page's address, then reload. An access token cannot repair an invalid address.",
        field: false,
      };
    case "invalid-access-token":
      return {
        heading: "That access token cannot be used",
        cause:
          "The access token is not a valid WebSocket token. Corral did not store it or open a socket.",
        hint: "Paste the access token Corral published in endpoint.json below.",
        field: true,
      };
    case "desktop-endpoint":
      return {
        heading: "The desktop app did not provide a server endpoint",
        cause: message,
        hint: "Quit and reopen the app.",
        field: false,
      };
    default:
      return {
        heading: "Corral cannot start",
        cause: message,
        field: false,
      };
  }
}

function describeProblem(
  problem: NoticeProblem,
  host: NoticeHost,
  now: number,
  ticketAuth = false,
): NoticeContent {
  switch (problem.kind) {
    case "boot":
      return bootContent(problem.failure, problem.message);
    case "connecting":
      return {
        heading: "Connecting to the server",
        cause: `Corral is opening a connection to ${problem.serverUrl ?? "the server"}.`,
        status: `Attempt ${problem.attempt} · ${formatElapsed(now, problem.startedAt)}`,
        field: host === "browser" && !ticketAuth,
      };
    case "unreachable":
      return {
        heading: "Cannot reach the server",
        cause: `Corral could not open a connection to ${problem.serverUrl ?? "the server"}.`,
        status: `Attempt ${problem.attempt} · ${formatElapsed(now, problem.startedAt)}`,
        hint:
          host === "browser" && !ticketAuth
            ? "If the server restarted, paste the access token it published in endpoint.json, or retry."
            : undefined,
        field: host === "browser" && !ticketAuth,
      };
    case "access-token-refused":
      return {
        heading: "The server refused this access token",
        cause: `The server${problem.serverUrl === undefined ? "" : ` at ${problem.serverUrl}`} did not accept this page's access token.`,
        status: `Attempt ${problem.attempt} · ${formatElapsed(now, problem.startedAt)}`,
        hint:
          host === "browser"
            ? "Paste the access token the server published in endpoint.json. Recovery also reattaches the open terminals."
            : "Stop that server and start the app again. It was left running, so its sessions are untouched.",
        field: host === "browser",
      };
    case "invalid-access-token":
      return {
        heading: "That access token cannot be used",
        cause:
          problem.detail ??
          "The access token is not a valid WebSocket token. Corral did not open a socket.",
        hint:
          host === "browser"
            ? "Paste the access token Corral published in endpoint.json. The previous target is kept until a valid one is supplied."
            : "Stop that server and start the app again. It was left running, so its sessions are untouched.",
        field: host === "browser",
      };
    case "protocol-mismatch":
      return {
        heading: "This app and the server cannot talk to each other",
        cause: `The server speaks protocol version ${problem.serverProtocolVersion ?? "unknown"}; this app speaks version ${PROTOCOL_VERSION}.`,
        hint:
          host === "browser"
            ? "Update Corral or the server so both speak the same version, then reload."
            : undefined,
        instruction:
          host === "desktop"
            ? "Stop that server and start the app again. It was left running, so its sessions are untouched."
            : undefined,
        field: false,
      };
    case "pairing-required":
      return {
        heading: "Pairing required",
        cause: "This device is not paired with the server.",
        field: false,
      };
    case "forbidden":
      return {
        heading: "Access forbidden",
        cause: "The server refused this connection.",
        field: false,
      };
    default:
      return {
        heading: "Corral cannot use the server",
        cause: "The connection state is unknown.",
        field: false,
      };
  }
}

export function StartupNotice({
  problem,
  host = isDesktopHost() ? "desktop" : "browser",
  onReload,
  onRetry,
  onUseAccessToken,
}: {
  problem: NoticeProblem;
  host?: NoticeHost;
  onReload?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  onUseAccessToken?: ((accessToken: string) => void) | undefined;
}) {
  const now = useNow(1000);
  const content = describeProblem(problem, host, now);
  const reload =
    (problem.kind === "boot" || (problem.kind === "protocol-mismatch" && host === "browser")) &&
    onReload !== undefined;
  const retry =
    onRetry !== undefined &&
    (problem.kind === "unreachable" ||
      problem.kind === "connecting" ||
      (problem.kind === "access-token-refused" && host === "desktop"));
  return (
    <div className="flex h-full min-h-0 items-start justify-center overflow-y-auto p-6 sm:items-center">
      <ContentLane className="visual-notice gap-4 p-6">
        <div className="visual-card-header">
          <p className="visual-card-eyebrow">Corral</p>
          <h1 className="visual-card-title">{content.heading}</h1>
          <p className="visual-card-text" role="alert">
            {content.cause}
          </p>
          {content.status !== undefined && (
            <p className="visual-card-text" role="status">
              {content.status}
            </p>
          )}
        </div>
        {content.field && onUseAccessToken !== undefined && (
          <AccessTokenForm onSubmit={onUseAccessToken} hint={content.hint} />
        )}
        {content.hint !== undefined && !content.field && (
          <p className="visual-card-text">{content.hint}</p>
        )}
        {content.instruction !== undefined && (
          <p className="visual-card-emphasis">{content.instruction}</p>
        )}
        {(reload || retry) && (
          <div className="flex flex-wrap gap-2">
            {retry && (
              <Button variant="outline" onClick={onRetry}>
                Retry now
              </Button>
            )}
            {reload && (
              <Button variant="outline" onClick={onReload}>
                Reload
              </Button>
            )}
          </div>
        )}
      </ContentLane>
    </div>
  );
}

/** The protocol mismatch notice, the one state that never reaches the workspace. */
export function ProtocolMismatchNotice({
  serverProtocolVersion,
}: {
  serverProtocolVersion: number | undefined;
}) {
  return (
    <StartupNotice
      problem={{ kind: "protocol-mismatch", serverProtocolVersion }}
      onReload={() => window.location.reload()}
    />
  );
}

const RECOVERY_PROBLEM = (connection: ConnectionState, serverUrl: string): NoticeProblem => {
  if (connection.status === "connecting") {
    return {
      kind: "connecting",
      attempt: connection.attempt,
      startedAt: connection.startedAt,
      serverUrl,
    };
  }
  if (connection.status === "access-token-refused") {
    return {
      kind: "access-token-refused",
      attempt: connection.attempt,
      startedAt: connection.startedAt,
      serverUrl,
    };
  }
  if (connection.status === "invalid-access-token") {
    return { kind: "invalid-access-token", detail: connection.detail, serverUrl };
  }
  if (connection.status === "pairing-required") {
    return { kind: "pairing-required", serverUrl };
  }
  if (connection.status === "forbidden") {
    return { kind: "forbidden", serverUrl };
  }
  return {
    kind: "unreachable",
    attempt: "attempt" in connection ? connection.attempt : 0,
    startedAt: "startedAt" in connection ? connection.startedAt : Date.now(),
    serverUrl,
  };
};

/** The same access token field as a dialog over a running workspace. */
export function ConnectionRecoveryDialog({
  finalFocus,
  onClose,
}: {
  /** The banner control that opened the dialog, or the shell's fallback once it is gone. */
  finalFocus?: ComponentProps<typeof TaskDialog>["finalFocus"];
  onClose: () => void;
}) {
  const client = useCorralClient();
  const connection = useConnection();
  const now = useNow(1000);
  useEffect(() => {
    if (connection.status === "connected") onClose();
  }, [connection.status, onClose]);
  const host: NoticeHost = isDesktopHost() ? "desktop" : "browser";
  const ticketAuth = isTicketServerTarget(client.server);
  const problem = RECOVERY_PROBLEM(connection, client.server.url);
  const content = describeProblem(problem, host, now, ticketAuth);
  const terminal = problem.kind === "forbidden" || problem.kind === "pairing-required";
  const retry =
    !terminal &&
    (host === "desktop" ||
      problem.kind === "unreachable" ||
      (ticketAuth && problem.kind === "connecting"));
  return (
    <TaskDialog
      title={content.heading}
      description={content.cause}
      finalFocus={finalFocus}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {content.status !== undefined && (
          <p className="visual-card-text" role="status">
            {content.status}
          </p>
        )}
        {content.hint !== undefined && !content.field && (
          <p className="visual-card-text">{content.hint}</p>
        )}
        {content.instruction !== undefined && (
          <p className="visual-card-emphasis">{content.instruction}</p>
        )}
        {content.field && (
          <AccessTokenForm
            onSubmit={(accessToken) => {
              putAccessTokenInHash(accessToken);
              client.recover();
            }}
            hint={content.hint}
            submitLabel="Reconnect"
          />
        )}
        {retry && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => client.recover()}>
              Retry now
            </Button>
          </div>
        )}
      </div>
    </TaskDialog>
  );
}

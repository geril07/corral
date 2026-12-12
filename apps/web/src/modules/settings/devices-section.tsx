import { isTicketServerTarget, logoutPairedDevice } from "@corral/client/auth-client";
import { describeError } from "@corral/client/rpc-errors";
import type {
  PairedDeviceInfo,
  PairingCodeInfo,
  PublicDomainInfo,
  ServerAccessInfo,
  ServerEndpointInfo,
  ServerInfo,
} from "@corral/protocol/rpc";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNow } from "../../common/hooks/use-now.ts";
import { copyText } from "../../common/lib/clipboard.ts";
import {
  Badge,
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  DestructiveTaskDialog,
  DialogActions,
  FormError,
  FormField,
  Input,
  QrCode,
  TaskDialog,
  toast,
} from "../../common/ui/index.ts";
import { useConnection, useCorralClient } from "../connection/index.ts";
import { SettingsCard, SettingsRow } from "./settings-primitives.tsx";

const PAIRING_FEATURE = "devices.pairing.v1";
const ACCESS_FEATURE = "devices.access.v1";
const RENAME_FEATURE = "devices.rename.v1";

function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleString();
}

function formatRemaining(now: number, expiresAt: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

/** An IPv6 literal needs brackets before it can sit beside a port. */
function formatListenAddress(host: string, port: number): string {
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${bracketed}:${port}`;
}

function endpointLabel(endpoint: ServerEndpointInfo): string {
  if (endpoint.kind === "https-domain") return endpoint.label;
  return `${endpoint.kind === "tailscale" ? "Tailscale" : "LAN"} · ${endpoint.label}`;
}

/** Hosts, not full origins: the scheme a proxy serves is not part of "where this browser is". */
function normalizedHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(":443") ? lower.slice(0, -4) : lower;
}

function isCurrentHost(origin: string): boolean {
  if (typeof window === "undefined") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return normalizedHost(parsed.host) === normalizedHost(window.location.host);
}

function listeningDescription(access: ServerAccessInfo): string {
  if (access.loopbackOnly) {
    return access.domains.length > 0
      ? "Local only. Reachable remotely via your configured HTTPS domains."
      : "Local only. Add an HTTPS domain for a reverse proxy, or start with --host 0.0.0.0 for LAN.";
  }
  if (access.endpoints.length === 0) {
    return "Listening on the network; no reachable addresses detected.";
  }
  return access.domains.length > 0
    ? "Reachable on the network and via configured HTTPS domains."
    : "Reachable on the local network.";
}

function isCurrentDevice(info: ServerInfo | undefined, device: PairedDeviceInfo): boolean {
  return (
    info !== undefined && info.principal.kind === "paired-device" && info.principal.id === device.id
  );
}

/** One toast is the copy answer; a refusal is high priority, so the region announces it at once. */
async function copyLabeledText(label: string, value: string): Promise<void> {
  const outcome = await copyText(value, `${label} copied`);
  const failed = outcome.outcome === "refused";
  toast.add({
    title: outcome.message,
    type: failed ? "error" : "success",
    priority: failed ? "high" : "low",
    timeout: 3000,
  });
}

export function DevicesSection({ active }: { active: boolean }) {
  const client = useCorralClient();
  const connection = useConnection();
  const [serverInfo, setServerInfo] = useState<ServerInfo | undefined>(undefined);
  const [devices, setDevices] = useState<readonly PairedDeviceInfo[]>([]);
  const [access, setAccess] = useState<ServerAccessInfo | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [domainInput, setDomainInput] = useState("");
  const [addingDomain, setAddingDomain] = useState(false);
  const [domainError, setDomainError] = useState<string | undefined>(undefined);
  const [removingDomain, setRemovingDomain] = useState<string | undefined>(undefined);
  const [pendingDomainRemoval, setPendingDomainRemoval] = useState<PublicDomainInfo | undefined>(
    undefined,
  );
  const [pendingRevoke, setPendingRevoke] = useState<PairedDeviceInfo | undefined>(undefined);
  const [revoking, setRevoking] = useState(false);
  const [pendingRename, setPendingRename] = useState<PairedDeviceInfo | undefined>(undefined);
  const [renameName, setRenameName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | undefined>(undefined);
  // Bumped on every access mutation. A slower read that started earlier must not overwrite the
  // mutation's snapshot with the stale one it fetched.
  const accessVersionRef = useRef(0);

  const supported = serverInfo?.features.includes(PAIRING_FEATURE) ?? false;
  const accessSupported = serverInfo?.features.includes(ACCESS_FEATURE) ?? false;
  const renameSupported = serverInfo?.features.includes(RENAME_FEATURE) ?? false;
  const initialLoading = active && serverInfo === undefined && error === undefined;
  const isLoading = loading || initialLoading;

  const fetchDevices = useCallback(async (): Promise<{
    info: ServerInfo;
    devices: readonly PairedDeviceInfo[];
    access: ServerAccessInfo | undefined;
  }> => {
    const info = await client.connection.api.server.info();
    if (!info.features.includes(PAIRING_FEATURE)) {
      return { info, devices: [], access: undefined };
    }
    const list = await client.connection.api.devices.list();
    // An older server answers `devices.pairing.v1` without `devices.access.v1`; asking anyway would
    // turn a usable pairing screen into an unknown-procedure error.
    const nextAccess = info.features.includes(ACCESS_FEATURE)
      ? await client.connection.api.devices.access()
      : undefined;
    return { info, devices: list.devices, access: nextAccess };
  }, [client]);

  const applySnapshot = useCallback(
    (result: Awaited<ReturnType<typeof fetchDevices>>, version: number) => {
      setServerInfo(result.info);
      setDevices(result.devices);
      if (accessVersionRef.current === version) setAccess(result.access);
    },
    [],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    const version = accessVersionRef.current;
    try {
      const result = await fetchDevices();
      applySnapshot(result, version);
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setLoading(false);
    }
  }, [fetchDevices, applySnapshot]);

  useEffect(() => {
    if (!active || connection.status !== "connected") return undefined;
    let cancelled = false;
    const version = accessVersionRef.current;
    void fetchDevices().then(
      (result) => {
        if (cancelled) return;
        applySnapshot(result, version);
        setError(undefined);
        setLoading(false);
      },
      (caught: unknown) => {
        if (cancelled) return;
        setError(describeError(caught));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, connection.status, fetchDevices, applySnapshot]);

  const loadPairingCode = useCallback(async (): Promise<PairingCodeInfo> => {
    const version = accessVersionRef.current;
    const [nextAccess, code] = await Promise.all([
      accessSupported ? client.connection.api.devices.access() : Promise.resolve(undefined),
      client.connection.api.devices.createPairingCode(),
    ]);
    if (nextAccess !== undefined && accessVersionRef.current === version) {
      setAccess(nextAccess);
    }
    return code;
  }, [client, accessSupported]);

  const handleAddDomain = async () => {
    const domain = domainInput.trim();
    if (domain === "" || addingDomain) return;
    setAddingDomain(true);
    setDomainError(undefined);
    accessVersionRef.current += 1;
    try {
      setAccess(await client.connection.api.devices.addDomain({ domain }));
      setDomainInput("");
    } catch (caught) {
      setDomainError(describeError(caught));
    } finally {
      setAddingDomain(false);
    }
  };

  const removeDomain = async (origin: string) => {
    if (removingDomain !== undefined) return;
    setRemovingDomain(origin);
    setError(undefined);
    accessVersionRef.current += 1;
    try {
      setAccess(await client.connection.api.devices.removeDomain({ origin }));
      setPendingDomainRemoval(undefined);
    } catch (caught) {
      setError(describeError(caught));
      setPendingDomainRemoval(undefined);
    } finally {
      setRemovingDomain(undefined);
    }
  };

  const handleRemoveDomain = (domain: PublicDomainInfo) => {
    if (isCurrentHost(domain.origin)) setPendingDomainRemoval(domain);
    else void removeDomain(domain.origin);
  };

  const openRename = (device: PairedDeviceInfo) => {
    setPendingRename(device);
    setRenameName(device.name);
    setRenameError(undefined);
  };

  const handleRename = async () => {
    if (pendingRename === undefined || renaming) return;
    const name = renameName.trim();
    if (name === "") return;
    setRenaming(true);
    setRenameError(undefined);
    try {
      const result = await client.connection.api.devices.rename({ id: pendingRename.id, name });
      setDevices((current) =>
        current.map((device) => (device.id === result.device.id ? result.device : device)),
      );
      setPendingRename(undefined);
    } catch (caught) {
      setRenameError(describeError(caught));
    } finally {
      setRenaming(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (pendingRevoke === undefined || revoking) return;
    const target = pendingRevoke;
    const self = isCurrentDevice(serverInfo, target);
    setRevoking(true);
    setError(undefined);
    try {
      if (self && isTicketServerTarget(client.server)) {
        await logoutPairedDevice(client.server.auth.httpOrigin, client.server.auth.fetch);
      } else {
        await client.connection.api.devices.revoke({ id: target.id });
      }
      setPendingRevoke(undefined);
      if (!self) {
        await refresh();
      }
    } catch (caught) {
      setError(describeError(caught));
      setPendingRevoke(undefined);
    } finally {
      setRevoking(false);
    }
  };

  if (serverInfo !== undefined && !supported) {
    return (
      <SettingsCard>
        <SettingsRow
          id="settings-devices-pair"
          title="Device pairing"
          description="This server does not support device pairing."
        />
      </SettingsCard>
    );
  }

  return (
    <>
      {accessSupported && (
        <SettingsCard title="Server access">
          <SettingsRow
            id="settings-devices-listen"
            title="Listening on"
            description={access === undefined ? undefined : listeningDescription(access)}
            control={
              access === undefined ? undefined : (
                <code className="font-mono text-xs">
                  {formatListenAddress(access.listenHost, access.listenPort)}
                </code>
              )
            }
          />
          <SettingsRow id="settings-devices-domains" title="Public HTTPS domains">
            <form
              className="settings-domain-add flex items-center gap-chrome-row mt-chrome-row"
              onSubmit={(event) => {
                event.preventDefault();
                void handleAddDomain();
              }}
            >
              <Input
                value={domainInput}
                onChange={(event) => {
                  setDomainInput(event.target.value);
                  if (domainError !== undefined) setDomainError(undefined);
                }}
                placeholder="https://corral.example.com"
                aria-label="Public HTTPS domain"
                autoComplete="off"
                spellCheck={false}
                disabled={addingDomain}
              />
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={addingDomain || domainInput.trim() === ""}
              >
                {addingDomain ? "Adding..." : "Add"}
              </Button>
            </form>
            {domainError !== undefined && <FormError>{domainError}</FormError>}
            {access !== undefined && access.domains.length > 0 && (
              <ul className="flex flex-col gap-chrome mt-chrome-row p-0 list-none">
                {access.domains.map((domain) => (
                  <li key={domain.origin} className="flex min-w-0 items-center gap-chrome-row">
                    <code className="min-w-0 flex-1 wrap-anywhere font-mono text-xs text-muted-foreground">
                      {domain.origin}
                    </code>
                    {domain.source === "cli" ? (
                      <Badge variant="secondary">CLI</Badge>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={removingDomain === domain.origin}
                        onClick={() => handleRemoveDomain(domain)}
                      >
                        Remove
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </SettingsRow>
        </SettingsCard>
      )}

      <SettingsCard>
        <SettingsRow
          id="settings-devices-pair"
          title="Pair a device"
          description="Generate a one-time pairing code and QR link for another browser."
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={!supported}
              onClick={() => setPairingOpen(true)}
            >
              Pair device
            </Button>
          }
        />
      </SettingsCard>

      {error !== undefined && <FormError>{error}</FormError>}

      <SettingsCard title="Paired devices" note={isLoading ? "Loading" : `${devices.length}`}>
        {devices.length === 0 ? (
          <SettingsRow
            title={isLoading ? "Loading devices" : "No paired devices"}
            description={
              isLoading ? undefined : "Paired browsers appear here and can be revoked at any time."
            }
          />
        ) : (
          devices.map((device) => {
            const self = isCurrentDevice(serverInfo, device);
            const pairedAt = formatTimestamp(device.createdAt);
            const lastActive =
              device.lastUsedAt === null ? "Never" : formatTimestamp(device.lastUsedAt);
            return (
              <SettingsRow
                key={device.id}
                title={device.name}
                description={`Paired ${pairedAt} · Last active ${lastActive}`}
                reset={self ? <Badge variant="secondary">This device</Badge> : undefined}
                control={
                  <>
                    {renameSupported && (
                      <Button variant="outline" size="sm" onClick={() => openRename(device)}>
                        Rename
                      </Button>
                    )}
                    <Button variant="outline" size="sm" onClick={() => setPendingRevoke(device)}>
                      {self ? "Sign out" : "Revoke"}
                    </Button>
                  </>
                }
              />
            );
          })
        )}
      </SettingsCard>

      {pairingOpen && (
        <PairingCodeDialog
          endpoints={access?.endpoints ?? []}
          accessSupported={accessSupported}
          loadPairingCode={loadPairingCode}
          onClose={() => setPairingOpen(false)}
        />
      )}

      {pendingDomainRemoval !== undefined && (
        <DestructiveTaskDialog
          title={`Remove ${pendingDomainRemoval.origin}?`}
          description="This browser is using this domain. Removing it will break authentication here after the next reload or disconnect; re-add it from the host, or restart the server with --public-url, to restore access."
          onClose={() => {
            if (removingDomain === undefined) setPendingDomainRemoval(undefined);
          }}
        >
          <DialogActions>
            <Button
              variant="outline"
              autoFocus
              disabled={removingDomain !== undefined}
              onClick={() => setPendingDomainRemoval(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={removingDomain !== undefined}
              onClick={() => void removeDomain(pendingDomainRemoval.origin)}
            >
              Remove
            </Button>
          </DialogActions>
        </DestructiveTaskDialog>
      )}

      {pendingRevoke !== undefined && (
        <DestructiveTaskDialog
          title={
            isCurrentDevice(serverInfo, pendingRevoke)
              ? "Sign out this device?"
              : `Revoke ${pendingRevoke.name}?`
          }
          description={
            isCurrentDevice(serverInfo, pendingRevoke)
              ? "This browser will be disconnected and will need a new pairing code to reconnect."
              : "Active connections from this device will close immediately."
          }
          onClose={() => {
            if (!revoking) setPendingRevoke(undefined);
          }}
        >
          <DialogActions>
            <Button
              variant="outline"
              autoFocus
              disabled={revoking}
              onClick={() => setPendingRevoke(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={revoking}
              onClick={() => void handleConfirmRevoke()}
            >
              {isCurrentDevice(serverInfo, pendingRevoke) ? "Sign out" : "Revoke"}
            </Button>
          </DialogActions>
        </DestructiveTaskDialog>
      )}

      {pendingRename !== undefined && (
        <TaskDialog
          title="Rename device"
          onClose={() => {
            if (!renaming) setPendingRename(undefined);
          }}
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleRename();
            }}
          >
            <FormField label="Device name">
              <Input
                value={renameName}
                onChange={(event) => {
                  setRenameName(event.target.value);
                  if (renameError !== undefined) setRenameError(undefined);
                }}
                maxLength={64}
                autoFocus
                autoComplete="off"
                disabled={renaming}
              />
            </FormField>
            {renameError !== undefined && <FormError>{renameError}</FormError>}
            <DialogActions>
              <Button
                variant="outline"
                disabled={renaming}
                onClick={() => setPendingRename(undefined)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={renaming || renameName.trim() === ""}>
                {renaming ? "Saving..." : "Save"}
              </Button>
            </DialogActions>
          </form>
        </TaskDialog>
      )}
    </>
  );
}

function PairingCodeDialog({
  endpoints,
  accessSupported,
  loadPairingCode,
  onClose,
}: {
  endpoints: readonly ServerEndpointInfo[];
  accessSupported: boolean;
  loadPairingCode: () => Promise<PairingCodeInfo>;
  onClose: () => void;
}) {
  const now = useNow(1000);
  const [pairing, setPairing] = useState<PairingCodeInfo | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  const [selectedOrigin, setSelectedOrigin] = useState<string | undefined>(
    () => endpoints[0]?.origin,
  );
  // Only the newest request may write; a close request and the unmount cleanup both invalidate
  // what is in flight, so an answer that arrives after the dismissal cannot fill or reopen it.
  const requestRef = useRef(0);

  const applyCode = useCallback(
    async (id: number) => {
      try {
        const code = await loadPairingCode();
        if (requestRef.current !== id) return;
        setPairing(code);
      } catch (caught) {
        if (requestRef.current !== id) return;
        setError(describeError(caught));
      } finally {
        if (requestRef.current === id) setLoading(false);
      }
    },
    [loadPairingCode],
  );

  // The dialog opens on a loading state, so the effect only asks and applies; the visible reset
  // belongs to the user's own Generate/Retry click.
  useEffect(() => {
    const id = ++requestRef.current;
    void applyCode(id);
    return () => {
      requestRef.current += 1;
    };
  }, [applyCode]);

  const request = () => {
    const id = ++requestRef.current;
    setLoading(true);
    setError(undefined);
    setPairing(undefined);
    void applyCode(id);
  };

  const expired = pairing !== undefined && now >= pairing.expiresAt;

  // The endpoints can change while the dialog stays open (a domain removed elsewhere). Falling
  // back to the first endpoint keeps the picker, QR and copy link on one address. The choice
  // survives a new code: it names the address the user wants, not anything about the code.
  const selectedEndpoint =
    endpoints.find((endpoint) => endpoint.origin === selectedOrigin) ?? endpoints[0];
  const codeOrigin =
    pairing !== undefined && pairing.url !== null ? new URL(pairing.url).origin : undefined;
  const targetOrigin = selectedEndpoint?.origin ?? codeOrigin;
  const activeUrl =
    pairing === undefined
      ? undefined
      : targetOrigin === undefined
        ? (pairing.url ?? undefined)
        : `${targetOrigin}/#/pair?code=${pairing.code}`;

  return (
    <TaskDialog
      title="Pair device"
      onClose={onClose}
      // The exit animation keeps the dialog mounted for another 200 ms; drop a pending answer as
      // soon as the user asks to close, not only when the unmount cleanup runs.
      beforeClose={() => {
        requestRef.current += 1;
        return true;
      }}
    >
      {loading ? (
        <div className="flex flex-col items-center gap-4">
          <p className="m-0 text-sm text-muted-foreground" role="status">
            Generating...
          </p>
        </div>
      ) : pairing === undefined ? (
        <div className="flex flex-col items-center gap-3">
          {error !== undefined && <FormError>{error}</FormError>}
          <Button onClick={request}>Retry</Button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4">
          {endpoints.length > 1 && (
            <div className="flex w-full flex-col gap-1">
              <span className="text-xs text-muted-foreground">Reach via</span>
              <Combobox
                items={endpoints.map((endpoint) => endpoint.origin)}
                value={selectedEndpoint?.origin ?? null}
                onValueChange={(value) => {
                  if (typeof value === "string") setSelectedOrigin(value);
                }}
              >
                <ComboboxButton layout="bounded" size="default" aria-label="Reach via">
                  {selectedEndpoint === undefined
                    ? "Choose an address"
                    : endpointLabel(selectedEndpoint)}
                </ComboboxButton>
                <ComboboxContent align="start" layout="anchor">
                  <ComboboxList>
                    {endpoints.map((endpoint) => (
                      <ComboboxItem key={endpoint.origin} value={endpoint.origin}>
                        {endpointLabel(endpoint)}
                      </ComboboxItem>
                    ))}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            </div>
          )}

          {activeUrl !== undefined ? (
            <div className="flex flex-col items-center gap-1">
              <QrCode value={activeUrl} />
              {targetOrigin !== undefined && (
                <code className="font-mono text-xs text-muted-foreground">{targetOrigin}</code>
              )}
            </div>
          ) : (
            <p className="m-0 text-xs leading-relaxed text-muted-foreground">
              {accessSupported
                ? "No pairing link is available while listening locally only. Add an HTTPS domain above, or start the server with --host 0.0.0.0."
                : "No pairing link is available while listening locally only. Start the server with --host 0.0.0.0 or --public-url to include a link."}
            </p>
          )}

          <div className="flex flex-col items-center gap-1">
            <code className="font-mono text-base">{pairing.code}</code>
            <p className="m-0 text-xs text-muted-foreground" role="status">
              {expired ? "Code expired" : `Expires in ${formatRemaining(now, pairing.expiresAt)}`}
            </p>
          </div>

          <div className="flex flex-wrap justify-center gap-2">
            {expired ? (
              <Button onClick={request}>Generate new code</Button>
            ) : (
              <>
                {activeUrl !== undefined && (
                  <Button variant="outline" onClick={() => void copyLabeledText("Link", activeUrl)}>
                    Copy link
                  </Button>
                )}
                <Button
                  variant="outline"
                  onClick={() => void copyLabeledText("Code", pairing.code)}
                >
                  Copy code
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </TaskDialog>
  );
}

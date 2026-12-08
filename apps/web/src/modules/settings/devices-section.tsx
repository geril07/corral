import { isTicketServerTarget, logoutPairedDevice } from "@corral/client/auth-client";
import type { PairedDeviceInfo, PairingCodeInfo, ServerInfo } from "@corral/protocol/rpc";
import { useCallback, useEffect, useState } from "react";
import { useNow } from "../../common/hooks/use-now.ts";
import {
  Badge,
  Button,
  DestructiveTaskDialog,
  DialogActions,
  FormError,
  QrCode,
  TaskDialog,
  toast,
} from "../../common/ui/index.ts";
import { useConnection, useCorralClient } from "../connection/index.ts";
import { SettingsCard, SettingsRow } from "./settings-primitives.tsx";

const PAIRING_FEATURE = "devices.pairing.v1";

function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleString();
}

function formatRemaining(now: number, expiresAt: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function isCurrentDevice(info: ServerInfo | undefined, device: PairedDeviceInfo): boolean {
  return (
    info !== undefined && info.principal.kind === "paired-device" && info.principal.id === device.id
  );
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || navigator.clipboard?.writeText === undefined) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function DevicesSection({ active }: { active: boolean }) {
  const client = useCorralClient();
  const connection = useConnection();
  const [serverInfo, setServerInfo] = useState<ServerInfo | undefined>(undefined);
  const [devices, setDevices] = useState<readonly PairedDeviceInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const [pairing, setPairing] = useState<PairingCodeInfo | undefined>(undefined);
  const [pendingRevoke, setPendingRevoke] = useState<PairedDeviceInfo | undefined>(undefined);
  const [revoking, setRevoking] = useState(false);

  const supported = serverInfo?.features.includes(PAIRING_FEATURE) ?? false;
  const initialLoading = active && serverInfo === undefined && error === undefined;
  const isLoading = loading || initialLoading;

  const fetchDevices = useCallback(async (): Promise<{
    info: ServerInfo;
    devices: readonly PairedDeviceInfo[];
  }> => {
    const info = await client.connection.api.server.info();
    if (!info.features.includes(PAIRING_FEATURE)) {
      return { info, devices: [] };
    }
    const list = await client.connection.api.devices.list();
    return { info, devices: list.devices };
  }, [client]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await fetchDevices();
      setServerInfo(result.info);
      setDevices(result.devices);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [fetchDevices]);

  useEffect(() => {
    if (!active || connection.status !== "connected") return undefined;
    let cancelled = false;
    void fetchDevices().then(
      (result) => {
        if (cancelled) return;
        setServerInfo(result.info);
        setDevices(result.devices);
        setError(undefined);
        setLoading(false);
      },
      (caught: unknown) => {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : String(caught));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, connection.status, fetchDevices]);

  const handleCreatePairingCode = async () => {
    if (creating) return;
    setCreating(true);
    setError(undefined);
    try {
      const code = await client.connection.api.devices.createPairingCode();
      setPairing(code);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setCreating(false);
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
      setError(caught instanceof Error ? caught.message : String(caught));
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
      <SettingsCard>
        <SettingsRow
          id="settings-devices-pair"
          title="Pair a device"
          description="Generate a one-time pairing code and QR link for another browser."
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={!supported || creating}
              onClick={() => void handleCreatePairingCode()}
            >
              {creating ? "Generating..." : "Pair device"}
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
                  <Button variant="outline" size="sm" onClick={() => setPendingRevoke(device)}>
                    {self ? "Sign out" : "Revoke"}
                  </Button>
                }
              />
            );
          })
        )}
      </SettingsCard>

      {pairing !== undefined && (
        <PairingCodeDialog
          key={pairing.code}
          pairing={pairing}
          generating={creating}
          onRegenerate={() => void handleCreatePairingCode()}
          onClose={() => setPairing(undefined)}
        />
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
    </>
  );
}

function PairingCodeDialog({
  pairing,
  generating,
  onRegenerate,
  onClose,
}: {
  pairing: PairingCodeInfo;
  generating: boolean;
  onRegenerate: () => void;
  onClose: () => void;
}) {
  const now = useNow(1000);
  const [copyFeedback, setCopyFeedback] = useState<string | undefined>(undefined);
  const expired = now >= pairing.expiresAt;

  const handleCopy = async (label: string, value: string) => {
    const ok = await copyText(value);
    if (ok) {
      setCopyFeedback(`${label} copied`);
      toast.add({ title: `${label} copied` });
    } else {
      setCopyFeedback("Clipboard unavailable");
    }
  };

  return (
    <TaskDialog title="Pair device" onClose={onClose}>
      <div className="flex flex-col items-center gap-4">
        {pairing.url !== null ? (
          <QrCode value={pairing.url} />
        ) : (
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">
            No pairing link is available while listening locally only. Start the server with --host
            0.0.0.0 or --public-url to include a link.
          </p>
        )}

        <div className="flex flex-col items-center gap-1">
          <code className="font-mono text-base">{pairing.code}</code>
          <p className="m-0 text-xs text-muted-foreground" role="status">
            {expired ? "Code expired" : `Expires in ${formatRemaining(now, pairing.expiresAt)}`}
          </p>
        </div>

        {copyFeedback !== undefined && (
          <p className="m-0 text-xs text-muted-foreground" role="status">
            {copyFeedback}
          </p>
        )}

        <div className="flex flex-wrap justify-center gap-2">
          {expired ? (
            <Button disabled={generating} onClick={onRegenerate}>
              {generating ? "Generating..." : "Generate new code"}
            </Button>
          ) : (
            <>
              {pairing.url !== null && (
                <Button variant="outline" onClick={() => void handleCopy("Link", pairing.url!)}>
                  Copy link
                </Button>
              )}
              <Button variant="outline" onClick={() => void handleCopy("Code", pairing.code)}>
                Copy code
              </Button>
            </>
          )}
        </div>
      </div>
    </TaskDialog>
  );
}

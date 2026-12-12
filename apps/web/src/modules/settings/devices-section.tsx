import { describeError } from "@corral/client/rpc-errors";
import type { ServerAccessInfo, PairedDeviceInfo, PublicDomainInfo } from "@corral/protocol/rpc";
import { useCallback, useRef, useState } from "react";
import { useRpcQuery } from "../../common/hooks/use-rpc-query.ts";
import { Button, FormError } from "../../common/ui/index.ts";
import { useCorralClient } from "../connection/index.ts";
import { PairedDevicesCard, type DeviceAction } from "./paired-devices-card.tsx";
import { PairingDialog } from "./pairing-dialog.tsx";
import { PublicDomainsCard } from "./public-domains-card.tsx";
import { SettingsCard, SettingsRow } from "./settings-primitives.tsx";

const PAIRING_FEATURE = "devices.pairing.v1";
const ACCESS_FEATURE = "devices.access.v1";

type DeviceDialog =
  | DeviceAction
  | { kind: "pair" }
  | { kind: "remove-domain"; domain: PublicDomainInfo };

function useDevices(active: boolean) {
  const { api } = useCorralClient().connection;
  // oRPC answers every property read with a new proxy, so `api.devices` differs on each render.
  // Capture it once: a callback memoized on that read (the pairing dialog's code request) would
  // otherwise change identity every render and re-run its effect in a loop.
  const devices = useRef(api.devices).current;
  const query = useRpcQuery(
    async (signal) => {
      const info = await api.server.info(undefined, { signal });
      if (!info.features.includes(PAIRING_FEATURE)) {
        return { info, devices: [] };
      }
      const list = await devices.list(undefined, { signal });
      return { info, devices: list.devices };
    },
    "devices",
    { enabled: active },
  );
  // Refresh access only after rechecking capabilities. A domain write can supersede this
  // read without cancelling a simultaneous device-list refresh after a revocation.
  const features = query.data?.info.features;
  const accessSupported = Boolean(
    features?.includes(PAIRING_FEATURE) && features.includes(ACCESS_FEATURE),
  );
  const accessQuery = useRpcQuery((signal) => devices.access(undefined, { signal }), "access", {
    enabled: query.status === "ready" && accessSupported,
  });
  const { setSnapshot } = accessQuery;
  const accessVersion = useRef(0);
  const updateAccess = useCallback(
    (access: ServerAccessInfo) => {
      accessVersion.current++;
      setSnapshot(access);
    },
    [setSnapshot],
  );
  const loadPairingCode = useCallback(async () => {
    const version = ++accessVersion.current;
    const [nextAccess, code] = await Promise.all([
      accessSupported ? devices.access() : Promise.resolve(undefined),
      devices.createPairingCode(),
    ]);
    if (nextAccess !== undefined && accessVersion.current === version) {
      updateAccess(nextAccess);
    }
    return code;
  }, [devices, accessSupported, updateAccess]);
  const onRename = (updated: PairedDeviceInfo) => {
    const current = query.data;
    if (current)
      query.setSnapshot({
        ...current,
        devices: current.devices.map((device) => (device.id === updated.id ? updated : device)),
      });
  };
  return { query, accessQuery, accessSupported, loadPairingCode, updateAccess, onRename };
}

export function DevicesSection({ active }: { active: boolean }) {
  const { query, accessQuery, accessSupported, loadPairingCode, updateAccess, onRename } =
    useDevices(active);
  const serverInfo = query.data?.info;
  const access = accessQuery.data;
  const isLoading =
    query.status === "loading" || (active && query.status === "idle" && !query.data);
  const [dialog, setDialog] = useState<DeviceDialog>();
  const supported = serverInfo?.features.includes(PAIRING_FEATURE) ?? false;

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
      {accessSupported && access && (
        <PublicDomainsCard
          access={access}
          onAccess={updateAccess}
          pendingDomainRemoval={dialog?.kind === "remove-domain" ? dialog.domain : undefined}
          setPendingDomainRemoval={(domain) =>
            setDialog(domain ? { kind: "remove-domain", domain } : undefined)
          }
        />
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
              onClick={() => setDialog({ kind: "pair" })}
            >
              Pair device
            </Button>
          }
        />
      </SettingsCard>

      {accessQuery.status === "error" && <FormError>{describeError(accessQuery.error)}</FormError>}
      {query.status === "error" && <FormError>{describeError(query.error)}</FormError>}
      <PairedDevicesCard
        devices={query.data?.devices ?? []}
        serverInfo={serverInfo}
        isLoading={isLoading}
        refresh={query.reload}
        onRename={onRename}
        dialog={dialog?.kind === "rename" || dialog?.kind === "revoke" ? dialog : undefined}
        onDialog={setDialog}
      />
      {dialog?.kind === "pair" && (
        <PairingDialog
          endpoints={access?.endpoints ?? []}
          accessSupported={accessSupported}
          loadPairingCode={loadPairingCode}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}

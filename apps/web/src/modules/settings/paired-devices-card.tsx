import { isTicketServerTarget, logoutPairedDevice } from "@corral/client/auth-client";
import type { PairedDeviceInfo, ServerInfo } from "@corral/protocol/rpc";
import { useState } from "react";
import { useAttempt } from "../../common/hooks/use-attempt.ts";
import {
  Badge,
  Button,
  FormError,
  FormField,
  Input,
  TaskDialog,
  DestructiveTaskDialog,
  DialogActions,
} from "../../common/ui/index.ts";
import { useCorralClient } from "../connection/index.ts";
import { SettingsCard, SettingsRow } from "./settings-primitives.tsx";

const RENAME_FEATURE = "devices.rename.v1";

function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleString();
}

function isCurrentDevice(info: ServerInfo | undefined, device: PairedDeviceInfo): boolean {
  return (
    info !== undefined && info.principal.kind === "paired-device" && info.principal.id === device.id
  );
}

export type DeviceAction =
  | { kind: "rename"; device: PairedDeviceInfo }
  | { kind: "revoke"; device: PairedDeviceInfo };

export function PairedDevicesCard({
  devices,
  serverInfo,
  isLoading,
  onRename,
  refresh,
  dialog,
  onDialog,
}: {
  dialog: DeviceAction | undefined;
  onDialog: (action: DeviceAction | undefined) => void;
  devices: readonly PairedDeviceInfo[];
  serverInfo: ServerInfo | undefined;
  isLoading: boolean;
  onRename: (device: PairedDeviceInfo) => void;
  refresh: () => void;
}) {
  const close = () => onDialog(undefined);
  const renameSupported = serverInfo?.features.includes(RENAME_FEATURE) ?? false;
  return (
    <>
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
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onDialog({ kind: "rename", device })}
                      >
                        Rename
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onDialog({ kind: "revoke", device })}
                    >
                      {self ? "Sign out" : "Revoke"}
                    </Button>
                  </>
                }
              />
            );
          })
        )}
      </SettingsCard>
      {dialog?.kind === "rename" && renameSupported && (
        <RenameDeviceDialog device={dialog.device} onRename={onRename} onClose={close} />
      )}
      {dialog?.kind === "revoke" && (
        <RevokeDeviceDialog
          target={dialog.device}
          self={isCurrentDevice(serverInfo, dialog.device)}
          refresh={refresh}
          onClose={close}
        />
      )}
    </>
  );
}

function RevokeDeviceDialog({
  target,
  self,
  refresh,
  onClose,
}: {
  target: PairedDeviceInfo;
  self: boolean;
  refresh: () => void;
  onClose: () => void;
}) {
  const client = useCorralClient();
  const { pending: revoking, run, message } = useAttempt();
  const handleConfirmRevoke = () =>
    run(async () => {
      if (self && isTicketServerTarget(client.server)) {
        await logoutPairedDevice(client.server.auth.httpOrigin, client.server.auth.fetch);
      } else {
        await client.connection.api.devices.revoke({ id: target.id });
      }
      onClose();
      if (!self) refresh();
    });
  return (
    <DestructiveTaskDialog
      title={self ? "Sign out this device?" : `Revoke ${target.name}?`}
      description={
        self
          ? "This browser will be disconnected and will need a new pairing code to reconnect."
          : "Active connections from this device will close immediately."
      }
      onClose={() => {
        if (!revoking) onClose();
      }}
    >
      {message && <FormError>{message}</FormError>}
      <DialogActions>
        <Button variant="outline" autoFocus disabled={revoking} onClick={() => onClose()}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={revoking}
          onClick={() => void handleConfirmRevoke()}
        >
          {self ? "Sign out" : "Revoke"}
        </Button>
      </DialogActions>
    </DestructiveTaskDialog>
  );
}

function RenameDeviceDialog({
  device,
  onRename,
  onClose,
}: {
  device: PairedDeviceInfo;
  onRename: (device: PairedDeviceInfo) => void;
  onClose: () => void;
}) {
  const client = useCorralClient();
  const [renameName, setRenameName] = useState(device.name);
  const { pending: renaming, message: renameError, run, reset } = useAttempt();
  const handleRename = () =>
    run(async () => {
      const name = renameName.trim();
      if (name === "") return;
      const result = await client.connection.api.devices.rename({ id: device.id, name });
      onRename(result.device);
      onClose();
    });
  return (
    <TaskDialog
      title="Rename device"
      onClose={() => {
        if (!renaming) onClose();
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
              reset();
            }}
            maxLength={64}
            autoFocus
            autoComplete="off"
            disabled={renaming}
          />
        </FormField>
        {renameError !== undefined && <FormError>{renameError}</FormError>}
        <DialogActions>
          <Button variant="outline" disabled={renaming} onClick={() => onClose()}>
            Cancel
          </Button>
          <Button type="submit" disabled={renaming || renameName.trim() === ""}>
            {renaming ? "Saving..." : "Save"}
          </Button>
        </DialogActions>
      </form>
    </TaskDialog>
  );
}

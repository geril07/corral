import type { PublicDomainInfo, ServerAccessInfo } from "@corral/protocol/rpc";
import { useState } from "react";
import { useAttempt } from "../../common/hooks/use-attempt.ts";
import {
  Badge,
  Button,
  Input,
  FormError,
  DestructiveTaskDialog,
  DialogActions,
} from "../../common/ui/index.ts";
import { useCorralClient } from "../connection/index.ts";
import { SettingsCard, SettingsRow } from "./settings-primitives.tsx";

/** An IPv6 literal needs brackets before it can sit beside a port. */
function formatListenAddress(host: string, port: number): string {
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${bracketed}:${port}`;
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

export function PublicDomainsCard({
  access,
  onAccess,
  pendingDomainRemoval,
  setPendingDomainRemoval,
}: {
  pendingDomainRemoval: PublicDomainInfo | undefined;
  setPendingDomainRemoval: (domain: PublicDomainInfo | undefined) => void;
  access: ServerAccessInfo;
  onAccess: (access: ServerAccessInfo) => void;
}) {
  const { devices } = useCorralClient().connection.api;
  const [domainInput, setDomainInput] = useState("");
  const add = useAttempt();
  const remove = useAttempt();
  const handleAddDomain = () => {
    const domain = domainInput.trim();
    if (domain)
      void add.run(async () => {
        onAccess(await devices.addDomain({ domain }));
        setDomainInput("");
      });
  };
  const removeDomain = async (origin: string) => onAccess(await devices.removeDomain({ origin }));
  const handleRemoveDomain = (domain: PublicDomainInfo) => {
    if (isCurrentHost(domain.origin)) setPendingDomainRemoval(domain);
    else void remove.run(() => removeDomain(domain.origin));
  };
  return (
    <>
      <SettingsCard title="Server access">
        <SettingsRow
          id="settings-devices-listen"
          title="Listening on"
          description={listeningDescription(access)}
          control={
            <code className="font-mono text-xs">
              {formatListenAddress(access.listenHost, access.listenPort)}
            </code>
          }
        />
        <SettingsRow id="settings-devices-domains" title="Public HTTPS domains">
          <form
            className="settings-domain-add flex items-center gap-chrome-row mt-chrome-row"
            onSubmit={(event) => {
              event.preventDefault();
              handleAddDomain();
            }}
          >
            <Input
              value={domainInput}
              onChange={(event) => {
                setDomainInput(event.target.value);
                add.reset();
              }}
              placeholder="https://corral.example.com"
              aria-label="Public HTTPS domain"
              autoComplete="off"
              spellCheck={false}
              disabled={add.pending || remove.pending}
            />
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={add.pending || remove.pending || domainInput.trim() === ""}
            >
              {add.pending ? "Adding..." : "Add"}
            </Button>
          </form>
          {add.message !== undefined && <FormError>{add.message}</FormError>}
          {access.domains.length > 0 && (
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
                      disabled={remove.pending || add.pending}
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
      {remove.message && <FormError>{remove.message}</FormError>}
      {pendingDomainRemoval && (
        <RemoveDomainDialog
          domain={pendingDomainRemoval}
          removeDomain={removeDomain}
          onClose={() => setPendingDomainRemoval(undefined)}
        />
      )}
    </>
  );
}

function RemoveDomainDialog({
  domain,
  removeDomain,
  onClose,
}: {
  domain: PublicDomainInfo;
  removeDomain: (origin: string) => Promise<void>;
  onClose: () => void;
}) {
  const attempt = useAttempt();
  return (
    <DestructiveTaskDialog
      title={`Remove ${domain.origin}?`}
      description="This browser is using this domain. Removing it will break authentication here after the next reload or disconnect; re-add it from the host, or restart the server with --public-url, to restore access."
      onClose={() => {
        if (!attempt.pending) onClose();
      }}
    >
      {attempt.message && <FormError>{attempt.message}</FormError>}
      <DialogActions>
        <Button variant="outline" autoFocus disabled={attempt.pending} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={attempt.pending}
          onClick={() =>
            void attempt.run(async () => {
              await removeDomain(domain.origin);
              onClose();
            })
          }
        >
          Remove
        </Button>
      </DialogActions>
    </DestructiveTaskDialog>
  );
}

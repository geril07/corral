import { OWNER_SCOPES, type AuthScope, type Principal } from "@corral/protocol/auth";
import { WS_CLOSE_REASON_REVOKED } from "@corral/protocol/handshake";
import { accessTokenMatches } from "../transport/access-token.ts";
import type { PairedDeviceRecord, PairedDeviceStore } from "./paired-devices.ts";
import type { PrincipalConnectionRegistry } from "./principal-connection-registry.ts";
import type { WsTicketStore, WsTicketTarget } from "./ws-tickets.ts";

/** Tier 1's only principal: the holder of this run's endpoint-file secret. */
export const LOCAL_BOOTSTRAP_PRINCIPAL_ID = "local-bootstrap";

export interface AdmissionService {
  /** Constant-time check of the per-run bootstrap secret; `null` when it does not match. */
  admitAccessToken(token: string): Principal | null;
  /** Check of a paired device's secret; `null` for an unknown or revoked device. */
  admitDeviceSecret(secret: string): Principal | null;
  /** Redeems a one-use ticket for exactly `expectedTarget`; `null` when stale, burned or revoked. */
  admitWsTicket(ticket: string, expectedTarget: WsTicketTarget): Principal | null;
  /** Live lookup for every RPC call and terminal action; `null` once revoked. */
  resolvePrincipal(principalId: string): Principal | null;
  /** Revokes the principal and tears down every socket still attached as it. */
  revokePrincipal(principalId: string): void;
  hasScope(principal: Principal, scope: AuthScope): boolean;
}

export interface AdmissionOptions {
  readonly accessToken: string;
  readonly registry: PrincipalConnectionRegistry;
  readonly devices?: PairedDeviceStore;
  readonly tickets?: WsTicketStore;
}

/** What `startServer` gives an `admissionFactory` seam; production builds the same options. */
export interface AdmissionFactoryOptions {
  readonly accessToken: string;
  readonly registry: PrincipalConnectionRegistry;
  readonly devices: PairedDeviceStore;
  readonly tickets: WsTicketStore;
}

/**
 * Admission is split by credential: the per-run bootstrap access token, a device secret, and a
 * one-use ticket. Only the device and ticket paths read persisted state, because only they can be
 * revoked between calls. `local-bootstrap` has no row; its revocation is the in-memory set.
 */
export function createAdmissionService({
  accessToken,
  registry,
  devices,
  tickets,
}: AdmissionOptions): AdmissionService {
  const bootstrap: Principal = {
    id: LOCAL_BOOTSTRAP_PRINCIPAL_ID,
    kind: "local-bootstrap",
    scopes: OWNER_SCOPES,
  };
  const revoked = new Set<string>();

  const resolvePrincipal = (principalId: string): Principal | null => {
    if (revoked.has(principalId)) return null;
    if (principalId === bootstrap.id) return bootstrap;
    const device = devices?.findActiveById(principalId);
    return device === null || device === undefined ? null : devicePrincipal(device);
  };

  return {
    admitAccessToken(token) {
      if (revoked.has(bootstrap.id) || !accessTokenMatches(accessToken, token)) return null;
      return bootstrap;
    },
    admitDeviceSecret(secret) {
      const device = devices?.authenticate(secret);
      if (device === null || device === undefined || revoked.has(device.id)) return null;
      return devicePrincipal(device);
    },
    admitWsTicket(ticket, expectedTarget) {
      const consumed = tickets?.consume(ticket, expectedTarget);
      if (consumed === null || consumed === undefined) return null;
      // The ticket may have been minted just before a revocation; the live row is the authority.
      const principal = resolvePrincipal(consumed.principalId);
      if (principal === null) return null;
      // One write per accepted connection, never one per RPC.
      devices?.touchLastUsed(consumed.principalId);
      return principal;
    },
    resolvePrincipal,
    revokePrincipal(principalId) {
      revoked.add(principalId);
      if (principalId !== bootstrap.id) devices?.revoke(principalId);
      tickets?.revokeForPrincipal(principalId);
      registry.revoke(principalId, WS_CLOSE_REASON_REVOKED);
    },
    hasScope(principal, scope) {
      return principal.scopes.includes(scope);
    },
  };
}

function devicePrincipal(device: PairedDeviceRecord): Principal {
  return { id: device.id, kind: "paired-device", scopes: device.scopes };
}

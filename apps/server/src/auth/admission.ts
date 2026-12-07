import { OWNER_SCOPES, type AuthScope, type Principal } from "@corral/protocol/auth";
import { capabilityMatches } from "../transport/capability.ts";
import type { PrincipalConnectionRegistry } from "./principal-connection-registry.ts";

/** Tier 1's only principal: the holder of this run's endpoint-file secret. */
export const LOCAL_BOOTSTRAP_PRINCIPAL_ID = "local-bootstrap";

export interface AdmissionService {
  /** Constant-time check of the per-run bootstrap secret; `null` when it does not match. */
  admitCapability(token: string): Principal | null;
  /** Live lookup for every RPC call and terminal action; `null` once revoked. */
  resolvePrincipal(principalId: string): Principal | null;
  /** Revokes the principal and tears down every socket still attached as it. */
  revokePrincipal(principalId: string): void;
  hasScope(principal: Principal, scope: AuthScope): boolean;
}

export interface AdmissionOptions {
  readonly capability: string;
  readonly registry: PrincipalConnectionRegistry;
}

/**
 * The local bootstrap principal is fixed for the run and owns every scope. Revocation is an
 * in-memory set: Tier 1 has no device row to mark, but the seam is what Tier 2 backs with
 * `paired_devices.revoked_at`.
 */
export function createAdmissionService({
  capability,
  registry,
}: AdmissionOptions): AdmissionService {
  const bootstrap: Principal = {
    id: LOCAL_BOOTSTRAP_PRINCIPAL_ID,
    kind: "local-bootstrap",
    scopes: OWNER_SCOPES,
  };
  const revoked = new Set<string>();

  return {
    admitCapability(token) {
      if (revoked.has(bootstrap.id) || !capabilityMatches(capability, token)) return null;
      return bootstrap;
    },
    resolvePrincipal(principalId) {
      if (revoked.has(principalId) || principalId !== bootstrap.id) return null;
      return bootstrap;
    },
    revokePrincipal(principalId) {
      revoked.add(principalId);
      registry.revoke(principalId);
    },
    hasScope(principal, scope) {
      return principal.scopes.includes(scope);
    },
  };
}

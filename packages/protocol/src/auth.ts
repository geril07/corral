import { oc } from "@orpc/contract";
import { z } from "zod";

/**
 * What an authenticated caller may invoke. `read` and `write` cover the RPC surface; the terminal
 * scopes are separate because a terminal reader may not mutate the shared PTY.
 */
export const AuthScope = z.enum(["read", "write", "terminal:read", "terminal:write"]);
export type AuthScope = z.infer<typeof AuthScope>;

/** The local bootstrap caller owns the whole server; Tier 2 adds narrower device scopes. */
export const OWNER_SCOPES: readonly AuthScope[] = [
  "read",
  "write",
  "terminal:read",
  "terminal:write",
];

export const PrincipalKind = z.enum(["local-bootstrap", "paired-device"]);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

/**
 * Who a connection is, for as long as the admission service resolves it. Not persisted in Tier 1;
 * the id is the handle revocation and connection teardown address.
 */
export interface Principal {
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly scopes: readonly AuthScope[];
}

/** The caller's own view of their principal, as `server.info` reports it. */
export const PrincipalInfo = z.object({
  id: z.string().min(1),
  kind: PrincipalKind,
  scopes: z.array(AuthScope),
});
export type PrincipalInfo = z.infer<typeof PrincipalInfo>;

/**
 * Every procedure declares both auth refusals through this builder, so an auth middleware can
 * throw a typed error on any path without repeating the declarations.
 */
export const authenticated = oc.errors({ UNAUTHORIZED: {}, FORBIDDEN: {} });

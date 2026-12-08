import { CAPABILITY_HASH_PARAM } from "@corral/client/bootstrap";

export interface PairingHashResult {
  readonly code?: string | undefined;
  readonly hash: string;
}

/**
 * Recognizes `#/pair?code=...`, trims the code, and normalizes the hash to `#/` so the secret
 * code is stripped from `window.location` before any network call.
 */
export function takePairingCodeFromHash(hash: string): PairingHashResult {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const queryAt = raw.indexOf("?");
  if (queryAt === -1) return { hash };
  const route = raw.slice(0, queryAt).toLowerCase();
  if (route !== "/pair" && route !== "pair") return { hash };
  const params = new URLSearchParams(raw.slice(queryAt + 1));
  const rawCode = params.get("code");
  if (rawCode === null) return { hash };
  const code = rawCode.trim();
  return { code: code.length > 0 ? code : undefined, hash: "#/" };
}

export function hasCapabilityParamInHash(hash: string): boolean {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const queryAt = raw.indexOf("?");
  if (queryAt === -1) return false;
  return new URLSearchParams(raw.slice(queryAt + 1)).has(CAPABILITY_HASH_PARAM);
}

export interface BootstrapModeInput {
  readonly hasBridge: boolean;
  readonly search: string;
  readonly hash: string;
  readonly hasStoredTarget: boolean;
}

export type BootstrapMode = "capability" | "remote";

export function selectBootstrapMode(input: BootstrapModeInput): BootstrapMode {
  if (input.hasBridge) return "capability";
  if (new URLSearchParams(input.search).has("server")) return "capability";
  if (hasCapabilityParamInHash(input.hash)) return "capability";
  const pairing = takePairingCodeFromHash(input.hash);
  if (pairing.code !== undefined) return "remote";
  if (input.hasStoredTarget) return "capability";
  return "remote";
}

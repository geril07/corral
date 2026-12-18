import type { EnvEntry } from "@corral/protocol/config";
import type { SecretReader } from "../secrets/secret-store.ts";

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Variables Corral owns or needs for its own process. */
const RESERVED_EXACT: ReadonlySet<string> = new Set([
  "TERM",
  "PATH",
  "SHELL",
  "HOME",
  "BASH_ENV",
  "ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PI_PACKAGE_DIR",
]);

const RESERVED_PREFIXES = ["CORRAL_", "XDG_", "LD_", "DYLD_", "PI_CODING_AGENT_"];

/** Block process control and unintegrated config overrides, except the four named native roots. */
export function isReservedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (NATIVE_ROOTS.has(upper)) return false;
  return (
    RESERVED_EXACT.has(upper) ||
    RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    upper.endsWith("_HOME") ||
    upper.includes("CONFIG")
  );
}

const NATIVE_ROOTS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "GEMINI_HOME",
]);

export interface ResolvedLaunchEnv {
  /** The entries' values by target name, with a native root's leading `~` expanded. */
  env: Record<string, string>;
  /** Every resolved non-empty value, for redacting an error before it is shown or logged. */
  sensitiveValues: string[];
}

/**
 * Reads every referenced value once, before anything is spawned. There is no fallback: a name the
 * server does not have fails the launch instead of letting the agent use ambient credentials. The
 * returned values never go to the config file, the protocol, SQLite or argv; they exist only in
 * the child's environment.
 */
export function resolveLaunchEnv(
  entries: readonly EnvEntry[],
  source: NodeJS.ProcessEnv,
  secrets: SecretReader,
  profileId: string | null,
  home: string,
): ResolvedLaunchEnv {
  const env: Record<string, string> = {};
  const sensitiveValues: string[] = [];
  for (const entry of entries) {
    // A snapshot written by an older or hand-edited build is filtered again here, not trusted.
    if (isReservedEnvName(entry.targetName)) throw new ReservedEnvRefError(entry.targetName);
    const value = "fromEnv" in entry ? source[entry.fromEnv] : secrets.get(entry.secretRef);
    if (value === undefined) {
      throw "fromEnv" in entry
        ? new MissingEnvRefError(profileId, entry.fromEnv)
        : new MissingSecretRefError(profileId, entry.secretRef);
    }
    const resolved = expandNativeRoot(entry.targetName, value, home);
    env[entry.targetName] = resolved;
    if (resolved !== "") sensitiveValues.push(resolved);
  }
  return { env, sensitiveValues };
}

/** The server's own environment with the resolved entries laid over it. */
export function applyLaunchEnv(
  source: NodeJS.ProcessEnv,
  resolved: ResolvedLaunchEnv,
): { env: Record<string, string>; sensitiveValues: string[] } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, resolved.env);
  return { env, sensitiveValues: resolved.sensitiveValues };
}

function expandNativeRoot(name: string, value: string, home: string): string {
  if (!NATIVE_ROOTS.has(name.toUpperCase())) return value;
  return value === "~" || value.startsWith("~/") ? home + value.slice(1) : value;
}

export class MissingEnvRefError extends Error {
  readonly profileId: string | null;
  readonly variable: string;
  constructor(profileId: string | null, variable: string) {
    super(
      `the server has no environment variable ${variable}${profileId ? ` for profile ${profileId}` : ""}`,
    );
    this.profileId = profileId;
    this.variable = variable;
  }
}

/** A `secretRef` names a file the store does not have; the message and fields never hold a value. */
export class MissingSecretRefError extends Error {
  readonly profileId: string | null;
  readonly secretRef: string;
  constructor(profileId: string | null, secretRef: string) {
    super(
      `the server has no stored secret ${secretRef}${profileId ? ` for profile ${profileId}` : ""}`,
    );
    this.profileId = profileId;
    this.secretRef = secretRef;
  }
}

export class ReservedEnvRefError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(`a launch environment reference may not set ${variable}`);
    this.variable = variable;
  }
}

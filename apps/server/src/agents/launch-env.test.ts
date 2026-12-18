import { expect, test } from "vite-plus/test";
import {
  applyLaunchEnv,
  MissingEnvRefError,
  MissingSecretRefError,
  ReservedEnvRefError,
  resolveLaunchEnv,
} from "./launch-env.ts";
import type { SecretReader } from "../secrets/secret-store.ts";

function store(values: Record<string, string>): SecretReader {
  return {
    get: (name) => values[name],
    sha256: () => undefined,
  };
}

const HOME = "/home/tester";

function missingSecret(): MissingSecretRefError {
  try {
    resolveLaunchEnv([{ targetName: "TOKEN", secretRef: "gone" }], {}, store({}), "profile", HOME);
  } catch (error) {
    if (error instanceof MissingSecretRefError) return error;
    throw error;
  }
  throw new Error("expected a missing secret");
}

test("fromEnv and secretRef entries both resolve, expand native roots, and collect sensitive values", () => {
  const entries = [
    { targetName: "PLAIN", fromEnv: "SOURCE_PLAIN" },
    { targetName: "TOKEN", secretRef: "work-token" },
    { targetName: "CLAUDE_CONFIG_DIR", fromEnv: "SOURCE_ROOT" },
    { targetName: "CODEX_HOME", secretRef: "codex-root" },
    { targetName: "PI_CODING_AGENT_DIR", fromEnv: "PI_ROOT" },
    { targetName: "GEMINI_HOME", fromEnv: "GEMINI_ROOT" },
  ] as const;

  const resolved = resolveLaunchEnv(
    entries,
    {
      SOURCE_PLAIN: "plain-value",
      SOURCE_ROOT: "~/claude",
      PI_ROOT: "~/pi",
      GEMINI_ROOT: "~/gemini-work",
    },
    store({ "work-token": "secret-value", "codex-root": "~" }),
    "profile",
    HOME,
  );

  expect(resolved.env).toEqual({
    PLAIN: "plain-value",
    TOKEN: "secret-value",
    CLAUDE_CONFIG_DIR: `${HOME}/claude`,
    CODEX_HOME: HOME,
    PI_CODING_AGENT_DIR: `${HOME}/pi`,
    GEMINI_HOME: `${HOME}/gemini-work`,
  });
  expect(resolved.sensitiveValues).toEqual([
    "plain-value",
    "secret-value",
    `${HOME}/claude`,
    HOME,
    `${HOME}/pi`,
    `${HOME}/gemini-work`,
  ]);
});

test("an empty resolved value is not added to the redaction list", () => {
  const resolved = resolveLaunchEnv(
    [{ targetName: "EMPTY", secretRef: "empty" }],
    {},
    store({ empty: "" }),
    null,
    HOME,
  );

  expect(resolved.env).toEqual({ EMPTY: "" });
  expect(resolved.sensitiveValues).toEqual([]);
});

test("a missing secret fails with its name and profile, never with a value or an ambient fallback", () => {
  expect(() =>
    resolveLaunchEnv(
      [{ targetName: "TOKEN", secretRef: "gone" }],
      { TOKEN: "ambient" },
      store({}),
      "profile",
      HOME,
    ),
  ).toThrow(MissingSecretRefError);

  const error = missingSecret();
  expect(error.secretRef).toBe("gone");
  expect(error.profileId).toBe("profile");
  expect(error.message).toBe("the server has no stored secret gone for profile profile");
  expect(error.message).not.toContain("ambient");
});

test("a missing fromEnv variable keeps its own error and does not read the store", () => {
  expect(() =>
    resolveLaunchEnv(
      [{ targetName: "TOKEN", fromEnv: "TOKEN" }],
      {},
      store({ TOKEN: "stored" }),
      null,
      HOME,
    ),
  ).toThrow(MissingEnvRefError);
});

test("a reserved target name is refused for either source", () => {
  expect(() =>
    resolveLaunchEnv(
      [{ targetName: "PATH", fromEnv: "SAFE" }],
      { SAFE: "/bin" },
      store({}),
      null,
      HOME,
    ),
  ).toThrow(ReservedEnvRefError);
  expect(() =>
    resolveLaunchEnv(
      [{ targetName: "CORRAL_TOKEN", secretRef: "token" }],
      {},
      store({ token: "x" }),
      null,
      HOME,
    ),
  ).toThrow(ReservedEnvRefError);
});

test("applyLaunchEnv lays the resolved entries over the source without mutating it", () => {
  const source = { KEEP: "kept", OVERRIDE: "old" };
  const resolved = resolveLaunchEnv(
    [{ targetName: "OVERRIDE", secretRef: "token" }],
    source,
    store({ token: "new" }),
    null,
    HOME,
  );

  const applied = applyLaunchEnv(source, resolved);

  expect(applied.env).toEqual({ KEEP: "kept", OVERRIDE: "new" });
  expect(applied.sensitiveValues).toEqual(["new"]);
  expect(source).toEqual({ KEEP: "kept", OVERRIDE: "old" });
});

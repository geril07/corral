import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { SecretReader } from "../secrets/secret-store.ts";
import { runNaming, type NamingRunRequest } from "./naming-run.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "corral-naming-secret-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function store(values: Record<string, string>): SecretReader {
  return {
    get: (name) => values[name],
    sha256: () => undefined,
  };
}

async function probe(name: string, expression: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\nprintf '%s' "${expression}"\n`);
  await chmod(path, 0o755);
  return path;
}

function request(overrides: Partial<NamingRunRequest>): NamingRunRequest {
  return {
    launch: { kind: "pi", model: null, provider: null },
    command: "",
    env: [],
    profileId: null,
    secrets: store({}),
    home: "/home/tester",
    timeoutMs: 5_000,
    prompt: "name it",
    ...overrides,
  };
}

test("a naming run reads its secretRef from the store, never from ambient env", async () => {
  const command = await probe("secret-probe", "$NAMED_TOKEN");
  vi.stubEnv("NAMED_TOKEN", "ambient");

  const run = await runNaming(
    request({
      command,
      env: [{ targetName: "NAMED_TOKEN", secretRef: "token" }],
      secrets: store({ token: "stored-value" }),
    }),
  );

  expect(run).toEqual({ ok: true, stdout: "stored-value" });
});

test("a native root from the store expands the source's home", async () => {
  const command = await probe("root-probe", "$PI_CODING_AGENT_DIR");

  const run = await runNaming(
    request({
      command,
      env: [{ targetName: "PI_CODING_AGENT_DIR", secretRef: "pi-root" }],
      secrets: store({ "pi-root": "~/pi" }),
      home: "/home/tester",
    }),
  );

  expect(run).toEqual({ ok: true, stdout: "/home/tester/pi" });
});

test("a missing stored secret fails the run with its name and no ambient fallback", async () => {
  const command = await probe("missing-probe", "$NAMED_TOKEN");
  vi.stubEnv("NAMED_TOKEN", "ambient");

  const run = await runNaming(
    request({
      command,
      env: [{ targetName: "NAMED_TOKEN", secretRef: "gone" }],
      profileId: "profile",
    }),
  );

  expect(run).toEqual({
    ok: false,
    reason: "the server has no stored secret gone for profile profile",
  });
});

test("a spawn failure's reason is redacted against the resolved secret values", async () => {
  const secret = "redact-me-1234";
  const command = await probe(`${secret}-broken`, "");
  // An executable with a missing interpreter fails at spawn, and the error text carries the path.
  await writeFile(command, "#!/nonexistent/corral-interpreter\n");
  await chmod(command, 0o755);

  const run = await runNaming(
    request({
      command,
      env: [{ targetName: "NAMED_TOKEN", secretRef: "token" }],
      secrets: store({ token: secret }),
    }),
  );

  expect(run.ok).toBe(false);
  if (run.ok) return;
  expect(run.reason).toContain("[redacted]");
  expect(run.reason).not.toContain(secret);
});

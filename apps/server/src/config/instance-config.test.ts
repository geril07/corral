import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import type { SecretReader } from "../secrets/secret-store.ts";
import { parseConfigFile } from "./config-file.ts";
import { watchConfigFile } from "./config-watcher.ts";

function store(values: Record<string, string>): SecretReader {
  return {
    get: (name) => values[name],
    sha256: (name) => (values[name] === undefined ? undefined : `digest:${values[name]}`),
  };
}

const config = () =>
  JSON.stringify({
    agents: { pi: { command: "/default/pi" } },
    profiles: {
      one: {
        name: "First",
        agent: "pi",
        command: "/one/pi",
        args: ["--verbose"],
        env: [
          { targetName: "TOKEN", secretRef: "first" },
          { targetName: "PI_CODING_AGENT_DIR", secretRef: "root" },
          { targetName: "OTHER", fromEnv: "SOURCE" },
        ],
      },
      two: {
        name: "Second",
        agent: "pi",
        args: ["--quiet"],
        enabled: false,
        env: [
          { targetName: "TOKEN", secretRef: "second" },
          { targetName: "GEMINI_HOME", fromEnv: "ROOT" },
          { targetName: "PLAIN", fromEnv: "PLAIN" },
        ],
      },
    },
  });

const descriptor = (value: unknown, secrets?: SecretReader) =>
  parseConfigFile(JSON.stringify(value), "/data", undefined, [], secrets).profiles[0]!;

test("private instances resolve separately and edits update the public revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "instance-config-"));
  const file = join(dir, "settings.json");
  const values: Record<string, string> = {
    first: "first-secret",
    second: "second-secret",
    root: "~/one",
  };
  const secrets = store(values);
  writeFileSync(file, config());
  const watcher = watchConfigFile(file, { dataDir: dir, secrets });
  const controller = new AbortController();
  const updates = watcher.watch(controller.signal);
  try {
    const initial = (await updates.next()).value!;
    expect(initial.problems).toEqual([]);
    expect(JSON.stringify(initial)).not.toContain("first-secret");
    expect(JSON.stringify(initial)).not.toContain("second-secret");
    expect(initial.profiles[1]?.enabled).toBe(false);
    const source = {
      SOURCE: "reference",
      ROOT: "~/gemini",
      PLAIN: "~/unchanged",
    };
    expect(watcher.resolveInstance("one", source, "/server-home")).toMatchObject({
      command: "/one/pi",
      args: ["--verbose"],
      env: { TOKEN: "first-secret", OTHER: "reference", PI_CODING_AGENT_DIR: "/server-home/one" },
    });
    expect(watcher.resolveInstance("two", source, "/server-home")).toMatchObject({
      command: "/default/pi",
      args: ["--quiet"],
      enabled: false,
      env: { TOKEN: "second-secret", GEMINI_HOME: "/server-home/gemini", PLAIN: "~/unchanged" },
    });
    expect(source.PLAIN).toBe("~/unchanged");
    expect(() => watcher.resolveInstance("one", {}, "/server-home")).toThrow("SOURCE");
    const next = updates.next();
    values["first"] = "changed-secret";
    writeFileSync(file, config());
    const changed = (await next).value!;
    expect(changed.profiles[0]?.revision).not.toBe(initial.profiles[0]?.revision);
    expect(JSON.stringify(changed)).not.toContain("changed-secret");
    expect(watcher.resolveInstance("one", source, "/server-home")?.env.TOKEN).toBe(
      "changed-secret",
    );
  } finally {
    controller.abort();
    await updates.return(undefined);
    watcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("instance identity survives renames and revisions cover each new field", () => {
  const base = { name: "First", agent: "pi" };
  const original = descriptor({ profiles: { stable: base } });
  const renamed = descriptor({ profiles: { stable: { ...base, name: "Renamed" } } });
  expect(renamed.id).toBe(original.id);
  for (const extra of [
    { command: "/opt/pi" },
    { args: ["--verbose"] },
    { enabled: false },
    { accentColor: "#3b82f6" },
    { env: [{ targetName: "TOKEN", fromEnv: "SOURCE" }] },
  ])
    expect(descriptor({ profiles: { stable: { ...base, ...extra } } }).revision).not.toBe(
      original.revision,
    );
});

test("shared agentEnv and per-agent settings merge in precedence order", () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-shared-env-"));
  const file = join(dir, "settings.json");
  const secrets = store({ shared: "s-val", agent: "a-val", profile: "p-val" });
  writeFileSync(
    file,
    JSON.stringify({
      agentEnv: [
        { targetName: "SHARED_ONLY", secretRef: "shared" },
        { targetName: "OVERRIDE_ME", secretRef: "shared" },
      ],
      agents: {
        claude: {
          displayName: "Work Claude",
          accentColor: "#3B82F6",
          args: ["--chrome"],
          env: [{ targetName: "OVERRIDE_ME", secretRef: "agent" }],
        },
      },
      profiles: {
        custom: {
          name: "Custom",
          agent: "claude",
          accentColor: "#10b981",
          env: [{ targetName: "OVERRIDE_ME", secretRef: "profile" }],
        },
      },
    }),
  );
  const watcher = watchConfigFile(file, { dataDir: dir, secrets });
  try {
    const state = watcher.state();
    expect(state.problems).toEqual([]);
    expect(state.config.agents.claude.displayName.value).toBe("Work Claude");
    expect(state.config.agents.claude.accentColor.value).toBe("#3b82f6");
    expect(state.config.agents.claude.args.value).toEqual(["--chrome"]);
    expect(state.profiles[0]?.accentColor).toBe("#10b981");

    const resolvedAgent = watcher.resolveAgent?.("claude", {}, "/server-home");
    expect(resolvedAgent).toMatchObject({
      args: ["--chrome"],
      env: { SHARED_ONLY: "s-val", OVERRIDE_ME: "a-val" },
    });

    const resolvedProfile = watcher.resolveInstance("custom", {}, "/server-home");
    expect(resolvedProfile).toMatchObject({
      env: { SHARED_ONLY: "s-val", OVERRIDE_ME: "p-val" },
    });
  } finally {
    watcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid literal sources and malformed JSON never enter public diagnostics", () => {
  const secret = "secret-never-public";
  const literal = parseConfigFile(
    JSON.stringify({
      profiles: {
        p: {
          name: "P",
          agent: "pi",
          env: [{ targetName: "TOKEN", fromEnv: "SERVER", value: secret }],
        },
      },
    }),
    "/data",
  );
  expect(literal.profiles).toEqual([]);
  expect(literal.problems.length).toBeGreaterThan(0);
  expect(JSON.stringify(literal.problems)).not.toContain(secret);

  const invalid = parseConfigFile(`{"profiles": {"p": {"env": [{"value": "${secret}"`, "/data");
  expect(invalid.problems).toEqual([{ severity: "error", path: "", message: "invalid JSON" }]);
  expect(JSON.stringify(invalid.problems)).not.toContain(secret);
});

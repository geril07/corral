import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { OpenCodeTuiIdentity } from "./opencode-tui-identity.ts";

let root: string;
let configDir: string;
let dataDir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "corral-tui-identity-"));
  configDir = join(root, "config");
  dataDir = join(root, "data");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeConfig(plugins: unknown[]): Promise<string> {
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "cli.json"),
    JSON.stringify({ keybinds: { "session.list": "ctrl+g" }, plugins }),
  );
  return join(configDir, "cli.json");
}

test("the overlay re-emits every configured plugin entry and leaves the file byte-for-byte alone", async () => {
  const file = await writeConfig([{ package: "/opt/plugins/one" }, "/opt/plugins/two"]);
  const before = await readFile(file, "utf8");
  const integration = OpenCodeTuiIdentity.install(dataDir);

  const launch = integration.launch({ OPENCODE_CONFIG_DIR: configDir });

  expect(launch).toBeDefined();
  const overlay = JSON.parse(launch!.env["OPENCODE_CLI_CONFIG_CONTENT"]!);
  expect(overlay.plugins).toEqual([
    { package: "/opt/plugins/one" },
    "/opt/plugins/two",
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
  expect(await readFile(file, "utf8")).toBe(before);
});

test("an inline CLI config is preserved instead of replaced", () => {
  const integration = OpenCodeTuiIdentity.install(dataDir);
  const launch = integration.launch({
    OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({
      keybinds: { "session.list": "ctrl+g" },
      plugins: ["/opt/plugins/one"],
    }),
  });

  const overlay = JSON.parse(launch!.env["OPENCODE_CLI_CONFIG_CONTENT"]!);
  expect(overlay.keybinds).toEqual({ "session.list": "ctrl+g" });
  expect(overlay.plugins).toEqual([
    "/opt/plugins/one",
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
});

test("JSONC with comments and trailing commas is parsed like the native loader", async () => {
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "cli.json"),
    `{
      // a comment the native loader accepts
      "plugins": ["/opt/plugins/jsonc",],
    }`,
  );
  const integration = OpenCodeTuiIdentity.install(dataDir);

  const overlay = JSON.parse(
    integration.launch({ OPENCODE_CONFIG_DIR: configDir })!.env["OPENCODE_CLI_CONFIG_CONTENT"]!,
  );
  expect(overlay.plugins).toEqual([
    "/opt/plugins/jsonc",
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
});

test("an inline config without plugins keeps the file's effective plugins", async () => {
  await writeConfig([{ package: "/opt/plugins/file" }]);
  const integration = OpenCodeTuiIdentity.install(dataDir);
  const launch = integration.launch({
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({ keybinds: { "session.list": "ctrl+g" } }),
  });

  const overlay = JSON.parse(launch!.env["OPENCODE_CLI_CONFIG_CONTENT"]!);
  expect(overlay.keybinds).toEqual({ "session.list": "ctrl+g" });
  expect(overlay.plugins).toEqual([
    { package: "/opt/plugins/file" },
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
});

test("an inline plugin array replaces the file's array under native precedence", async () => {
  await writeConfig(["/opt/plugins/file"]);
  const integration = OpenCodeTuiIdentity.install(dataDir);
  const launch = integration.launch({
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({ plugins: ["/opt/plugins/inline"] }),
  });

  const overlay = JSON.parse(launch!.env["OPENCODE_CLI_CONFIG_CONTENT"]!);
  expect(overlay.plugins).toEqual([
    "/opt/plugins/inline",
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
});

test("an inline plugin array does not need a readable file config", async () => {
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "cli.json"), "{ not json");
  const integration = OpenCodeTuiIdentity.install(dataDir);
  const launch = integration.launch({
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({ plugins: ["/opt/plugins/inline"] }),
  });

  const overlay = JSON.parse(launch!.env["OPENCODE_CLI_CONFIG_CONTENT"]!);
  expect(overlay.plugins).toEqual([
    "/opt/plugins/inline",
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
});

test("a legacy tui.json plugin list is re-emitted while cli.json is absent", async () => {
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "tui.json"),
    JSON.stringify({
      plugin: ["/opt/plugins/legacy", ["/opt/plugins/options", { marker: "kept" }]],
      plugin_enabled: { foo: true, bar: false },
    }),
  );
  const integration = OpenCodeTuiIdentity.install(dataDir);

  const overlay = JSON.parse(
    integration.launch({ OPENCODE_CONFIG_DIR: configDir })!.env["OPENCODE_CLI_CONFIG_CONTENT"]!,
  );
  expect(overlay.plugins).toEqual([
    "/opt/plugins/legacy",
    { package: "/opt/plugins/options", options: { marker: "kept" } },
    "foo",
    "-bar",
    { package: join(dataDir, "agent-integrations", "opencode", "corral-tui-identity") },
  ]);
});

test("a config this build cannot re-emit safely is left alone, so identity stays unknown", async () => {
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "cli.json"), '{ "plugins": [');
  const integration = OpenCodeTuiIdentity.install(dataDir);

  expect(integration.launch({ OPENCODE_CONFIG_DIR: configDir })).toBeUndefined();
});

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

test("a config this build cannot re-emit safely is left alone, so identity stays unknown", async () => {
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "cli.json"), '{ "plugins": [{ "package": "x" }], // comment }');
  const integration = OpenCodeTuiIdentity.install(dataDir);

  expect(integration.launch({ OPENCODE_CONFIG_DIR: configDir })).toBeUndefined();
});

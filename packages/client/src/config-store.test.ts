import { EMPTY_CONFIG_REVISION, defaultClientConfig } from "@corral/protocol/config";
import {
  DEFAULT_BINDINGS,
  DEFAULT_DIRECT_BINDINGS,
  DEFAULT_PREFIX,
  resolveKeymap,
} from "./resolve-keymap.ts";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { eventually, useServer } from "../test/server-fixture.ts";
import { createConfigStore } from "./config-store.ts";

const server = useServer();
const configDir = () => process.env["CORRAL_CONFIG_DIR"] ?? "";
const configFile = () => join(configDir(), "settings.json");

async function writeConfig(value: unknown) {
  await mkdir(configDir(), { recursive: true });
  await writeFile(configFile(), JSON.stringify(value));
}

const defaults = (dataDir: string) => defaultClientConfig(dataDir);
const defaultKeymap = (dataDir: string) =>
  resolveKeymap(defaults(dataDir).keys, { host: "browser" });

test("starts with the defaults, before the server has sent the config and without a file", async () => {
  const client = server.connect();
  expect(client.config.getSnapshot()).toEqual({
    loaded: false,
    path: "",
    exists: false,
    revision: "",
    config: defaultClientConfig(""),
    keymap: resolveKeymap(defaultClientConfig("").keys, { host: "browser" }),
    profiles: [],
    agents: [],
    problems: [],
  });

  await eventually(() => expect(client.config.getSnapshot().loaded).toBe(true));
  expect(client.config.getSnapshot()).toEqual({
    loaded: true,
    path: configFile(),
    exists: false,
    revision: EMPTY_CONFIG_REVISION,
    config: defaults(server.dataDir),
    keymap: defaultKeymap(server.dataDir),
    profiles: [],
    agents: expect.any(Array),
    problems: [],
  });
  // Every agent comes with the host's answer: whether the command is executable and whether
  // this build can show it as chat.
  expect(client.config.getSnapshot().agents.map((agent) => agent.kind)).toEqual([
    "claude",
    "codex",
    "pi",
    "opencode",
    "antigravity",
  ]);
});

test("a written settings.json changes the store and its revision", async () => {
  const client = await server.connected();
  await eventually(() => expect(client.config.getSnapshot().loaded).toBe(true));

  await writeConfig({
    keys: {
      prefix: "ctrl+b",
      bindings: { "new-terminal": "a", "new-task": null },
    },
  });

  await eventually(() => {
    const state = client.config.getSnapshot();
    expect(state.config.keys.prefix).toBe("ctrl+b");
    expect(state.keymap.prefix).toBe("ctrl+b");
    expect(state.keymap.bindings["new-terminal"]).toBe("a");
    expect(state.keymap.bindings["new-task"]).toBeNull();
    expect(state.exists).toBe(true);
    expect(state.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(state.problems).toEqual([]);
  });
});

test("server and client problems arrive together, with the client's defaults kept", async () => {
  const client = await server.connected();
  await eventually(() => expect(client.config.getSnapshot().loaded).toBe(true));

  await writeConfig({
    keys: { bindings: { "new-terminal": "hyper+q" } },
    snooze: { presets: ["not a wake time"] },
  });

  await eventually(() => {
    const state = client.config.getSnapshot();
    expect(state.keymap.bindings["new-terminal"]).toBe(DEFAULT_BINDINGS["new-terminal"]);
    expect(state.problems).toEqual([
      {
        severity: "error",
        path: "snooze.presets.0",
        message: expect.stringContaining("is not a wake time"),
      },
      {
        severity: "error",
        path: "keys.bindings.new-terminal",
        message: 'unknown modifier "hyper" in "hyper+q"',
      },
    ]);
  });
});

test("browser-owned warnings depend on the client host", async () => {
  const client = await server.connected();
  const desktop = createConfigStore(client.connection, { host: "desktop" });
  const touch = createConfigStore(client.connection, { host: "touch" });
  try {
    await eventually(() => expect(client.config.getSnapshot().loaded).toBe(true));
    await writeConfig({
      keys: {
        bindings: { "new-terminal": "ctrl+w" },
        direct: { "new-task": "mod+n" },
      },
    });

    const keysAt = (host: "browser" | "desktop" | "touch") => {
      const store = host === "browser" ? client.config : host === "desktop" ? desktop : touch;
      return store
        .getSnapshot()
        .problems.filter((problem) => problem.path.startsWith("keys."))
        .map(({ severity, path }) => `${severity} ${path}`)
        .toSorted();
    };

    await eventually(() => {
      expect(keysAt("browser")).toEqual([
        "warning keys.bindings.new-terminal",
        "warning keys.direct.new-task",
      ]);
      expect(keysAt("desktop")).toEqual([]);
      expect(keysAt("touch")).toEqual([]);
    });

    // A broken entry is still an error everywhere: only the browser-owned warning is host-specific.
    await writeConfig({
      keys: {
        bindings: { "new-terminal": "hyper+q" },
        direct: { "new-task": "mod+n" },
      },
    });
    await eventually(() => {
      expect(keysAt("browser")).toEqual([
        "error keys.bindings.new-terminal",
        "warning keys.direct.new-task",
      ]);
      expect(keysAt("desktop")).toEqual(["error keys.bindings.new-terminal"]);
      expect(keysAt("touch")).toEqual(["error keys.bindings.new-terminal"]);
    });
  } finally {
    desktop.close();
    touch.close();
  }
});

test("deleting the file goes back to the defaults", async () => {
  const client = await server.connected();
  await eventually(() => expect(client.config.getSnapshot().loaded).toBe(true));
  await writeConfig({ keys: { prefix: "ctrl+b" } });
  await eventually(() => expect(client.config.getSnapshot().keymap.prefix).toBe("ctrl+b"));

  await rm(configFile());

  await eventually(() => {
    const state = client.config.getSnapshot();
    expect(state.config).toEqual(defaults(server.dataDir));
    expect(state.keymap.prefix).toBe(DEFAULT_PREFIX);
    expect(state.keymap.bindings).toEqual(DEFAULT_BINDINGS);
    expect(state.keymap.direct).toEqual(DEFAULT_DIRECT_BINDINGS);
    expect(state.exists).toBe(false);
    expect(state.revision).toBe(EMPTY_CONFIG_REVISION);
    expect(state.problems).toEqual([]);
  });
});

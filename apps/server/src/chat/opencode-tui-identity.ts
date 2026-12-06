import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A plugin directory OpenCode resolves through its package.json `exports["./tui"]`. */
const PACKAGE = { name: "corral-tui-identity" };
const PACKAGE_JSON = `${JSON.stringify(
  { ...PACKAGE, private: true, type: "module", exports: { "./tui": "./tui.js" } },
  null,
  2,
)}\n`;
const PLUGIN_SOURCE = new URL("./opencode-tui-identity-plugin/tui.js", import.meta.url);

/**
 * Injects a TUI-side plugin that reports this launch's active OpenCode route.
 *
 * `OPENCODE_CLI_CONFIG_CONTENT` **replaces** the CLI config's `plugins` array (measured on 2.4.2):
 * sending only Corral's entry silently dropped a pre-existing plugin. The overlay therefore
 * re-emits every entry from the user's own CLI config, or from an inline value already in the
 * launch environment, and never writes the user's file. That the plugin loads is a property of the
 * real CLI; Corral's fake-agent tests only prove the environment it receives.
 */
export class OpenCodeTuiIdentity {
  readonly #pluginDir: string | undefined;

  static install(dataDir: string): OpenCodeTuiIdentity {
    const directory = join(dataDir, "agent-integrations", "opencode", "corral-tui-identity");
    try {
      installFile(directory, "package.json", PACKAGE_JSON);
      installFile(directory, "tui.js", readFileSync(PLUGIN_SOURCE, "utf8"));
      return new OpenCodeTuiIdentity(directory);
    } catch (error) {
      console.error(`corral-server: could not install the OpenCode TUI identity plugin`, error);
      return new OpenCodeTuiIdentity(undefined);
    }
  }

  constructor(pluginDir: string | undefined) {
    this.#pluginDir = pluginDir;
  }

  /**
   * The environment overlay, or undefined when the plugin is unavailable or the effective config
   * cannot be re-emitted without risking its plugin list. A missing identity signal is handled as
   * unknown by the chat view, which is safer than launching with part of the user's config lost.
   */
  launch(env: Record<string, string>): { env: Record<string, string> } | undefined {
    if (this.#pluginDir === undefined) return undefined;
    const config = cliConfig(env);
    if (config === undefined) return undefined;
    const entry = { package: this.#pluginDir };
    if (config.plugins.some((plugin) => pluginEntry(plugin) === this.#pluginDir)) return undefined;
    const overlay = { ...config.content, plugins: [...config.plugins, entry] };
    return { env: { OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify(overlay) } };
  }
}

function installFile(directory: string, name: string, source: string): void {
  const target = join(directory, name);
  try {
    if (readFileSync(target, "utf8") === source) return;
  } catch {
    // Missing or unreadable: the write below makes it current.
  }
  mkdirSync(directory, { recursive: true });
  const staging = `${target}.${process.pid}`;
  writeFileSync(staging, source);
  renameSync(staging, target);
}

/** The effective CLI config and its plugin entries, or undefined when either cannot be trusted. */
function cliConfig(
  env: Record<string, string>,
): { content: Record<string, unknown>; plugins: unknown[] } | undefined {
  const inline = env["OPENCODE_CLI_CONFIG_CONTENT"];
  if (inline !== undefined && inline !== "") {
    const parsed = parseConfig(inline);
    return parsed === undefined ? undefined : withPlugins(parsed);
  }
  const configDir =
    env["OPENCODE_CONFIG_DIR"] ??
    (env["XDG_CONFIG_HOME"] === undefined
      ? join(env["HOME"] ?? homedir(), ".config", "opencode")
      : join(env["XDG_CONFIG_HOME"], "opencode"));
  const file = join(configDir, "cli.json");
  if (!existsSync(file)) return { content: {}, plugins: [] };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseConfig(text);
  return parsed === undefined ? undefined : withPlugins(parsed);
}

/**
 * `cli.json` is JSONC, but a conservative parse is intentional: a comment this parser does not
 * understand makes identity unknown for that launch, while a wrong guess could erase a plugin.
 */
function parseConfig(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withPlugins(
  content: Record<string, unknown>,
): { content: Record<string, unknown>; plugins: unknown[] } | undefined {
  const plugins = content["plugins"];
  if (plugins === undefined) return { content, plugins: [] };
  return Array.isArray(plugins) ? { content, plugins: [...plugins] } : undefined;
}

function pluginEntry(value: unknown): string | undefined {
  if (typeof value === "string") return value.startsWith("-") ? undefined : value;
  if (typeof value !== "object" || value === null) return undefined;
  const target = Reflect.get(value, "package");
  return typeof target === "string" ? target : undefined;
}

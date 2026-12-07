import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";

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
 * re-emits the effective array: the inline array when it has one, else the file's array, including
 * the legacy `tui.json` migration the native loader performs when `cli.json` is absent. It spreads
 * the existing inline settings and never writes the user's file. Project-discovered plugins are a
 * separate native mechanism and are not re-emitted.
 *
 * The native loader parses JSONC with trailing commas; this overlay uses the same parser, because
 * a stricter JSON.parse would turn a valid config into an identity-unknown launch. If the
 * effective array cannot be established, injection is disabled rather than risking a plugin loss.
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
  launch(
    env: Record<string, string>,
    cwd = process.cwd(),
  ): { env: Record<string, string> } | undefined {
    if (this.#pluginDir === undefined) return undefined;
    const config = effectiveConfig(env, cwd);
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

interface EffectiveConfig {
  content: Record<string, unknown>;
  plugins: unknown[];
}

/** The effective inline settings and plugin array under the native loader's precedence. */
function effectiveConfig(env: Record<string, string>, cwd: string): EffectiveConfig | undefined {
  const inline = env["OPENCODE_CLI_CONFIG_CONTENT"];
  const inlineConfig = inline === undefined || inline === "" ? undefined : parseConfig(inline);
  if (inline !== undefined && inline !== "" && inlineConfig === undefined) return undefined;

  if (inlineConfig !== undefined && inlineConfig["plugins"] !== undefined) {
    const plugins = inlineConfig["plugins"];
    return Array.isArray(plugins) && validPlugins(plugins)
      ? { content: inlineConfig, plugins: [...plugins] }
      : undefined;
  }

  const filePlugins = filePluginArray(env, cwd);
  if (filePlugins === undefined) return undefined;
  return inlineConfig === undefined
    ? { content: {}, plugins: filePlugins }
    : { content: inlineConfig, plugins: filePlugins };
}

/** The plugin array the native file loader would use, including its `tui.json` fallback. */
function filePluginArray(env: Record<string, string>, cwd: string): unknown[] | undefined {
  const configured = env["OPENCODE_CONFIG_DIR"];
  const directory =
    configured === undefined
      ? env["XDG_CONFIG_HOME"] === undefined
        ? join(env["HOME"] ?? homedir(), ".config", "opencode")
        : join(env["XDG_CONFIG_HOME"], "opencode")
      : resolve(cwd, configured);
  const cli = join(directory, "cli.json");
  if (existsSync(cli)) {
    const config = readConfig(cli);
    if (config === undefined) return undefined;
    const plugins = config["plugins"];
    if (plugins === undefined) return [];
    return Array.isArray(plugins) && validPlugins(plugins) ? [...plugins] : undefined;
  }
  const legacy = join(directory, "tui.json");
  if (!existsSync(legacy)) return [];
  const config = readConfig(legacy);
  return config === undefined ? undefined : legacyPlugins(config);
}

/** The plugin shapes the native schema accepts: a package string or `{ package, options }`. */
function validPlugins(plugins: readonly unknown[]): boolean {
  return plugins.every(
    (plugin) =>
      typeof plugin === "string" ||
      (typeof plugin === "object" &&
        plugin !== null &&
        !Array.isArray(plugin) &&
        typeof (plugin as Record<string, unknown>)["package"] === "string"),
  );
}

function readConfig(path: string): Record<string, unknown> | undefined {
  try {
    return parseConfig(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function parseConfig(text: string): Record<string, unknown> | undefined {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  return errors.length === 0 && isRecord(value) ? value : undefined;
}

/**
 * The native migration turns `tui.json`'s `plugin` specs and `plugin_enabled` map into the cli
 * `plugins` array. Reproducing that here keeps a legacy config's plugins when `cli.json` is still
 * absent; a shape this cannot read disables injection instead of guessing.
 */
function legacyPlugins(config: Record<string, unknown>): unknown[] | undefined {
  const specs = config["plugin"];
  const enabled = config["plugin_enabled"];
  if (specs !== undefined && !Array.isArray(specs)) return undefined;
  if (enabled !== undefined && !isRecord(enabled)) return undefined;
  const plugins: unknown[] = [];
  for (const spec of specs ?? []) {
    if (typeof spec === "string") {
      plugins.push(spec);
      continue;
    }
    if (!Array.isArray(spec) || typeof spec[0] !== "string" || !isRecord(spec[1])) return undefined;
    plugins.push({ package: spec[0], options: spec[1] });
  }
  for (const [id, on] of Object.entries(enabled ?? {})) {
    if (typeof on !== "boolean") return undefined;
    plugins.push(on ? id : `-${id}`);
  }
  return plugins;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pluginEntry(value: unknown): string | undefined {
  if (typeof value === "string") return value.startsWith("-") ? undefined : value;
  if (!isRecord(value)) return undefined;
  const target = value["package"];
  return typeof target === "string" ? target : undefined;
}

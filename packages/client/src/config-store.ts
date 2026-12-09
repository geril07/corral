import {
  defaultClientConfig,
  type AgentAvailability,
  type ClientConfig,
  type ConfigProblem,
  type ConfigState,
  type LaunchProfile,
} from "@corral/protocol/config";
import { resolveKeymap, type KeymapHostKind, type ResolvedKeymap } from "./resolve-keymap.ts";
import type { RpcConnection } from "./rpc-connection.ts";
import { createWatchStore, type WatchStore } from "./watch-store.ts";

export interface ConfigSnapshot {
  /** False until the server has sent the config once; the defaults apply until then. */
  loaded: boolean;
  /** Absolute path of the file the server reads. */
  path: string;
  /** Whether the file exists; false until the first state and when the file is missing. */
  exists: boolean;
  /** SHA-256 of the raw file bytes; empty until the first state. */
  revision: string;
  config: ClientConfig;
  /** The config's raw key overrides resolved against the client's defaults, for this host. */
  keymap: ResolvedKeymap;
  /** Valid profiles only; an invalid profile is dropped whole and reported in `problems`. */
  profiles: readonly LaunchProfile[];
  /** What the server host has for each agent: found on the machine, and a chat driver or not. */
  agents: readonly AgentAvailability[];
  /** The server's problems and the client's keymap problems, in that order. */
  problems: readonly ConfigProblem[];
}

export type ConfigStore = WatchStore<ConfigSnapshot>;

export interface ConfigStoreOptions {
  /** Which client resolves browser-owned warnings; a browser when the host is unknown. */
  host?: KeymapHostKind | undefined;
}

/** Follows `config.watch`: the state now and after every change of the file on disk. */
export function createConfigStore(
  connection: RpcConnection,
  options: ConfigStoreOptions = {},
): ConfigStore {
  const host = options.host ?? "browser";
  // The data dir is only known to the server; nothing renders these values before `loaded`.
  const defaultConfig = defaultClientConfig("");
  const defaultKeymap = resolveKeymap(defaultConfig.keys, { host });
  const initial: ConfigSnapshot = {
    loaded: false,
    path: "",
    exists: false,
    revision: "",
    config: defaultConfig,
    keymap: defaultKeymap,
    profiles: [],
    agents: [],
    problems: defaultKeymap.problems,
  };
  return createWatchStore<ConfigState, ConfigSnapshot>(connection, {
    name: "config.watch",
    label: "config",
    initial,
    watch: async (rpc) => {
      const states = await rpc.api.config.watch();
      // The watch yields states, not lists; the store follows one item at a time.
      return (async function* () {
        for await (const state of states) yield [state];
      })();
    },
    toSnapshot: ([state]) => {
      if (!state) return initial;
      const keymap = resolveKeymap(state.config.keys, { host });
      return {
        loaded: true,
        path: state.path,
        exists: state.exists,
        revision: state.revision,
        config: state.config,
        keymap,
        profiles: state.profiles,
        agents: state.agents,
        problems: [...state.problems, ...keymap.problems],
      };
    },
  });
}

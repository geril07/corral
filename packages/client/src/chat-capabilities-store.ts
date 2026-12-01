import type { ChatDriverCapabilities } from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/rpc";
import type { ConnectionState } from "./connection-state.ts";
import { Store, type ReadableStore } from "./store.ts";

/**
 * What this server build can show as chat, and what each agent's driver declared it can do
 * (protocol 10): a build fact, not a session's state.
 */
export interface ChatCapabilitiesSnapshot {
  /** False until this server has answered; until then nothing may claim a driver exists. */
  loaded: boolean;
  /**
   * The latest question failed. Distinct from `loaded: false` on its own, which is also the
   * "not asked yet" state: only a failure offers Retry, and an earlier answer stays authoritative
   * while this is true so a reconnect or a refused retry does not erase confirmed knowledge.
   */
  failed: boolean;
  drivers: readonly ChatDriverCapabilities[];
}

export interface ChatCapabilitiesStore extends ReadableStore<ChatCapabilitiesSnapshot> {
  /** Asks again after a failure; coalesced with a question already in flight. */
  retry(): void;
  close(): void;
}

/**
 * What the store needs from the client's connection: the socket state it follows and the one call.
 * `CorralClient` builds it from the RPC connection; a test can answer without a server.
 */
export interface ChatCapabilitiesSource {
  readonly state: ReadableStore<ConnectionState>;
  capabilities(): Promise<{ drivers: ChatDriverCapabilities[] }>;
}

/** The declared capabilities of one agent's driver, or `undefined` when this build has none. */
export function chatDriverFor(
  drivers: readonly ChatDriverCapabilities[],
  kind: AgentKind,
): ChatDriverCapabilities | undefined {
  return drivers.find((driver) => driver.kind === kind);
}

/**
 * Asks `chat.capabilities` once per connection: the list is a build fact that changes within one
 * protocol version (B4's view handoff, B5's pickers), so a client asks again whenever the socket
 * comes back instead of caching it across servers. The answer is kept while disconnected, so a
 * reconnecting client does not lose an offer it already showed. A failure is reportable and
 * retryable on the same connection; it never removes an answer already received.
 */
export function createChatCapabilitiesStore(source: ChatCapabilitiesSource): ChatCapabilitiesStore {
  const store = new Store<ChatCapabilitiesSnapshot>({ loaded: false, failed: false, drivers: [] });
  /** The request allowed to write; a dropped connection replaces it so a late answer cannot win. */
  let asking: object | undefined;

  const ask = () => {
    if (source.state.getSnapshot().status !== "connected") {
      asking = undefined;
      return;
    }
    if (asking !== undefined) return;
    const snapshot = store.getSnapshot();
    // A new question is loading again, not the previous failure: every attempt re-asks in the
    // open, and only its own refusal restores Retry.
    if (snapshot.failed) store.set({ ...snapshot, failed: false });
    const token = {};
    asking = token;
    source.capabilities().then(
      ({ drivers }) => {
        if (asking !== token) return;
        asking = undefined;
        store.set({ loaded: true, failed: false, drivers });
      },
      (error: unknown) => {
        if (asking !== token) return;
        asking = undefined;
        // Everything already confirmed stays: only this question failed.
        store.set({ ...store.getSnapshot(), failed: true });
        console.error("chat.capabilities failed", error);
      },
    );
  };

  const unsubscribe = source.state.subscribe(ask);
  ask();
  return {
    subscribe: store.subscribe,
    getSnapshot: store.getSnapshot,
    retry: () => {
      if (asking !== undefined) return;
      if (source.state.getSnapshot().status !== "connected") return;
      if (!store.getSnapshot().failed) return;
      ask();
    },
    close: () => {
      unsubscribe();
      asking = undefined;
    },
  };
}

import { ACCESS_TOKEN_REFUSED_CLOSE_CODE } from "@corral/protocol/handshake";
import type { WebSocket } from "ws";

interface TrackedConnection {
  readonly socket: WebSocket;
  /** Teardown that cannot wait for the peer to answer the Close frame; runs on revoke. */
  readonly onRevoke: (() => void) | undefined;
}

/**
 * Every upgraded RPC and terminal socket, by principal. Revocation closes the sockets, which is
 * what aborts oRPC's in-flight request controllers and iterators: the handler tears them down when
 * its peer closes. State that outlives the peer's cooperation, such as a terminal attachment, needs
 * `onRevoke`: a stalled peer that ignores the Close frame would otherwise hold it for `ws`'s
 * 30-second close timeout.
 */
export class PrincipalConnectionRegistry {
  readonly #connections = new Map<string, Set<TrackedConnection>>();

  /** Registers a socket and returns the removal callback for its `close` listener. */
  track(principalId: string, socket: WebSocket, onRevoke?: () => void): () => void {
    let connections = this.#connections.get(principalId);
    if (connections === undefined) {
      connections = new Set();
      this.#connections.set(principalId, connections);
    }
    const connection: TrackedConnection = { socket, onRevoke };
    connections.add(connection);
    return () => {
      const current = this.#connections.get(principalId);
      if (current === undefined) return;
      current.delete(connection);
      if (current.size === 0) this.#connections.delete(principalId);
    };
  }

  revoke(principalId: string, reason?: string): void {
    const connections = this.#connections.get(principalId);
    if (connections === undefined) return;
    // Closing is asynchronous, so no connection leaves the set while it is being iterated.
    for (const connection of connections) {
      connection.onRevoke?.();
      connection.socket.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE, reason);
    }
  }
}

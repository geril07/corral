import { CAPABILITY_REFUSED_CLOSE_CODE } from "@corral/protocol/handshake";
import type { WebSocket } from "ws";

/**
 * Every upgraded RPC and terminal socket, by principal. Revocation closes the sockets, which is
 * what aborts oRPC's in-flight request controllers and iterators: the handler tears them down when
 * its peer closes, so this registry does not need a second abort path.
 */
export class PrincipalConnectionRegistry {
  readonly #sockets = new Map<string, Set<WebSocket>>();

  /** Registers a socket and returns the removal callback for its `close` listener. */
  track(principalId: string, socket: WebSocket): () => void {
    let sockets = this.#sockets.get(principalId);
    if (sockets === undefined) {
      sockets = new Set();
      this.#sockets.set(principalId, sockets);
    }
    sockets.add(socket);
    return () => {
      const current = this.#sockets.get(principalId);
      if (current === undefined) return;
      current.delete(socket);
      if (current.size === 0) this.#sockets.delete(principalId);
    };
  }

  revoke(principalId: string): void {
    const sockets = this.#sockets.get(principalId);
    if (sockets === undefined) return;
    // Closing is asynchronous, so no socket leaves the set while it is being iterated.
    for (const socket of sockets) socket.close(CAPABILITY_REFUSED_CLOSE_CODE);
  }
}

import { accessTokenProtocols, protocolUrl, ticketProtocols } from "@corral/protocol/handshake";
import type { ServerTarget } from "@corral/protocol/server-target";
import { RPC_PATH, type Contract } from "@corral/protocol/rpc";
import { createORPCClient, type ClientContext } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import type { ContractRouterClient } from "@orpc/contract";
import { isTicketServerTarget, requestWsTicket, type ClientServerTarget } from "./auth-client.ts";
import type { ConnectionState } from "./connection-state.ts";
import { ReconnectingSocket, type Backoff, type CreateSocket } from "./reconnecting-socket.ts";
import { Store, type ReadableStore } from "./store.ts";

export interface RpcConnectionOptions {
  server: ClientServerTarget;
  /** Re-read before each attempt; a restarted server has a new access token. */
  refreshServer?: (() => Promise<ServerTarget | undefined>) | undefined;
  backoff?: Backoff;
  createSocket?: CreateSocket;
}

export interface RpcConnection {
  readonly state: ReadableStore<ConnectionState>;
  /** Stays valid across reconnects; a call made while disconnected rejects. */
  readonly api: ContractRouterClient<Contract>;
  /** Retry now, e.g. after the user supplies a new access token. */
  retry(): void;
  /** Tear down any live/stalled socket and reconnect immediately. */
  forceReconnect(): void;
  close(): void;
}

export function connectRpc(options: RpcConnectionOptions): RpcConnection {
  const state = new Store<ConnectionState>({
    status: "connecting",
    attempt: 1,
    startedAt: Date.now(),
  });
  // oRPC's link is bound to one socket, so each socket gets its own link.
  let link: RPCLink<ClientContext> | undefined;

  const refreshServer = options.refreshServer;
  const server = options.server;
  const socket = new ReconnectingSocket(
    isTicketServerTarget(server)
      ? {
          url: protocolUrl(server.url, RPC_PATH),
          protocols: [],
          authMode: "ticket",
          refreshEndpoint: async () => {
            const { ticket } = await requestWsTicket(
              server.auth.httpOrigin,
              { target: "rpc" },
              server.auth.fetch,
            );
            return {
              url: protocolUrl(server.url, RPC_PATH),
              protocols: ticketProtocols(ticket),
            };
          },
          backoff: options.backoff,
          createSocket: options.createSocket,
          onState: (next) => state.set(next),
          onOpen: (opened) => {
            link = new RPCLink({ websocket: opened });
          },
          onClose: () => {
            link = undefined;
            return "retry";
          },
        }
      : {
          url: protocolUrl(server.url, RPC_PATH),
          protocols: accessTokenProtocols(server.accessToken),
          ...(refreshServer === undefined
            ? {}
            : {
                refreshEndpoint: async () => {
                  const target = await refreshServer();
                  return target === undefined
                    ? undefined
                    : {
                        url: protocolUrl(target.url, RPC_PATH),
                        protocols: accessTokenProtocols(target.accessToken),
                      };
                },
              }),
          backoff: options.backoff,
          createSocket: options.createSocket,
          onState: (next) => state.set(next),
          onOpen: (opened) => {
            link = new RPCLink({ websocket: opened });
          },
          onClose: () => {
            link = undefined;
            return "retry";
          },
        },
  );

  const api = createORPCClient<ContractRouterClient<Contract>>({
    call: (path, input, callOptions) => {
      if (!link) return Promise.reject(new Error("not connected to the server"));
      return link.call(path, input, callOptions);
    },
  });

  return {
    state,
    api,
    retry: () => socket.retry(),
    forceReconnect: () => socket.forceReconnect(),
    close: () => socket.close(),
  };
}

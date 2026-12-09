import { accessTokenProtocols, protocolUrl } from "@corral/protocol/handshake";
import { RPC_PATH } from "@corral/protocol/rpc";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
import type { createRpcRouter } from "../src/transport/rpc-router.ts";

export interface RpcClient {
  readonly api: RouterClient<ReturnType<typeof createRpcRouter>>;
  /** Resolves with how the socket ended; a revoked principal closes with 4002. */
  readonly closed: Promise<{ code: number; reason: string }>;
  close(): void;
}

export async function connectRpc(serverUrl: string, accessToken: string): Promise<RpcClient> {
  const websocket = new WebSocket(
    protocolUrl(serverUrl, RPC_PATH),
    accessTokenProtocols(accessToken),
  );
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    websocket.addEventListener(
      "close",
      (event) => resolve({ code: event.code, reason: event.reason }),
      {
        once: true,
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    websocket.addEventListener("open", () => resolve(), { once: true });
    websocket.addEventListener("error", () => reject(new Error("rpc socket failed to open")), {
      once: true,
    });
  });
  const link = new RPCLink({ websocket });
  return {
    api: createORPCClient<RouterClient<ReturnType<typeof createRpcRouter>>>(link),
    closed,
    close: () => websocket.close(),
  };
}

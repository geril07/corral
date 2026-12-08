import { isTicketServerTarget } from "@corral/client/auth-client";
import { createRootRoute, Outlet } from "@tanstack/react-router";
import {
  PairingScreen,
  ProtocolMismatchNotice,
  useConnection,
  useCorralClient,
} from "../modules/connection/index.ts";

export const Route = createRootRoute({ component: Root });

function Root() {
  const client = useCorralClient();
  const connection = useConnection();
  if (connection.status === "protocol-mismatch") {
    return <ProtocolMismatchNotice serverProtocolVersion={connection.serverProtocolVersion} />;
  }
  if (connection.status === "pairing-required") {
    const ticket = isTicketServerTarget(client.server) ? client.server.auth : undefined;
    return (
      <PairingScreen
        httpOrigin={ticket?.httpOrigin ?? window.location.origin}
        fetchImpl={ticket?.fetch}
        onPaired={() => client.forceReconnect()}
      />
    );
  }
  return <Outlet />;
}

// Reports the TUI route of the OpenCode process Corral launched, so the server can tell which
// native conversation this terminal currently shows.
//
// Corral injects this plugin only through the launch's OPENCODE_CLI_CONFIG_CONTENT, re-emitting the
// user's own plugin entries first. It exists because the router is the only observable source of
// the active TUI route: `context.data.listen` has no route-change or disconnect event, so a 100 ms
// poll is what the live 2.4.2 probe measured. A heartbeat keeps the identity fresh even when the
// route is unchanged; a stopped plugin therefore becomes unknown instead of silently keeping the
// old target.
//
// Keep it dependency-free: it runs inside OpenCode, not inside Corral.

const POLL_MS = 100;
const HEARTBEAT_MS = 1000;
const REQUEST_TIMEOUT_MS = 1000;

function readRoute(context) {
  try {
    const route = context?.ui?.router?.current?.();
    if (route?.type === "session" && typeof route.sessionID === "string")
      return { type: "session", sessionID: route.sessionID };
    return { type: typeof route?.type === "string" ? route.type : "unknown" };
  } catch {
    return { type: "unknown" };
  }
}

export default {
  id: "corral.tui-identity",
  setup(context) {
    const url = process.env.CORRAL_TUI_IDENTITY_URL;
    const token = process.env.CORRAL_TUI_IDENTITY_TOKEN;
    if (!url || !token) return undefined;
    const instance = process.env.CORRAL_TUI_IDENTITY_INSTANCE ?? String(process.pid);
    let lastRoute = "";
    let lastSentAt = 0;
    let inFlight = false;

    const send = async (force) => {
      if (inFlight) return;
      const route = readRoute(context);
      const key = JSON.stringify(route);
      const now = Date.now();
      if (!force && key === lastRoute && now - lastSentAt < HEARTBEAT_MS) return;
      inFlight = true;
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ instance, pid: process.pid, route }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        await response.body?.cancel();
        if (response.ok) {
          lastRoute = key;
          lastSentAt = now;
        }
      } catch {
        // The next poll retries; an unreachable server must not break the TUI.
      } finally {
        inFlight = false;
      }
    };

    void send(true);
    const timer = setInterval(() => void send(false), POLL_MS);
    if (timer.unref) timer.unref();
    return () => clearInterval(timer);
  },
};

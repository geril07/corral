import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import { useLayoutEffect } from "react";
import { expect, test } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { CorralClientProvider } from "./client-context.tsx";
import { useRpcQuery } from "./use-rpc-query.ts";

test("only enabled connected keys load; abort and replacement reject late answers even without transport cancellation", async () => {
  const offline = { status: "disconnected", attempt: 1, startedAt: 1 } as const;
  const state = new Store<ConnectionState>(offline);
  const client = { connection: { state } } as unknown as CorralClient;
  const calls: (PromiseWithResolvers<string> & { signal: AbortSignal })[] = [];
  let query: ReturnType<typeof useRpcQuery<string>>;
  function Probe({ id, enabled }: { id: string; enabled: boolean }) {
    const result = useRpcQuery(
      (signal) => {
        const pending = Promise.withResolvers<string>();
        calls.push({ ...pending, signal });
        return pending.promise;
      },
      id,
      { enabled },
    );
    useLayoutEffect(() => {
      query = result;
    });
    return (
      <output>
        {result.status}:{result.data}
      </output>
    );
  }
  const tree = (id: string, enabled = true) => (
    <CorralClientProvider client={client}>
      <Probe id={id} enabled={enabled} />
    </CorralClientProvider>
  );
  const screen = await render(tree("a"));
  expect(calls).toHaveLength(0);
  await screen.rerender(tree("a", false));
  state.set({ status: "connected" });
  await screen.rerender(tree("a", false));
  expect(calls).toHaveLength(0);
  await screen.rerender(tree("a"));
  const old = query!;
  await screen.rerender(tree("b"));
  expect(calls[0]!.signal.aborted).toBe(true);
  calls[1]!.resolve("new");
  await expect.element(screen.getByText("ready:new")).toBeVisible();
  old.setSnapshot("old mutation");
  calls[0]!.resolve("old");
  window.dispatchEvent(new Event("focus"));
  await screen.rerender(tree("b"));
  expect(calls).toHaveLength(2);
  expect(query!.data).toBe("new");
  query!.reload();
  await expect.element(screen.getByText("loading:new")).toBeVisible();
  query!.setSnapshot("written");
  expect(calls[2]!.signal.aborted).toBe(true);
  calls[2]!.reject(new Error("late"));
  await expect.element(screen.getByText("ready:written")).toBeVisible();
  query!.reload();
  state.set(offline);
  await expect.element(screen.getByText("idle:written")).toBeVisible();
  expect(calls[3]!.signal.aborted).toBe(true);
  old.reload();
  query!.reload();
  expect(calls).toHaveLength(4);
  state.set({ status: "connected" });
  await expect.element(screen.getByText("loading:written")).toBeVisible();
  await screen.unmount();
  expect(calls[4]!.signal.aborted).toBe(true);
  calls[4]!.resolve("late");
  query!.reload();
  expect(calls).toHaveLength(5);
});

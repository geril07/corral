import { expect, test } from "vite-plus/test";
import { WsTicketStore } from "./ws-tickets.ts";

test("a ticket is single use for its own target", () => {
  const store = new WsTicketStore();
  const { ticket, expiresAt } = store.mint("principal", "rpc");

  expect(expiresAt).toBeGreaterThan(Date.now());
  expect(store.consume(ticket, "rpc")).toEqual({ principalId: "principal" });
  expect(store.consume(ticket, "rpc")).toBeNull();
});

test("a ticket expires after its TTL", () => {
  let now = 1_000;
  const store = new WsTicketStore({ ttlMs: 60_000, now: () => now });
  const { ticket, expiresAt } = store.mint("principal", "rpc");

  expect(expiresAt).toBe(61_000);
  now = 60_999;
  expect(store.consume(ticket, "rpc")).toEqual({ principalId: "principal" });

  const expired = store.mint("principal", "rpc");
  now = expired.expiresAt;
  expect(store.consume(expired.ticket, "rpc")).toBeNull();
});

test("a target mismatch does not burn the ticket for its real target", () => {
  const store = new WsTicketStore();
  const { ticket } = store.mint("principal", "terminal:t1");

  expect(store.consume(ticket, "rpc")).toBeNull();
  expect(store.consume(ticket, "terminal:t2")).toBeNull();
  expect(store.consume(ticket, "terminal:t1")).toEqual({ principalId: "principal" });
});

test("revokeForPrincipal drops only that principal's tickets", () => {
  const store = new WsTicketStore();
  const rpc = store.mint("one", "rpc");
  const terminal = store.mint("one", "terminal:t1");
  const other = store.mint("two", "rpc");

  store.revokeForPrincipal("one");

  expect(store.consume(rpc.ticket, "rpc")).toBeNull();
  expect(store.consume(terminal.ticket, "terminal:t1")).toBeNull();
  expect(store.consume(other.ticket, "rpc")).toEqual({ principalId: "two" });
});

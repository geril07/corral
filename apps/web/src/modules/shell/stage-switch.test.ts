import { expect, test } from "vite-plus/test";
import type { StagedProviderSwitch } from "../chat/index.ts";
import { stageSwitchWithSettle } from "./stage-switch.ts";

function staged(label: string): StagedProviderSwitch {
  return {
    key: `native:${label}`,
    label,
    target: {
      kind: "claude",
      profileId: null,
      profileRevision: null,
      model: null,
      level: null,
    },
  };
}

test("a stage call clears its optimistic copy when the RPC settles", async () => {
  const calls: Array<[string, StagedProviderSwitch | null]> = [];
  let release: (() => void) | undefined;
  const pending = new Map<string, number>();
  const settling = stageSwitchWithSettle({
    sessionId: "s1",
    next: staged("one"),
    pending,
    set: (sessionId, next) => calls.push([sessionId, next]),
    request: () => new Promise<void>((resolve) => (release = resolve)),
  });

  expect(calls).toEqual([["s1", staged("one")]]);
  release?.();
  await settling;
  expect(calls).toEqual([
    ["s1", staged("one")],
    ["s1", null],
  ]);
});

test("an earlier slow response cannot clear a newer optimistic target", async () => {
  const calls: Array<[string, StagedProviderSwitch | null]> = [];
  const pending = new Map<string, number>();
  const resolvers: Array<() => void> = [];
  const request = () => new Promise<void>((resolve) => resolvers.push(resolve));

  const first = stageSwitchWithSettle({
    sessionId: "s1",
    next: staged("one"),
    pending,
    set: (sessionId, next) => calls.push([sessionId, next]),
    request,
  });
  const second = stageSwitchWithSettle({
    sessionId: "s1",
    next: staged("two"),
    pending,
    set: (sessionId, next) => calls.push([sessionId, next]),
    request,
  });

  resolvers[0]?.();
  await first;
  expect(calls.at(-1)).toEqual(["s1", staged("two")]);
  resolvers[1]?.();
  await second;
  expect(calls.at(-1)).toEqual(["s1", null]);
});

test("the newest pick settles first without an older response reviving or clearing it", async () => {
  const calls: Array<[string, StagedProviderSwitch | null]> = [];
  const pending = new Map<string, number>();
  const resolvers: Array<() => void> = [];
  const request = () => new Promise<void>((resolve) => resolvers.push(resolve));

  const first = stageSwitchWithSettle({
    sessionId: "s1",
    next: staged("one"),
    pending,
    set: (sessionId, next) => calls.push([sessionId, next]),
    request,
  });
  const second = stageSwitchWithSettle({
    sessionId: "s1",
    next: staged("two"),
    pending,
    set: (sessionId, next) => calls.push([sessionId, next]),
    request,
  });

  resolvers[1]?.();
  await second;
  expect(calls.at(-1)).toEqual(["s1", null]);
  resolvers[0]?.();
  await first;
  // The older response had no optimistic copy left to clear, so it neither revives nor re-drops.
  expect(calls).toEqual([
    ["s1", staged("one")],
    ["s1", staged("two")],
    ["s1", null],
  ]);
});

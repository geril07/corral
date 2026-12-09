import {
  DEFAULT_BINDINGS,
  DEFAULT_DIRECT_BINDINGS,
  resolveKeymap,
  type ResolvedKeymap,
} from "./resolve-keymap.ts";
import { parseChord } from "./keymap.ts";
import { expect, test } from "vite-plus/test";
import {
  createConfigDirectKeymap,
  createConfigKeymap,
  createDirectKeymap,
  createPrefixKeymap,
  resolveDirectKey,
  resolvePrefixKey,
  type KeyInput,
} from "./prefix-keymap.ts";

function resolved(
  bindings: Record<string, string | null> = {},
  direct: Record<string, string | null> = {},
  prefix = "alt+a",
): ResolvedKeymap {
  return resolveKeymap({ prefix, bindings, direct }, { host: "browser" });
}

const keymap = createPrefixKeymap("alt+a", { c: "create", x: "close", "shift+n": "next-shifted" });

function key(code: string, init: Partial<KeyInput> = {}): KeyInput {
  return {
    code,
    key: code.startsWith("Key") ? code.slice(3).toLowerCase() : code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    ...init,
  };
}
const prefix = key("KeyA", { key: "ф", altKey: true });

test("the prefix chord arms, matched by physical key so another layout works", () => {
  expect(resolvePrefixKey(keymap, false, prefix)).toEqual({ armed: true, handled: true });
});

test("outside prefix mode every other key is left to the terminal", () => {
  expect(resolvePrefixKey(keymap, false, key("KeyC"))).toEqual({ armed: false, handled: false });
  expect(resolvePrefixKey(keymap, false, key("KeyA"))).toEqual({ armed: false, handled: false });
});

test("a bound key after the prefix runs its action and disarms", () => {
  expect(resolvePrefixKey(keymap, true, key("KeyC"))).toEqual({
    armed: false,
    handled: true,
    action: "create",
  });
  expect(resolvePrefixKey(keymap, true, key("KeyN", { shiftKey: true }))).toMatchObject({
    action: "next-shifted",
  });
});

test("an unbound key or the prefix again just disarms and is swallowed", () => {
  expect(resolvePrefixKey(keymap, true, key("KeyQ"))).toEqual({ armed: false, handled: true });
  expect(resolvePrefixKey(keymap, true, prefix)).toEqual({ armed: false, handled: true });
});

test("modifier presses and IME composition never change state", () => {
  expect(resolvePrefixKey(keymap, true, key("ShiftLeft", { key: "Shift" }))).toEqual({
    armed: true,
    handled: false,
  });
  expect(resolvePrefixKey(keymap, false, key("AltLeft", { key: "Alt", altKey: true }))).toEqual({
    armed: false,
    handled: false,
  });
  expect(resolvePrefixKey(keymap, true, key("KeyC", { isComposing: true }))).toEqual({
    armed: true,
    handled: false,
  });
});

test("the resolved keymap builds the keymap and leaves an unbound action without a key", () => {
  const fromConfig = createConfigKeymap(
    resolved({ ...DEFAULT_BINDINGS, "restart-session": null, "toggle-sidebar": "z" }, {}, "ctrl+b"),
  );

  expect(fromConfig.prefix).toEqual(parseChord("ctrl+b"));
  expect(fromConfig.bindings).toContainEqual({
    chord: parseChord("c"),
    action: "new-terminal",
  });
  expect(fromConfig.bindings).toContainEqual({ chord: parseChord("z"), action: "toggle-sidebar" });
  expect(fromConfig.bindings.some(({ action }) => action === "restart-session")).toBe(false);
});

test("a keymap from the resolver dispatches the action bound in the file", () => {
  const fromConfig = createConfigKeymap(resolved({ ...DEFAULT_BINDINGS, "new-terminal": "a" }));

  expect(resolvePrefixKey(fromConfig, true, key("KeyA"))).toEqual({
    armed: false,
    handled: true,
    action: "new-terminal",
  });
  expect(resolvePrefixKey(fromConfig, true, key("KeyS"))).toEqual({ armed: false, handled: true });
});

test("direct commands match the platform's mod key and leave other presses alone", () => {
  const direct = createDirectKeymap({ "mod+n": "new-task" }, "other");
  expect(resolveDirectKey(direct, key("KeyN", { ctrlKey: true }))).toEqual({
    armed: false,
    handled: true,
    action: "new-task",
  });
  expect(resolveDirectKey(direct, key("KeyN", { metaKey: true }))).toBeUndefined();
  expect(resolveDirectKey(direct, key("KeyN"))).toBeUndefined();

  const mac = createDirectKeymap({ "mod+n": "new-task" }, "mac");
  expect(resolveDirectKey(mac, key("KeyN", { metaKey: true }))).toMatchObject({
    action: "new-task",
  });
});

test("the config's direct commands are unbound when the file says null", () => {
  const direct = createConfigDirectKeymap(
    resolved({}, { ...DEFAULT_DIRECT_BINDINGS, "new-task": null, "new-task-no-project": "alt+n" }),
    "other",
  );

  expect(direct.bindings.map(({ action }) => action)).toEqual([
    "new-task-in-project",
    "new-task-no-project",
  ]);
  expect(resolveDirectKey(direct, key("KeyN", { ctrlKey: true }))).toBeUndefined();
  expect(resolveDirectKey(direct, key("KeyN", { altKey: true }))).toMatchObject({
    action: "new-task-no-project",
  });
});

test.for(["ctrl+notakey", "", "+++"])(
  'a malformed prefix "%s" makes the resolver a no-op instead of throwing',
  (bad) => {
    const broken = createPrefixKeymap(bad, { c: "create" });

    expect(broken.prefix).toBeNull();
    expect(resolvePrefixKey(broken, false, key("KeyC"))).toEqual({
      armed: false,
      handled: false,
    });
    // A press passed in as armed still resolves its binding; only arming requires a prefix.
    expect(resolvePrefixKey(broken, true, key("KeyC"))).toEqual({
      armed: false,
      handled: true,
      action: "create",
    });
  },
);

test.for(["ctrl+notakey", "", "+++"])('a malformed chord "%s" is skipped, not thrown', (bad) => {
  const prefixKeymap = createPrefixKeymap("alt+a", { [bad]: "create", c: "close" });
  expect(prefixKeymap.bindings.map(({ action }) => action)).toEqual(["close"]);

  const directKeymap = createDirectKeymap({ [bad]: "new-task", "mod+n": "new-task" }, "other");
  expect(() => resolveDirectKey(directKeymap, key("KeyN", { ctrlKey: true }))).not.toThrow();
  expect(directKeymap.bindings.map(({ action }) => action)).toEqual(["new-task"]);
});

test("a resolved keymap with a malformed chord never throws while building", () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- defense in depth: a stale device override may be malformed
  const broken = {
    prefix: "ctrl+notakey",
    bindings: { ...DEFAULT_BINDINGS, "new-terminal": "+++" },
    direct: { ...DEFAULT_DIRECT_BINDINGS, "new-task": "" },
    problems: [],
  } as unknown as ResolvedKeymap;

  expect(() => createConfigKeymap(broken)).not.toThrow();
  expect(() => createConfigDirectKeymap(broken, "other")).not.toThrow();
  expect(createConfigKeymap(broken).prefix).toBeNull();
  expect(createConfigKeymap(broken).bindings.some(({ action }) => action === "new-terminal")).toBe(
    false,
  );
  expect(
    createConfigDirectKeymap(broken, "other").bindings.some(({ action }) => action === "new-task"),
  ).toBe(false);
});

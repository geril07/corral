import type { RawKeysConfig } from "@corral/protocol/config";
import * as fc from "fast-check";
import { expect, test } from "vite-plus/test";
import {
  ACTION_IDS,
  DEFAULT_BINDINGS,
  DEFAULT_DIRECT_BINDINGS,
  DEFAULT_PREFIX,
  DIRECT_ACTION_IDS,
  resolveKeymap,
  type KeymapHostKind,
  type ResolvedKeymap,
} from "./resolve-keymap.ts";
import { formatChord, parseChord } from "./keymap.ts";

const empty: RawKeysConfig = { bindings: {}, direct: {} };

function resolve(
  keys: RawKeysConfig = empty,
  options: { host?: KeymapHostKind; deviceOverrides?: RawKeysConfig } = {},
): ResolvedKeymap {
  return resolveKeymap(keys, { host: options.host ?? "browser", ...options });
}

test("the defaults give every action its own chord and no problems", () => {
  const keymap = resolve();

  expect(keymap.prefix).toBe(DEFAULT_PREFIX);
  expect(keymap.bindings).toEqual(DEFAULT_BINDINGS);
  expect(keymap.direct).toEqual(DEFAULT_DIRECT_BINDINGS);
  expect(keymap.problems).toEqual([]);
});

test("a prefix entry applies over the default", () => {
  const keymap = resolve({ prefix: "ctrl+a", bindings: {}, direct: {} });

  expect(keymap.problems).toEqual([]);
  expect(keymap.prefix).toBe("ctrl+a");
});

test("a binding applies over the default", () => {
  const keymap = resolve({ bindings: { "new-terminal": "a" }, direct: {} });

  expect(keymap.problems).toEqual([]);
  expect(keymap.bindings).toEqual({ ...DEFAULT_BINDINGS, "new-terminal": "a" });
});

test("retired session bindings are unknown actions and their chords can be reused", () => {
  const keymap = resolve({
    bindings: {
      "new-agent": "s",
      "stop-session": "x",
      "remove-session": "shift+x",
      "new-terminal": "s",
      "rename-session": "x",
      "restart-session": "shift+x",
    },
    direct: {},
  });

  expect(keymap.problems.map((problem) => problem.path)).toEqual([
    "keys.bindings.new-agent",
    "keys.bindings.stop-session",
    "keys.bindings.remove-session",
  ]);
  expect(keymap.problems.map((problem) => problem.message)).toEqual([
    'unknown action "new-agent"',
    'unknown action "stop-session"',
    'unknown action "remove-session"',
  ]);
  expect(keymap.bindings).toEqual({
    ...DEFAULT_BINDINGS,
    "new-terminal": "s",
    "rename-session": "x",
    "restart-session": "shift+x",
  });
});

test("the open-changes action has the provisional prefix + g default", () => {
  const keymap = resolve({ bindings: { "open-changes": "y" }, direct: {} });
  expect(keymap.problems).toEqual([]);
  expect(keymap.bindings["open-changes"]).toBe("y");
  expect(DEFAULT_BINDINGS["open-changes"]).toBe("g");
  expect(resolve().bindings["open-changes"]).toBe("g");
});

test("the open-files action has the provisional prefix + shift+e default", () => {
  const keymap = resolve({ bindings: { "open-files": "y" }, direct: {} });
  expect(keymap.problems).toEqual([]);
  expect(keymap.bindings["open-files"]).toBe("y");
  expect(DEFAULT_BINDINGS["open-files"]).toBe("shift+e");
  expect(resolve().bindings["open-files"]).toBe("shift+e");
});

test("null and the empty string unbind the action", () => {
  const keymap = resolve({
    bindings: { "new-task": null, "close-tab": "" },
    direct: {},
  });

  expect(keymap.problems).toEqual([]);
  expect(keymap.bindings["new-task"]).toBeNull();
  expect(keymap.bindings["close-tab"]).toBeNull();
});

test("every action can be rebound; the untouched ones keep their default", () => {
  const keymap = resolve({
    bindings: { "new-terminal": "shift+n", "command-palette": "y" },
    direct: {},
  });

  expect(keymap.problems).toEqual([]);
  expect(keymap.bindings).toEqual({
    ...DEFAULT_BINDINGS,
    "new-terminal": "shift+n",
    "command-palette": "y",
  });
});

test("a direct command applies over its default and an empty string unbinds it", () => {
  const keymap = resolve({
    bindings: {},
    direct: { "new-task": "ctrl+shift+j", "new-task-no-project": "" },
  });

  expect(keymap.problems).toEqual([]);
  expect(keymap.direct).toEqual({
    ...DEFAULT_DIRECT_BINDINGS,
    "new-task": "ctrl+shift+j",
    "new-task-no-project": null,
  });
});

test("a direct command without a modifier is refused, so typing is never captured", () => {
  const keymap = resolve({ bindings: {}, direct: { "new-task": "n" } });

  expect(keymap.direct["new-task"]).toBe(DEFAULT_DIRECT_BINDINGS["new-task"]);
  expect(keymap.problems).toEqual([
    {
      severity: "error",
      path: "keys.direct.new-task",
      message: '"n" needs mod, ctrl, meta or alt so typing is not captured',
    },
  ]);
});

test("two direct commands on one chord both fall back to their defaults", () => {
  const keymap = resolve({
    bindings: {},
    direct: { "new-task": "alt+n", "new-task-no-project": "alt+n" },
  });

  expect(keymap.direct).toEqual(DEFAULT_DIRECT_BINDINGS);
  expect(keymap.problems.map((problem) => problem.path).toSorted()).toEqual([
    "keys.direct.new-task",
    "keys.direct.new-task-no-project",
  ]);
  for (const problem of keymap.problems)
    expect(problem.message).toContain('the chord "alt+n" is also used by');
});

test("a direct command on the prefix chord is dropped", () => {
  const keymap = resolve({ bindings: {}, direct: { "new-task": "alt+a" } });

  expect(keymap.direct["new-task"]).toBe(DEFAULT_DIRECT_BINDINGS["new-task"]);
  expect(keymap.problems).toEqual([
    {
      severity: "error",
      path: "keys.direct.new-task",
      message: 'the chord "alt+a" is also used by the prefix',
    },
  ]);
});

test("a prefix on a direct command's mod chord falls back to the default prefix", () => {
  // mod+n is Ctrl+n where Ctrl is the mod key, so the default direct command owns that press.
  const keymap = resolve({ prefix: "ctrl+n", bindings: {}, direct: {} });

  expect(keymap.prefix).toBe(DEFAULT_PREFIX);
  expect(keymap.problems).toEqual([
    {
      severity: "warning",
      path: "keys.prefix",
      message: 'the browser keeps "ctrl+n" for itself, so the page may never see it',
    },
    {
      severity: "error",
      path: "keys.prefix",
      message: 'the chord "ctrl+n" is also used by a direct command',
    },
  ]);
});

test("an explicit direct command the browser keeps is a warning, not an error", () => {
  const keymap = resolve({ bindings: {}, direct: { "new-task": "ctrl+n" } });

  expect(keymap.direct["new-task"]).toBe("ctrl+n");
  expect(keymap.problems).toEqual([
    {
      severity: "warning",
      path: "keys.direct.new-task",
      message: 'the browser keeps "ctrl+n" for itself, so the page may never see it',
    },
  ]);
});

test.for([
  [{ bindings: { "new-terminal": "ctrl+w" }, direct: {} }, "keys.bindings.new-terminal"],
  [{ bindings: { "new-terminal": "meta+n" }, direct: {} }, "keys.bindings.new-terminal"],
  [{ bindings: { "toggle-sidebar": "ctrl+shift+t" }, direct: {} }, "keys.bindings.toggle-sidebar"],
  [{ bindings: { "toggle-sidebar": "ctrl+tab" }, direct: {} }, "keys.bindings.toggle-sidebar"],
  [{ prefix: "ctrl+t", bindings: {}, direct: {} }, "keys.prefix"],
] as const)("a browser-owned binding warns at %s", ([keys, path]) => {
  const keymap = resolve(keys);

  expect(keymap.problems).toEqual([
    {
      severity: "warning",
      path,
      message: expect.stringContaining("the browser keeps"),
    },
  ]);
});

test.for([
  [{ bindings: { "new-terminal": "u" }, direct: {} }],
  [{ bindings: { "new-terminal": "y" }, direct: {} }],
  [{ bindings: { "new-terminal": "alt+ctrl+w" }, direct: {} }],
] as const)("a plain or alt chord is not browser-owned", ([keys]) => {
  const keymap = resolve(keys);

  expect(keymap.problems).toEqual([]);
  expect(keymap.bindings["new-terminal"]).toBe(keys.bindings["new-terminal"]);
});

test("a malformed prefix falls back to the default", () => {
  const keymap = resolve({ prefix: "", bindings: {}, direct: {} });

  expect(keymap.prefix).toBe(DEFAULT_PREFIX);
  expect(keymap.problems).toEqual([
    { severity: "error", path: "keys.prefix", message: 'empty chord: ""' },
  ]);
});

test("an invalid entry is dropped while its neighbours still apply", () => {
  const keymap = resolve({
    prefix: "alt+b",
    bindings: { "restart-session": "not a chord", "toggle-sidebar": "z" },
    direct: {},
  });

  expect(keymap.prefix).toBe("alt+b");
  expect(keymap.bindings["restart-session"]).toBe(DEFAULT_BINDINGS["restart-session"]);
  expect(keymap.bindings["toggle-sidebar"]).toBe("z");
  expect(keymap.problems.map((problem) => problem.path)).toEqual(["keys.bindings.restart-session"]);
});

test.for([
  [
    { bindings: {}, direct: { "launch-missiles": "ctrl+m" } },
    "keys.direct.launch-missiles",
    'unknown direct command "launch-missiles"',
  ],
  [
    { bindings: {}, direct: { "new-task": "mod+ctrl+n" } },
    "keys.direct.new-task",
    "already means ctrl or meta",
  ],
  [
    { bindings: { "launch-missiles": "m" }, direct: {} },
    "keys.bindings.launch-missiles",
    'unknown action "launch-missiles"',
  ],
  [
    { bindings: { "restart-session": "hyper+a" }, direct: {} },
    "keys.bindings.restart-session",
    'unknown modifier "hyper"',
  ],
] as const)("a rejected entry reports at %s", ([keys, path, message]) => {
  const keymap = resolve(keys);

  expect(keymap.problems).toHaveLength(1);
  expect(keymap.problems[0]).toMatchObject({ severity: "error", path });
  expect(keymap.problems[0]?.message).toContain(message);
});

test("a binding on the prefix chord is dropped, so the prefix keeps working", () => {
  const keymap = resolve({ bindings: { "restart-session": "alt+a" }, direct: {} });

  expect(keymap.prefix).toBe(DEFAULT_PREFIX);
  expect(keymap.bindings["restart-session"]).toBe(DEFAULT_BINDINGS["restart-session"]);
  expect(keymap.problems).toEqual([
    {
      severity: "error",
      path: "keys.bindings.restart-session",
      message: 'the chord "alt+a" is also used by the prefix',
    },
  ]);
});

test("a prefix on another action's chord falls back to the default prefix", () => {
  const keymap = resolve({ prefix: "c", bindings: {}, direct: {} });

  expect(keymap.prefix).toBe(DEFAULT_PREFIX);
  expect(keymap.problems).toEqual([
    {
      severity: "error",
      path: "keys.prefix",
      message: 'the chord "c" is also used by new-terminal',
    },
  ]);
});

test("unbinding the action that holds the chord frees it for the prefix", () => {
  const keymap = resolve({
    prefix: "c",
    bindings: { "new-terminal": null },
    direct: {},
  });

  expect(keymap.problems).toEqual([]);
  expect(keymap.prefix).toBe("c");
  expect(keymap.bindings["new-terminal"]).toBeNull();
});

test("two bindings on one chord are both dropped back to their defaults", () => {
  const keymap = resolve({
    bindings: { "restart-session": "z", "toggle-sidebar": "z" },
    direct: {},
  });

  expect(keymap.bindings["restart-session"]).toBe(DEFAULT_BINDINGS["restart-session"]);
  expect(keymap.bindings["toggle-sidebar"]).toBe(DEFAULT_BINDINGS["toggle-sidebar"]);
  expect(keymap.problems).toEqual([
    {
      severity: "error",
      path: "keys.bindings.restart-session",
      message: 'the chord "z" is also used by toggle-sidebar',
    },
    {
      severity: "error",
      path: "keys.bindings.toggle-sidebar",
      message: 'the chord "z" is also used by restart-session',
    },
  ]);
});

test("a binding on another action's default chord is dropped", () => {
  const keymap = resolve({ bindings: { "restart-session": "c" }, direct: {} });

  expect(keymap.bindings["restart-session"]).toBe(DEFAULT_BINDINGS["restart-session"]);
  expect(keymap.bindings["new-terminal"]).toBe(DEFAULT_BINDINGS["new-terminal"]);
  expect(keymap.problems.map((problem) => problem.path)).toEqual(["keys.bindings.restart-session"]);
});

test("a chord freed by one drop can conflict again, and that conflict drops too", () => {
  const keymap = resolve({
    bindings: { "restart-session": "c", "toggle-sidebar": "r" },
    direct: {},
  });

  expect(keymap.bindings).toEqual(DEFAULT_BINDINGS);
  expect(keymap.problems.map((problem) => problem.path)).toEqual([
    "keys.bindings.restart-session",
    "keys.bindings.toggle-sidebar",
  ]);
});

test("browser-owned warnings appear only in a desktop browser", () => {
  const keys: RawKeysConfig = {
    bindings: { "new-terminal": "ctrl+w" },
    direct: { "new-task": "mod+n" },
  };

  const warnings = (host: KeymapHostKind) =>
    resolve(keys, { host })
      .problems.filter((problem) => problem.severity === "warning")
      .map((problem) => problem.path);

  expect(warnings("browser")).toEqual(["keys.bindings.new-terminal", "keys.direct.new-task"]);
  expect(warnings("desktop")).toEqual([]);
  expect(warnings("touch")).toEqual([]);
});

test("desktop and touch still surface syntax and unknown-action errors", () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a hand-edited settings.json can carry any value
  const keys = {
    bindings: { "new-terminal": "hyper+a", "launch-missiles": "m" },
    direct: { "new-task": "n" },
  } as unknown as RawKeysConfig;

  for (const host of ["desktop", "touch"] as const) {
    expect(
      resolve(keys, { host }).problems.map(({ severity, path }) => `${severity} ${path}`),
    ).toEqual([
      "error keys.bindings.new-terminal",
      "error keys.bindings.launch-missiles",
      "error keys.direct.new-task",
    ]);
  }
});

test("device overrides layer over the server's values", () => {
  const keymap = resolve(
    { prefix: "ctrl+b", bindings: { "new-terminal": "a", "close-tab": null }, direct: {} },
    {
      deviceOverrides: {
        prefix: "ctrl+g",
        bindings: { "new-terminal": "y", "close-tab": "x" },
        direct: { "new-task": "mod+j" },
      },
    },
  );

  expect(keymap.problems).toEqual([]);
  expect(keymap.prefix).toBe("ctrl+g");
  expect(keymap.bindings["new-terminal"]).toBe("y");
  expect(keymap.bindings["close-tab"]).toBe("x");
  expect(keymap.direct["new-task"]).toBe("mod+j");
});

test("a device override can unbind what the server bound", () => {
  const keymap = resolve(
    { bindings: { "new-terminal": "a" }, direct: {} },
    { deviceOverrides: { bindings: { "new-terminal": null }, direct: {} } },
  );

  expect(keymap.bindings["new-terminal"]).toBeNull();
});

test("arbitrary text never throws and always yields a full keymap", () => {
  fc.assert(
    fc.property(fc.string(), fc.string(), (prefix, chord) => {
      const keymap = resolve({
        prefix,
        bindings: { "new-terminal": chord },
        direct: { "new-task": chord },
      });
      expect(typeof keymap.prefix).toBe("string");
      expect(Object.keys(keymap.bindings).toSorted()).toEqual([...ACTION_IDS].toSorted());
      expect(Object.keys(keymap.direct).toSorted()).toEqual([...DIRECT_ACTION_IDS].toSorted());
      for (const problem of keymap.problems)
        expect(["error", "warning"]).toContain(problem.severity);
    }),
  );
});

test("the defaults give every action its own chord", () => {
  // Two colliding defaults would resolve silently to whichever action is listed last, so the
  // shipped keyboard must not have one; two spellings of one chord still collide.
  const chords = ACTION_IDS.map((action) => formatChord(parseChord(DEFAULT_BINDINGS[action])));
  expect(new Set(chords).size).toBe(ACTION_IDS.length);
});

import type { ConfigProblem, RawKeysConfig } from "@corral/protocol/config";
import {
  formatChord,
  formatModChord,
  hasCommandModifier,
  parseChord,
  parseModChord,
  type Chord,
  type ModChord,
} from "./keymap.ts";

/** Every action a key can run, also listed in the command palette. */
export const ACTION_IDS = [
  "new-terminal",
  "restart-session",
  "reload-session",
  "rename-session",
  "next-session",
  "previous-session",
  "abort-turn",
  "change-model",
  "change-reasoning",
  "close-tab",
  "toggle-companion",
  "move-tab",
  "focus-companion",
  "session-1",
  "session-2",
  "session-3",
  "session-4",
  "session-5",
  "session-6",
  "session-7",
  "session-8",
  "session-9",
  "new-task",
  "import-session",
  "remove-task",
  "rename-task",
  "settle-task",
  "find-task",
  "find-file",
  "open-changes",
  "open-files",
  "next-task",
  "previous-task",
  "toggle-sidebar",
  "focus-sidebar",
  "focus-next-area",
  "focus-previous-area",
  "add-project",
  "command-palette",
  "settings",
] as const;
export type ActionId = (typeof ACTION_IDS)[number];

export function isActionId(value: string): value is ActionId {
  return (ACTION_IDS as readonly string[]).includes(value);
}

/** Chords after the prefix, in the syntax of `parseChord` (`keymap.ts`). */
export const DEFAULT_PREFIX = "alt+a";

export const DEFAULT_BINDINGS: Readonly<Record<ActionId, string>> = {
  "new-terminal": "c",
  "restart-session": "r",
  "reload-session": "l",
  "rename-session": "shift+r",
  "next-session": "n",
  "previous-session": "p",
  "abort-turn": ".",
  "change-model": "m",
  "change-reasoning": "shift+m",
  "close-tab": "q",
  "toggle-companion": "shift+b",
  "move-tab": "shift+o",
  "focus-companion": "shift+w",
  "session-1": "1",
  "session-2": "2",
  "session-3": "3",
  "session-4": "4",
  "session-5": "5",
  "session-6": "6",
  "session-7": "7",
  "session-8": "8",
  "session-9": "9",
  "new-task": "t",
  "import-session": "i",
  "remove-task": "shift+t",
  "rename-task": "e",
  "settle-task": "d",
  "find-task": "f",
  "find-file": "shift+f",
  "open-changes": "g",
  "open-files": "shift+e",
  "next-task": "j",
  "previous-task": "k",
  "toggle-sidebar": "\\",
  "focus-sidebar": "w",
  "focus-next-area": "]",
  "focus-previous-area": "[",
  "add-project": "shift+p",
  "command-palette": "space",
  settings: "o",
};

/**
 * A direct command: it fires without the prefix. The three creation commands mirror T3's
 * desktop/web semantics. A chord is config syntax understood by
 * `parseModChord`; `mod` is Command on macOS and Control elsewhere.
 */
export const DIRECT_ACTION_IDS = [
  "new-task",
  "new-task-in-project",
  "new-task-no-project",
] as const;
export type DirectActionId = (typeof DIRECT_ACTION_IDS)[number];

export function isDirectActionId(value: string): value is DirectActionId {
  return (DIRECT_ACTION_IDS as readonly string[]).includes(value);
}

export const DEFAULT_DIRECT_BINDINGS: Readonly<Record<DirectActionId, string>> = {
  "new-task": "mod+n",
  "new-task-in-project": "mod+shift+n",
  "new-task-no-project": "mod+alt+n",
};

/** What each direct command opens, for Settings and the browser-owned warning. */
export const DIRECT_ACTION_LABELS: Readonly<Record<DirectActionId, string>> = {
  "new-task": "New task (choose a project)",
  "new-task-in-project": "New task in the current project",
  "new-task-no-project": "New task without a project",
};

/**
 * Which client the keymap runs in: Electron desktop, a desktop browser, or a touch device. Only a
 * desktop browser keeps chords such as `ctrl+w` for itself; Electron disables its native menu and
 * a touch device has no desktop keyboard.
 */
export type KeymapHostKind = "desktop" | "browser" | "touch";

export interface ResolvedKeymap {
  prefix: string;
  bindings: Record<ActionId, string | null>;
  direct: Record<DirectActionId, string | null>;
  problems: ConfigProblem[];
}

const PREFIX_PATH = "keys.prefix";
const BINDINGS_PATH = "keys.bindings";
const DIRECT_PATH = "keys.direct";

interface Assignment {
  /** Dotted path in the file the entry came from. */
  path: string;
  /** How the problem messages call it. */
  name: string;
  /** False for a default that nothing in the file overrides: a conflict never drops it. */
  explicit: boolean;
  chord: Chord;
  drop(): void;
}

/** A binding a layer set: a chord, or no chord (`null` unbinds the action). */
type FileBinding = { text: string; chord: Chord } | { text: null };

/** A direct command a layer set, in the same shape as a prefix binding. */
type FileDirectBinding = { text: string; chord: ModChord } | { text: null };

interface DirectAssignment {
  action: DirectActionId;
  path: string;
  explicit: boolean;
  chord: ModChord;
}

/**
 * The effective keymap: the defaults with every valid override applied, and one problem per
 * rejected entry. The server forwards `settings.json`'s raw overrides; this resolver owns the
 * action names, chord syntax, conflicts and the host question, so it never throws on bad input.
 * `deviceOverrides` is the future device-local layer, applied over the server's values.
 */
export function resolveKeymap(
  serverKeys: RawKeysConfig,
  options: { host: KeymapHostKind; deviceOverrides?: RawKeysConfig },
): ResolvedKeymap {
  const layers = [
    serverKeys,
    ...(options.deviceOverrides === undefined ? [] : [options.deviceOverrides]),
  ];
  const problems: ConfigProblem[] = [];
  const prefix = prefixLayer(layers, problems);
  const bindings = bindingLayers(layers, problems);
  const direct = directLayers(layers, problems);

  const droppedPrefix = { value: false };
  const droppedBindings = new Set<ActionId>();
  /** The entries that apply right now: the file's valid ones unless a conflict dropped them. */
  const assignments = (): Assignment[] => {
    const list: Assignment[] = [
      {
        path: PREFIX_PATH,
        name: "the prefix",
        explicit: prefix !== undefined && !droppedPrefix.value,
        chord:
          prefix !== undefined && !droppedPrefix.value ? prefix.chord : parseChord(DEFAULT_PREFIX),
        drop: () => (droppedPrefix.value = true),
      },
    ];
    for (const action of ACTION_IDS) {
      const binding = bindings.get(action);
      const applied = binding !== undefined && !droppedBindings.has(action) ? binding : undefined;
      if (applied?.text === null) continue;
      list.push({
        path: `${BINDINGS_PATH}.${action}`,
        name: action,
        explicit: applied !== undefined,
        chord: applied?.chord ?? parseChord(DEFAULT_BINDINGS[action]),
        drop: () => droppedBindings.add(action),
      });
    }
    return list;
  };

  // A chord may not serve two actions. Every file entry in a conflict falls back to its
  // default, and a fallback can collide in turn, so repeat until nothing conflicts.
  while (true) {
    const conflicts = conflictsOf(assignments());
    const toDrop = conflicts.flatMap((group) => group.filter((entry) => entry.explicit));
    if (toDrop.length === 0) break;
    for (const group of conflicts) {
      const names = group.map((entry) => entry.name);
      for (const entry of group) {
        if (!entry.explicit) continue;
        entry.drop();
        const others = names.filter((name) => name !== entry.name).join(" and ");
        problems.push(
          errorAt(entry.path, `the chord "${formatChord(entry.chord)}" is also used by ${others}`),
        );
      }
    }
  }

  if (options.host === "browser") {
    for (const entry of assignments()) {
      if (entry.explicit && isBrowserOwned(entry.chord)) {
        problems.push({
          severity: "warning",
          path: entry.path,
          message: `the browser keeps "${formatChord(entry.chord)}" for itself, so the page may never see it`,
        });
      }
    }
  }

  const prefixText = prefix !== undefined && !droppedPrefix.value ? prefix.text : DEFAULT_PREFIX;
  const resolvedBindings: Record<ActionId, string | null> = { ...DEFAULT_BINDINGS };
  for (const action of ACTION_IDS) {
    const binding = bindings.get(action);
    resolvedBindings[action] =
      binding !== undefined && !droppedBindings.has(action)
        ? binding.text
        : DEFAULT_BINDINGS[action];
  }

  // Direct commands are a second chord space: they fire outside the prefix, so only another
  // direct command or the prefix chord itself can take the same press.
  const droppedDirect = new Set<DirectActionId>();
  const directAssignments = (): DirectAssignment[] =>
    DIRECT_ACTION_IDS.flatMap((action) => {
      const binding = direct.get(action);
      const applied = binding !== undefined && !droppedDirect.has(action) ? binding : undefined;
      if (applied?.text === null) return [];
      return [
        {
          action,
          path: `${DIRECT_PATH}.${action}`,
          explicit: applied !== undefined,
          chord: applied?.chord ?? parseModChord(DEFAULT_DIRECT_BINDINGS[action]),
        },
      ];
    });
  while (true) {
    const entries = directAssignments();
    const pair = firstDirectConflict(entries);
    if (pair === undefined) break;
    const explicit = pair.filter((entry) => entry.explicit);
    if (explicit.length === 0) break;
    for (const entry of explicit) {
      const other = pair.find((candidate) => candidate !== entry)!;
      droppedDirect.add(entry.action);
      problems.push(
        errorAt(
          entry.path,
          `the chord "${formatModChord(entry.chord)}" is also used by ${other.action}`,
        ),
      );
    }
  }
  // A direct chord on the prefix's own chord can never fire: the prefix is checked first. The
  // comparison resolves `mod` on both platforms, so `mod+n` and `ctrl+n` are one press on Linux.
  const prefixChord =
    prefix !== undefined && !droppedPrefix.value ? prefix.chord : parseChord(DEFAULT_PREFIX);
  const prefixKeys = new Set([formatChord(prefixChord)]);
  for (const entry of directAssignments()) {
    if (!directChordKeys(entry.chord).some((chord) => prefixKeys.has(chord))) continue;
    if (entry.explicit) {
      droppedDirect.add(entry.action);
      problems.push(
        errorAt(
          entry.path,
          `the chord "${formatModChord(entry.chord)}" is also used by the prefix`,
        ),
      );
    } else if (prefix !== undefined && !droppedPrefix.value) {
      problems.push(
        errorAt(
          PREFIX_PATH,
          `the chord "${formatChord(prefixChord)}" is also used by a direct command`,
        ),
      );
      droppedPrefix.value = true;
    }
  }
  if (options.host === "browser") {
    for (const entry of directAssignments()) {
      if (entry.explicit && isBrowserOwnedDirect(entry.chord)) {
        problems.push({
          severity: "warning",
          path: entry.path,
          message: `the browser keeps "${formatModChord(entry.chord)}" for itself, so the page may never see it`,
        });
      }
    }
  }
  const resolvedDirect: Record<DirectActionId, string | null> = { ...DEFAULT_DIRECT_BINDINGS };
  for (const action of DIRECT_ACTION_IDS) {
    const binding = direct.get(action);
    resolvedDirect[action] =
      binding !== undefined && !droppedDirect.has(action)
        ? binding.text
        : DEFAULT_DIRECT_BINDINGS[action];
  }

  return {
    prefix: droppedPrefix.value ? DEFAULT_PREFIX : prefixText,
    bindings: resolvedBindings,
    direct: resolvedDirect,
    problems,
  };
}

/** The prefix from the layers, last one wins; a broken entry falls back to the default. */
function prefixLayer(
  layers: readonly RawKeysConfig[],
  problems: ConfigProblem[],
): { text: string; chord: Chord } | undefined {
  let text: string | undefined;
  for (const layer of layers) {
    if (layer.prefix !== undefined) text = layer.prefix;
  }
  if (text === undefined) return undefined;
  try {
    return { text, chord: parseChord(text) };
  } catch (error) {
    problems.push(errorAt(PREFIX_PATH, messageOf(error)));
    return undefined;
  }
}

/**
 * Every layer's bindings, later layers overriding earlier ones. `""` and `null` are an explicit
 * unbind; the server already normalizes the former, a device override may still carry it.
 */
function bindingLayers(
  layers: readonly RawKeysConfig[],
  problems: ConfigProblem[],
): Map<ActionId, FileBinding> {
  const merged = mergeLayerEntries(layers, "bindings");
  const bindings = new Map<ActionId, FileBinding>();
  for (const [name, value] of merged) {
    const path = `${BINDINGS_PATH}.${name}`;
    if (!isActionId(name)) {
      problems.push(errorAt(path, `unknown action "${name}"`));
      continue;
    }
    if (value === null) {
      bindings.set(name, { text: null });
      continue;
    }
    if (typeof value !== "string") {
      problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
      continue;
    }
    if (value === "") {
      bindings.set(name, { text: null });
      continue;
    }
    try {
      bindings.set(name, { text: value, chord: parseChord(value) });
    } catch (error) {
      problems.push(errorAt(path, messageOf(error)));
    }
  }
  return bindings;
}

function directLayers(
  layers: readonly RawKeysConfig[],
  problems: ConfigProblem[],
): Map<DirectActionId, FileDirectBinding> {
  const merged = mergeLayerEntries(layers, "direct");
  const bindings = new Map<DirectActionId, FileDirectBinding>();
  for (const [name, value] of merged) {
    const path = `${DIRECT_PATH}.${name}`;
    if (!isDirectActionId(name)) {
      problems.push(errorAt(path, `unknown direct command "${name}"`));
      continue;
    }
    if (value === null) {
      bindings.set(name, { text: null });
      continue;
    }
    if (typeof value !== "string") {
      problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
      continue;
    }
    if (value === "") {
      bindings.set(name, { text: null });
      continue;
    }
    try {
      const chord = parseModChord(value);
      if (!hasCommandModifier(chord))
        problems.push(
          errorAt(path, `"${value}" needs mod, ctrl, meta or alt so typing is not captured`),
        );
      else bindings.set(name, { text: value, chord });
    } catch (error) {
      problems.push(errorAt(path, messageOf(error)));
    }
  }
  return bindings;
}

function mergeLayerEntries(
  layers: readonly RawKeysConfig[],
  field: "bindings" | "direct",
): Map<string, string | null> {
  const merged = new Map<string, string | null>();
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer[field] ?? {})) merged.set(name, value);
  }
  return merged;
}

function conflictsOf(assignments: Assignment[]): Assignment[][] {
  const byChord = new Map<string, Assignment[]>();
  for (const assignment of assignments) {
    const key = formatChord(assignment.chord);
    byChord.set(key, [...(byChord.get(key) ?? []), assignment]);
  }
  return [...byChord.values()].filter((group) => group.length > 1);
}

/** The actual chords a direct binding means, once `mod` becomes ctrl and meta. */
function directChordKeys(chord: ModChord): string[] {
  return [
    ...new Set([
      formatChord({
        code: chord.code,
        ctrl: chord.mod ? true : chord.ctrl,
        alt: chord.alt,
        shift: chord.shift,
        meta: chord.mod ? false : chord.meta,
      }),
      formatChord({
        code: chord.code,
        ctrl: chord.mod ? false : chord.ctrl,
        alt: chord.alt,
        shift: chord.shift,
        meta: chord.mod ? true : chord.meta,
      }),
    ]),
  ];
}

function firstDirectConflict(
  entries: readonly DirectAssignment[],
): [DirectAssignment, DirectAssignment] | undefined {
  const keys = entries.map((entry) => directChordKeys(entry.chord));
  for (let left = 0; left < entries.length; left++) {
    for (let right = left + 1; right < entries.length; right++) {
      if (keys[left]!.some((chord) => keys[right]!.includes(chord)))
        return [entries[left]!, entries[right]!];
    }
  }
  return undefined;
}

/**
 * A direct command fires before anything has focus, so a chord the browser reserves never reaches
 * the page. `mod` means ctrl or meta, and both are browser-owned on W/T/N and Tab; Alt is not.
 */
function isBrowserOwnedDirect(chord: ModChord): boolean {
  if (chord.alt) return false;
  if (!(chord.mod || chord.ctrl || chord.meta)) return false;
  return chord.code === "Tab" || ["KeyW", "KeyT", "KeyN"].includes(chord.code);
}

/**
 * Chords the browser handles before the page sees them: Ctrl or Cmd with W, T or N
 * (Ctrl+Shift+T included) and Ctrl+Tab. Alt gets a chord past the browser, so `alt+ctrl+w` stays
 * ours. A binding fires after the prefix, as its own key press without the prefix's modifiers, so
 * only the binding's own modifiers can make it browser-owned.
 */
function isBrowserOwned(chord: Chord): boolean {
  if (chord.alt) return false;
  if (chord.code === "Tab") return chord.ctrl;
  return (chord.ctrl || chord.meta) && ["KeyW", "KeyT", "KeyN"].includes(chord.code);
}

function errorAt(path: string, message: string): ConfigProblem {
  return { severity: "error", path, message };
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object" && value !== null) return "an object";
  if (value === null) return "null";
  return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

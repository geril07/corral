import {
  ACTION_IDS,
  DIRECT_ACTION_IDS,
  type ActionId,
  type DirectActionId,
  type ResolvedKeymap,
} from "./resolve-keymap.ts";
import {
  matchesChord,
  matchesModChord,
  parseChord,
  parseModChord,
  type Chord,
  type ModChord,
  type ModifierPlatform,
} from "./keymap.ts";

export interface KeyInput {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
}

export interface PrefixKeymap<Action> {
  /** `null` when the configured prefix is not a chord: nothing to arm, so no press is taken. */
  prefix: Chord | null;
  /** Chords that follow the prefix. */
  bindings: readonly { chord: Chord; action: Action }[];
}

/**
 * `bindings` maps config chord syntax (`c`, `shift+n`) to the action it runs after the prefix.
 * An unparseable chord is skipped rather than thrown: the resolver already reported it, and one
 * broken entry must not take the whole keymap down.
 */
export function createPrefixKeymap<Action>(
  prefix: string,
  bindings: Readonly<Record<string, Action>>,
): PrefixKeymap<Action> {
  return {
    prefix: tryParseChord(prefix) ?? null,
    bindings: Object.entries(bindings).flatMap(([chord, action]) => {
      const parsed = tryParseChord(chord);
      return parsed === undefined ? [] : [{ chord: parsed, action }];
    }),
  };
}

/** The effective keymap; an action the user unbound has no key. */
export function createConfigKeymap(keymap: ResolvedKeymap): PrefixKeymap<ActionId> {
  const bindings: Record<string, ActionId> = {};
  for (const action of ACTION_IDS) {
    const chord = keymap.bindings[action];
    if (chord !== null) bindings[chord] = action;
  }
  return createPrefixKeymap(keymap.prefix, bindings);
}

/** Commands that fire without the prefix, matched with the platform's `mod` key. */
export interface DirectKeymap<Action> {
  platform: ModifierPlatform;
  bindings: readonly { chord: ModChord; action: Action }[];
}

/** `bindings` maps config chord syntax (`mod+n`) to the direct command it runs; null is unbound. */
export function createDirectKeymap<Action>(
  bindings: Readonly<Record<string, Action | null>>,
  platform: ModifierPlatform,
): DirectKeymap<Action> {
  return {
    platform,
    bindings: Object.entries(bindings).flatMap(([chord, action]) => {
      if (action === null) return [];
      const parsed = tryParseModChord(chord);
      return parsed === undefined ? [] : [{ chord: parsed, action }];
    }),
  };
}

/** The effective direct commands; an action the user unbound has no chord. */
export function createConfigDirectKeymap(
  keymap: ResolvedKeymap,
  platform: ModifierPlatform,
): DirectKeymap<DirectActionId> {
  const bindings: Record<string, DirectActionId> = {};
  for (const action of DIRECT_ACTION_IDS) {
    const chord = keymap.direct[action];
    if (chord !== null) bindings[chord] = action;
  }
  return createDirectKeymap(bindings, platform);
}

/** A prefix or binding that does not parse: the caller skips it, the resolver already reported it. */
function tryParseChord(text: string): Chord | undefined {
  try {
    return parseChord(text);
  } catch {
    return undefined;
  }
}

function tryParseModChord(text: string): ModChord | undefined {
  try {
    return parseModChord(text);
  } catch {
    return undefined;
  }
}

export interface PrefixOutcome<Action> {
  armed: boolean;
  /** The key was part of prefix handling; the caller must not pass it on to the terminal. */
  handled: boolean;
  action?: Action;
}

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta"]);

/**
 * One key press in prefix mode. Outside it only the prefix chord is taken. Once armed, the next
 * key is taken whatever it is: a bound key runs its action, the prefix chord or any other key
 * just disarms. Modifier presses and IME composition are never touched.
 */
export function resolvePrefixKey<Action>(
  keymap: PrefixKeymap<Action>,
  armed: boolean,
  event: KeyInput,
): PrefixOutcome<Action> {
  if (event.isComposing || MODIFIER_KEYS.has(event.key)) return { armed, handled: false };
  if (!armed) {
    return keymap.prefix !== null && matchesChord(event, keymap.prefix)
      ? { armed: true, handled: true }
      : { armed: false, handled: false };
  }
  const binding = keymap.bindings.find(({ chord }) => matchesChord(event, chord));
  return binding
    ? { armed: false, handled: true, action: binding.action }
    : { armed: false, handled: true };
}

/**
 * One press with both keymaps: a direct command fires only outside prefix mode, so an armed
 * prefix keeps its next-key contract (and a direct chord cannot interrupt it). IME and bare
 * modifier presses are never commands, and the caller decides whether native terminals keep
 * their keys.
 */
export function resolveDirectKey<Action>(
  keymap: DirectKeymap<Action> | undefined,
  event: KeyInput,
): PrefixOutcome<Action> | undefined {
  if (keymap === undefined || event.isComposing || MODIFIER_KEYS.has(event.key)) return undefined;
  const binding = keymap.bindings.find(({ chord }) =>
    matchesModChord(event, chord, keymap.platform),
  );
  return binding === undefined
    ? undefined
    : { armed: false, handled: true, action: binding.action };
}

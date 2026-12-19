import {
  DEFAULT_NAMING_TIMEOUT_SECONDS,
  DEFAULT_SNOOZE_PRESETS,
  defaultAgentSettings,
  defaultWorktreeRoot,
  parseSnoozePreset,
  type AgentKind,
  type ConfigPatch,
  type ConfigProblem,
} from "@corral/protocol/config";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import type { SecretReader } from "../secrets/secret-store.ts";
import {
  canonicalProjectPath,
  isPlainObject,
  parseConfigFile,
  type ParsedConfigFile,
  type PrivateProfile,
} from "./config-file.ts";
import { expandHomePath } from "./home-path.ts";

/** `settings.json` changed under us: the caller's revision is stale. */
export class ConfigChangedError extends Error {
  constructor() {
    super("settings.json changed since it was read");
  }
}

/** `settings.json` exists but cannot be read or is not a JSON object; never overwrite it. */
export class ConfigInvalidError extends Error {}

/** The patched document would introduce errors the current one did not have. */
export class ConfigValidationError extends Error {
  readonly problems: ConfigProblem[];

  constructor(problems: ConfigProblem[]) {
    super("the patched settings do not pass validation");
    this.problems = problems;
  }
}

export interface ConfigUpdateRequest {
  /** The raw file bytes, or `undefined` when the file is missing. */
  bytes: Buffer | undefined;
  expectedRevision: string;
  patch: ConfigPatch;
  dataDir: string;
  hasDriver?: (kind: AgentKind) => boolean;
  secrets?: SecretReader;
}

export interface ConfigUpdateResult {
  text: string;
  revision: string;
  parsed: ParsedConfigFile;
  privateProfiles: PrivateProfile[];
}

/** The revision `ConfigState` publishes: the raw bytes' SHA-256, or the empty-bytes digest. */
export function configRevision(bytes: Buffer | undefined): string {
  return createHash("sha256")
    .update(bytes ?? Buffer.alloc(0))
    .digest("hex");
}

interface TouchedPath {
  path: string;
  /** Also match anything below `path`, for a section or entry replaced as a whole. */
  subtree: boolean;
}

/** The parts of the document the patch wrote, which the write-time stripping may touch. */
interface StripTargets {
  sections: Set<string>;
  agents: Set<string>;
  profiles: Set<string>;
  projects: Set<string>;
}

/**
 * Applies one `ConfigPatch` to the raw JSON object: never to the resolved `ClientConfig`, so
 * unknown sections and hand-edited values survive, and a section the patch omits is left exactly
 * as it was on disk.
 */
export function applyConfigUpdate(request: ConfigUpdateRequest): ConfigUpdateResult {
  const text = request.bytes?.toString("utf8");
  const revision = configRevision(request.bytes);
  let document: Record<string, unknown> = {};
  if (text !== undefined) {
    try {
      document = JSON.parse(text);
    } catch {
      throw new ConfigInvalidError("settings.json is not valid JSON");
    }
    if (!isPlainObject(document)) {
      throw new ConfigInvalidError("settings.json must hold a JSON object");
    }
  }
  if (revision !== request.expectedRevision) throw new ConfigChangedError();

  const before = parseConfigFile(
    text ?? "{}",
    request.dataDir,
    request.hasDriver,
    [],
    request.secrets,
  );
  const beforeErrors = before.problems.filter((problem) => problem.severity === "error");

  const extraProblems: ConfigProblem[] = [];
  const targets: StripTargets = {
    sections: new Set(),
    agents: new Set(),
    profiles: new Set(),
    projects: new Set(),
  };
  const { doc, touched } = applyPatch(document, request.patch, targets, extraProblems);
  const afterText = JSON.stringify(doc);
  const afterPrivateProfiles: PrivateProfile[] = [];
  const after = parseConfigFile(
    afterText,
    request.dataDir,
    request.hasDriver,
    afterPrivateProfiles,
    request.secrets,
  );
  const afterErrors = [
    ...after.problems.filter((problem) => problem.severity === "error"),
    ...extraProblems,
  ];

  const blocking = blockingErrors(beforeErrors, afterErrors, touched);
  if (blocking.length > 0) throw new ConfigValidationError(blocking);

  stripDefaults(doc, request.dataDir, targets);
  const formatted = `${JSON.stringify(doc, null, 2)}\n`;
  return {
    text: formatted,
    revision: configRevision(Buffer.from(formatted, "utf8")),
    parsed: after,
    privateProfiles: afterPrivateProfiles,
  };
}

function signature(problem: ConfigProblem): string {
  return JSON.stringify([problem.path, problem.message]);
}

/**
 * A post-patch error blocks the write when it is new in the multiset of `(path, message)` pairs,
 * or when it sits on a path the patch touched. Errors that were already there in untouched
 * sections therefore never deadlock an unrelated fix, while a cross-section break such as
 * disabling an agent a profile uses still counts as new.
 */
function blockingErrors(
  beforeErrors: readonly ConfigProblem[],
  afterErrors: readonly ConfigProblem[],
  touched: readonly TouchedPath[],
): ConfigProblem[] {
  const before = count(beforeErrors);
  const after = count(afterErrors);
  const blocked: ConfigProblem[] = [];
  const seen = new Set<string>();
  for (const problem of afterErrors) {
    const key = signature(problem);
    if (seen.has(key)) continue;
    const increased = (after.get(key) ?? 0) > (before.get(key) ?? 0);
    if (increased || touched.some((entry) => matchesTouched(problem.path, entry))) {
      seen.add(key);
      blocked.push(problem);
    }
  }
  return blocked;
}

function count(problems: readonly ConfigProblem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const problem of problems) {
    const key = signature(problem);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function matchesTouched(path: string, entry: TouchedPath): boolean {
  return path === entry.path || (entry.subtree && path.startsWith(`${entry.path}.`));
}

function applyPatch(
  document: Record<string, unknown>,
  patch: ConfigPatch,
  targets: StripTargets,
  extraProblems: ConfigProblem[],
): { doc: Record<string, unknown>; touched: TouchedPath[] } {
  const doc = structuredClone(document);
  const touched: TouchedPath[] = [];

  if (patch.tasks !== undefined) {
    if (patch.tasks === null) {
      delete doc["tasks"];
      touched.push({ path: "tasks", subtree: true });
    } else if (writesAnyField(patch.tasks)) {
      targets.sections.add("tasks");
      const target = objectAt(doc, "tasks", touched, "tasks");
      mergeFields(target, patch.tasks, "tasks", touched);
    }
  }
  if (patch.naming !== undefined) {
    if (patch.naming === null) {
      delete doc["naming"];
      touched.push({ path: "naming", subtree: true });
    } else if (writesAnyField(patch.naming)) {
      targets.sections.add("naming");
      const target = objectAt(doc, "naming", touched, "naming");
      mergeFields(target, patch.naming, "naming", touched);
    }
  }
  if (patch.snooze !== undefined) {
    if (patch.snooze === null) {
      delete doc["snooze"];
      touched.push({ path: "snooze", subtree: true });
    } else if (writesAnyField(patch.snooze)) {
      targets.sections.add("snooze");
      const target = objectAt(doc, "snooze", touched, "snooze");
      mergeFields(target, patch.snooze, "snooze", touched);
      // A rewritten list may keep the same per-index error as the old one (say index 0 is still
      // invalid), which the multiset sees as unchanged; the touched subtree blocks it instead.
      if (Array.isArray(patch.snooze.presets)) {
        touched.push({ path: "snooze.presets", subtree: true });
      }
    }
  }
  if (patch.editor !== undefined) {
    if (patch.editor === null) {
      delete doc["editor"];
      touched.push({ path: "editor", subtree: true });
    } else if (writesAnyField(patch.editor)) {
      targets.sections.add("editor");
      const target = objectAt(doc, "editor", touched, "editor");
      mergeFields(target, patch.editor, "editor", touched);
    }
  }
  if (patch.agents !== undefined) {
    if (patch.agents === null) {
      delete doc["agents"];
      touched.push({ path: "agents", subtree: true });
    } else {
      const entries = Object.entries(patch.agents).filter(
        ([, value]) => value !== undefined && (value === null || writesAnyField(value)),
      );
      if (entries.length > 0) {
        targets.sections.add("agents");
        const agents = objectAt(doc, "agents", touched, "agents");
        for (const [kind, value] of entries) {
          if (value === undefined) continue;
          const base = `agents.${kind}`;
          if (value === null) {
            delete agents[kind];
            touched.push({ path: base, subtree: true });
            continue;
          }
          targets.agents.add(kind);
          const entry = objectAt(agents, kind, touched, base);
          // An unknown kind or a broken entry is reported at `base` itself; a field patch inside it
          // must still see that pre-existing entry error and be refused.
          touched.push({ path: base, subtree: false });
          mergeFields(entry, value, base, touched);
          if (Array.isArray(value.args)) touched.push({ path: `${base}.args`, subtree: true });
          if (Array.isArray(value.env)) touched.push({ path: `${base}.env`, subtree: true });
        }
      }
    }
  }
  if (patch.agentEnv !== undefined) {
    touched.push({ path: "agentEnv", subtree: true });
    if (patch.agentEnv === null) {
      delete doc["agentEnv"];
    } else {
      targets.sections.add("agentEnv");
      doc["agentEnv"] = patch.agentEnv;
    }
  }
  if (patch.projects !== undefined) {
    if (patch.projects === null) {
      delete doc["projects"];
      touched.push({ path: "projects", subtree: true });
    } else {
      const entries = Object.entries(patch.projects).filter(
        ([, value]) => value !== undefined && (value === null || writesAnyField(value)),
      );
      if (entries.length > 0) {
        targets.sections.add("projects");
        const projects = objectAt(doc, "projects", touched, "projects");
        for (const [inputKey, value] of entries) {
          if (value === undefined) continue;
          // Keep the key already on disk when the two paths are the same repository, so a symlinked
          // entry is updated in place instead of being renamed or duplicated.
          const rawKey = matchProjectKey(projects, inputKey);
          const base = `projects."${rawKey}"`;
          if (value === null) {
            delete projects[rawKey];
            touched.push({ path: base, subtree: true });
            continue;
          }
          targets.projects.add(rawKey);
          const entry = objectAt(projects, rawKey, touched, base);
          // An invalid key (a relative path, say) is reported at `base` itself; a field patch inside
          // it must still see that pre-existing entry error and be refused.
          touched.push({ path: base, subtree: false });
          mergeFields(entry, value, base, touched);
        }
      }
    }
  }
  if (patch.profiles !== undefined) {
    if (patch.profiles === null) {
      delete doc["profiles"];
      touched.push({ path: "profiles", subtree: true });
    } else {
      const entries = Object.entries(patch.profiles).filter(
        ([, value]) => value !== undefined && (value === null || writesAnyField(value)),
      );
      if (entries.length > 0) {
        targets.sections.add("profiles");
        const profiles = objectAt(doc, "profiles", touched, "profiles");
        for (const [id, value] of entries) {
          if (value === undefined) continue;
          const base = `profiles.${id}`;
          touched.push({ path: base, subtree: true });
          if (value === null) {
            delete profiles[id];
            continue;
          }
          targets.profiles.add(id);
          profiles[id] = normalizeProfile(value);
        }
      }
    }
  }
  if (patch.keys !== undefined) {
    if (patch.keys === null) {
      delete doc["keys"];
      touched.push({ path: "keys", subtree: true });
    } else if (writesAnyField(patch.keys)) {
      targets.sections.add("keys");
      const keys = objectAt(doc, "keys", touched, "keys");
      if (patch.keys.prefix !== undefined) {
        touched.push({ path: "keys.prefix", subtree: false });
        if (patch.keys.prefix === null) delete keys["prefix"];
        else keys["prefix"] = patch.keys.prefix;
      }
      applyKeyMap(keys, "bindings", patch.keys.bindings, touched, extraProblems);
      applyKeyMap(keys, "direct", patch.keys.direct, touched, extraProblems);
    }
  }
  return { doc, touched };
}

/**
 * True when a patch object writes or deletes at least one field. An empty patch (`{}`, or every
 * field `undefined`) writes nothing, so its section must not join the stripping.
 */
function writesAnyField(fields: object): boolean {
  return Object.values(fields).some((value) => value !== undefined);
}

/** A hand-edited non-object where the patch writes an object is treated as `{}`, never spread. */
function objectAt(
  parent: Record<string, unknown>,
  key: string,
  touched: TouchedPath[],
  path: string,
): Record<string, unknown> {
  const existing = parent[key];
  if (isPlainObject(existing)) return existing;
  const target: Record<string, unknown> = {};
  parent[key] = target;
  if (existing !== undefined) touched.push({ path, subtree: true });
  return target;
}

function mergeFields(
  target: Record<string, unknown>,
  fields: Record<string, unknown>,
  base: string,
  touched: TouchedPath[],
): void {
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    touched.push({ path: `${base}.${key}`, subtree: false });
    if (value === null) delete target[key];
    else target[key] = value;
  }
}

function normalizeProfile(input: {
  name: string;
  agent: string;
  model?: string | null | undefined;
  provider?: string | null | undefined;
  env?: Record<string, unknown>[] | undefined;
  command?: string | null | undefined;
  args?: string[] | undefined;
  enabled?: boolean | undefined;
  accentColor?: string | null | undefined;
}): Record<string, unknown> {
  // Keep the env entry objects verbatim: a stray `value` must reach the validator and become a
  // problem, not be silently stripped here.
  const profile: Record<string, unknown> = { name: input.name, agent: input.agent };
  if (input.model !== undefined && input.model !== null) profile["model"] = input.model;
  if (input.provider !== undefined && input.provider !== null) profile["provider"] = input.provider;
  if (input.command !== undefined && input.command !== null) profile["command"] = input.command;
  if (input.env !== undefined) profile["env"] = input.env;
  if (input.args !== undefined) profile["args"] = [...input.args];
  if (input.enabled !== undefined) profile["enabled"] = input.enabled;
  if (input.accentColor !== undefined && input.accentColor !== null)
    profile["accentColor"] = input.accentColor;
  return profile;
}

function matchProjectKey(existing: Record<string, unknown>, inputKey: string): string {
  const canonical = canonicalProjectPath(inputKey);
  const wanted = "path" in canonical ? canonical.path : inputKey;
  for (const key of Object.keys(existing)) {
    const resolved = canonicalProjectPath(key);
    if ("path" in resolved && resolved.path === wanted) return key;
  }
  return inputKey;
}

function applyKeyMap(
  keys: Record<string, unknown>,
  name: "bindings" | "direct",
  patch: Record<string, { set: string } | { unbind: true } | { reset: true }> | null | undefined,
  touched: TouchedPath[],
  problems: ConfigProblem[],
): void {
  if (patch === undefined) return;
  const base = `keys.${name}`;
  if (patch === null) {
    delete keys[name];
    touched.push({ path: base, subtree: true });
    return;
  }
  const target = objectAt(keys, name, touched, base);
  for (const [key, change] of Object.entries(patch)) {
    const path = `${base}.${key}`;
    touched.push({ path, subtree: false });
    if ("set" in change) {
      if (change.set === "") {
        problems.push({
          severity: "error",
          path,
          message: "use unbind instead of an empty chord",
        });
        continue;
      }
      target[key] = change.set;
    } else if ("unbind" in change) {
      target[key] = null;
    } else {
      delete target[key];
    }
  }
}

/**
 * Strips only what the patch wrote: a section the patch omitted keeps whatever the file had,
 * including a default-equal value the user put there by hand.
 */
function stripDefaults(doc: Record<string, unknown>, dataDir: string, targets: StripTargets): void {
  const { sections } = targets;
  if (sections.has("tasks")) {
    stripFields(doc, "tasks", {
      agent: null,
      profile: null,
      model: null,
      workspace: "main-worktree",
      branchPrefix: "",
      slugMode: "title",
    });
    stripWorktreeRoot(doc, dataDir);
  }
  if (sections.has("naming")) {
    stripFields(doc, "naming", {
      profile: null,
      agent: null,
      model: null,
      timeoutSeconds: DEFAULT_NAMING_TIMEOUT_SECONDS,
    });
  }
  if (sections.has("editor")) pruneEmpty(doc, "editor");
  if (sections.has("snooze")) stripSnooze(doc);
  if (sections.has("agents")) stripAgents(doc, targets.agents);
  if (sections.has("agentEnv") && Array.isArray(doc["agentEnv"]) && doc["agentEnv"].length === 0)
    delete doc["agentEnv"];
  // Projects layer over `tasks`: an explicit value equal to a built-in default may be exactly the
  // intent (e.g. `workspace: "main-worktree"` over a global `new-worktree`), so only empty
  // entries are pruned, never a field.
  if (sections.has("projects")) pruneEmptyEntries(doc, "projects", targets.projects);
  if (sections.has("profiles")) stripProfiles(doc, targets.profiles);
  if (sections.has("keys")) stripKeys(doc);
}

function stripFields(
  doc: Record<string, unknown>,
  section: string,
  defaults: Record<string, unknown>,
): void {
  const value = doc[section];
  if (!isPlainObject(value)) return;
  for (const [field, fallback] of Object.entries(defaults)) {
    if (value[field] === fallback) delete value[field];
  }
  if (Object.keys(value).length === 0) delete doc[section];
}

/**
 * `tasks.worktreeRoot` compares by meaning, not spelling: `~`, a trailing separator and `.`/`..`
 * segments all name the same directory, so a hand-written default-equal value is still stripped.
 */
function stripWorktreeRoot(doc: Record<string, unknown>, dataDir: string): void {
  const value = doc["tasks"];
  if (!isPlainObject(value)) return;
  const root = value["worktreeRoot"];
  if (typeof root !== "string") return;
  if (expandHomePath(root, homedir()) !== expandHomePath(defaultWorktreeRoot(dataDir), homedir())) {
    return;
  }
  delete value["worktreeRoot"];
  if (Object.keys(value).length === 0) delete doc["tasks"];
}

function stripSnooze(doc: Record<string, unknown>): void {
  const value = doc["snooze"];
  if (!isPlainObject(value)) return;
  const presets = value["presets"];
  if (Array.isArray(presets)) {
    const parsed = presets.map((entry) =>
      typeof entry === "string" ? parseSnoozePreset(entry) : undefined,
    );
    if (
      parsed.every((entry) => entry !== undefined) &&
      JSON.stringify(parsed) === JSON.stringify(DEFAULT_SNOOZE_PRESETS)
    ) {
      delete value["presets"];
    }
  }
  if (Object.keys(value).length === 0) delete doc["snooze"];
}

function stripAgents(doc: Record<string, unknown>, kinds: ReadonlySet<string>): void {
  const value = doc["agents"];
  if (!isPlainObject(value)) return;
  const defaults: Record<string, ReturnType<typeof defaultAgentSettings>[AgentKind]> =
    defaultAgentSettings();
  for (const kind of kinds) {
    const entry = value[kind];
    if (!isPlainObject(entry)) continue;
    const fallback = defaults[kind];
    if (fallback === undefined) continue;
    if (entry["enabled"] === fallback.enabled.value) delete entry["enabled"];
    if (entry["command"] === fallback.command.value) delete entry["command"];
    if (entry["displayName"] === null || entry["displayName"] === "") delete entry["displayName"];
    if (entry["accentColor"] === null || entry["accentColor"] === "") delete entry["accentColor"];
    if (Array.isArray(entry["args"]) && entry["args"].length === 0) delete entry["args"];
    if (Array.isArray(entry["env"]) && entry["env"].length === 0) delete entry["env"];
    if (Object.keys(entry).length === 0) delete value[kind];
  }
  if (Object.keys(value).length === 0) delete doc["agents"];
}

function stripProfiles(doc: Record<string, unknown>, ids: ReadonlySet<string>): void {
  const value = doc["profiles"];
  if (!isPlainObject(value)) return;
  for (const id of ids) {
    const entry = value[id];
    if (!isPlainObject(entry)) continue;
    if (entry["enabled"] === true) delete entry["enabled"];
    if (Array.isArray(entry["args"]) && entry["args"].length === 0) delete entry["args"];
    if (Array.isArray(entry["env"]) && entry["env"].length === 0) delete entry["env"];
  }
  if (Object.keys(value).length === 0) delete doc["profiles"];
}

function stripKeys(doc: Record<string, unknown>): void {
  const value = doc["keys"];
  if (!isPlainObject(value)) return;
  for (const name of ["bindings", "direct"]) {
    const map = value[name];
    if (isPlainObject(map) && Object.keys(map).length === 0) delete value[name];
  }
  if (Object.keys(value).length === 0) delete doc["keys"];
}

function pruneEmpty(doc: Record<string, unknown>, section: string): void {
  const value = doc[section];
  if (isPlainObject(value) && Object.keys(value).length === 0) delete doc[section];
}

function pruneEmptyEntries(
  doc: Record<string, unknown>,
  section: string,
  keys: ReadonlySet<string>,
): void {
  const value = doc[section];
  if (!isPlainObject(value)) return;
  for (const key of keys) {
    const entry = value[key];
    if (isPlainObject(entry) && Object.keys(entry).length === 0) delete value[key];
  }
  if (Object.keys(value).length === 0) delete doc[section];
}

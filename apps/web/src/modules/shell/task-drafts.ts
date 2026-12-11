import { AGENTS } from "@corral/client/session-state";
import type { ChatVariantChoice } from "@corral/protocol/chat";
import type { CreateTaskInput } from "@corral/protocol/rpc";
import type { LaunchSelection } from "../sessions/index.ts";
import { emptyTaskComposerDraft, type TaskComposerDraft } from "../tasks/index.ts";
import { recordOf } from "./json-record.ts";

/** A composer field matched the trimmed text the create sent; an absent field sent nothing. */
function sentField(value: string | undefined, field: string | undefined): boolean {
  return field !== undefined && value?.trim() === field;
}

/**
 * A New task draft: the composer's content and a tab in the working area's main group. The server
 * owns no draft and receives none; the app keeps one per project on this device, so New task
 * returns to what was typed.
 */
export interface TaskDraft {
  /** Client-only identity. The draft never reaches the server and has no URL. */
  id: string;
  /**
   * Local incarnation. A draft discarded and opened again for the same project is a new draft,
   * so a create that lands late cannot clear or select for the one that replaced it.
   */
  key: number;
  composer: TaskComposerDraft;
}

let nextKey = 0;

/** OpenCode's fallback for a context where `randomUUID` is missing or refused. */
function fallbackId(): string {
  return Math.random().toString(16).slice(2);
}

/**
 * A client-only id. `crypto.randomUUID` is secure-context only, and the server has a `--host`
 * option, so the app is reachable over a LAN address where the browser withholds it.
 */
function idOf(): string {
  const crypto = globalThis.crypto;
  if (crypto === undefined || typeof crypto.randomUUID !== "function") return fallbackId();
  if (typeof globalThis.isSecureContext === "boolean" && !globalThis.isSecureContext)
    return fallbackId();
  try {
    return crypto.randomUUID();
  } catch {
    return fallbackId();
  }
}

/** A draft for `projectId` with nothing typed and the launch the composer opened with pinned. */
export function newTaskDraft(
  projectId: string | null,
  agent: LaunchSelection | undefined,
  surface?: TaskComposerDraft["surface"],
): TaskDraft {
  nextKey += 1;
  return {
    id: idOf(),
    key: nextKey,
    composer: { ...emptyTaskComposerDraft(projectId), agent, surface },
  };
}

/** The draft a stored record resumes: a fresh incarnation, so it owns no in-flight create. */
export function resumedTaskDraft(id: string, composer: TaskComposerDraft): TaskDraft {
  nextKey += 1;
  return { id, key: nextKey, composer };
}

/**
 * The project's draft, if one is open. T3 keeps one draft per project and reuses it, so there is
 * never a second one to choose between (`updateDraftComposer` keeps that invariant).
 */
export function draftForProject(
  drafts: readonly TaskDraft[],
  projectId: string | null,
): TaskDraft | undefined {
  return drafts.find((draft) => draft.composer.projectId === projectId);
}

/** The drafts after one composer edit, and the draft the composer must show when it had to move. */
export interface DraftComposerUpdate {
  drafts: readonly TaskDraft[];
  /** The project's existing draft the composer switches to instead of taking the project. */
  openId?: string;
}

/**
 * The drafts with `id`'s composer replaced. One draft per project, and a draft with content is
 * never dropped: a composer that moves to a project another draft already names takes that
 * project only when its draft is empty, as T3 rehomes the draft to its project key. When the other
 * draft has text, the edit cannot take the project, so the composer opens that draft and this one
 * keeps its own project, strip position and text.
 */
export function updateDraftComposer(
  drafts: readonly TaskDraft[],
  id: string,
  composer: TaskComposerDraft,
): DraftComposerUpdate {
  if (!drafts.some((draft) => draft.id === id)) return { drafts };
  const target = drafts.find(
    (draft) => draft.id !== id && draft.composer.projectId === composer.projectId,
  );
  if (target === undefined) {
    return {
      drafts: drafts.map((draft) => (draft.id === id ? { ...draft, composer } : draft)),
    };
  }
  if (draftHasContent(target)) return { drafts, openId: target.id };
  return {
    drafts: drafts.flatMap((draft) => {
      if (draft.id === id) return [{ ...draft, composer }];
      return draft.id === target.id ? [] : [draft];
    }),
  };
}

/**
 * Whether the draft is worth keeping. A draft with nothing typed is not written, so it disappears
 * when it is closed or the page reloads; choices alone do not make it a draft.
 */
export function draftHasContent(draft: Pick<TaskDraft, "composer">): boolean {
  const { composer } = draft;
  return (
    composer.prompt.trim() !== "" ||
    (composer.title?.trim() ?? "") !== "" ||
    (composer.branchName?.trim() ?? "") !== "" ||
    (composer.worktreeDirectory?.trim() ?? "") !== ""
  );
}

/**
 * The Undo snapshot after a successful create sent `input`. Only the fields the payload carried
 * are spent: an unrelated create in the same project leaves the snapshot whole, and a Terminal
 * create keeps a Chat prompt it never sent.
 */
export function remainingDiscardedDraft(
  draft: TaskDraft,
  input: CreateTaskInput,
): TaskDraft | undefined {
  const { composer } = draft;
  if (composer.projectId !== input.projectId) return draft;

  const { workspace } = input;
  const promptConsumed = input.prompt !== undefined && sentField(composer.prompt, input.prompt);
  const titleConsumed = sentField(composer.title, input.title);
  const branchConsumed =
    workspace.type === "new-branch" && sentField(composer.branchName, workspace.branch);
  const directoryConsumed =
    "directory" in workspace && sentField(composer.worktreeDirectory, workspace.directory);
  if (!promptConsumed && !titleConsumed && !branchConsumed && !directoryConsumed) return draft;

  const prompt = promptConsumed ? "" : composer.prompt;
  const remaining: TaskDraft = {
    ...draft,
    composer: {
      ...composer,
      prompt,
      // A Chat prompt the create did not send stays visible as Chat, whatever surface it opened.
      surface: prompt.trim() === "" ? composer.surface : "chat",
      title: titleConsumed ? undefined : composer.title,
      branchName: branchConsumed ? undefined : composer.branchName,
      worktreeDirectory: directoryConsumed ? undefined : composer.worktreeDirectory,
    },
  };
  return draftHasContent(remaining) ? remaining : undefined;
}

interface StoredDraft {
  id: string;
  composer: TaskComposerDraft;
}

interface StoredDrafts {
  version: 1;
  drafts: StoredDraft[];
}

/** The device-local document: only drafts with something typed, in their strip order. */
export function serializeDrafts(drafts: readonly TaskDraft[]): string {
  const stored: StoredDrafts = {
    version: 1,
    drafts: drafts
      .filter(draftHasContent)
      .map(({ id, composer }) => ({ id, composer: storedComposer(composer) })),
  };
  return JSON.stringify(stored);
}

function storedComposer(composer: TaskComposerDraft): TaskComposerDraft {
  return {
    projectId: composer.projectId,
    prompt: composer.prompt,
    agent: composer.agent,
    workspaceKey: composer.workspaceKey,
    baseBranch: composer.baseBranch,
    surface: composer.surface,
    title: composer.title,
    branchName: composer.branchName,
    worktreeDirectory: composer.worktreeDirectory,
  };
}

/** A stored record, or `undefined` when it is absent, another version or malformed. */
export function parseDrafts(raw: string | null): TaskDraft[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const record = recordOf(parsed);
  if (record === undefined) return undefined;
  if (record["version"] !== 1 || !Array.isArray(record["drafts"])) return undefined;
  // One draft per project, first entry wins: a record written by hand or by an older build must
  // not resume two drafts that New task could never choose between.
  const projects = new Set<string | null>();
  return record["drafts"].flatMap((value) => {
    const entry = recordOf(value);
    if (entry === undefined) return [];
    const id = entry["id"];
    const composer = readComposer(entry);
    if (typeof id !== "string" || id === "" || composer === undefined) return [];
    const draft = resumedTaskDraft(id, composer);
    // The store only holds drafts with something typed; an empty entry is not resumed.
    if (!draftHasContent(draft) || projects.has(draft.composer.projectId)) return [];
    projects.add(draft.composer.projectId);
    return [draft];
  });
}

function readComposer(entry: Record<string, unknown>): TaskComposerDraft | undefined {
  const composer = recordOf(entry["composer"]);
  if (composer === undefined) return undefined;
  const projectId = composer["projectId"];
  const prompt = composer["prompt"];
  if (projectId !== null && typeof projectId !== "string") return undefined;
  if (typeof prompt !== "string") return undefined;
  const workspaceKey = composer["workspaceKey"];
  const baseBranch = composer["baseBranch"];
  const surface = composer["surface"];
  const title = composer["title"];
  const branchName = composer["branchName"];
  const worktreeDirectory = composer["worktreeDirectory"];
  if (
    !isOptionalString(workspaceKey) ||
    !isOptionalString(baseBranch) ||
    !isOptionalView(surface) ||
    !isOptionalString(title) ||
    !isOptionalString(branchName) ||
    !isOptionalString(worktreeDirectory)
  )
    return undefined;
  const agent = readLaunchSelection(composer["agent"]);
  return {
    projectId,
    prompt,
    agent,
    workspaceKey,
    baseBranch,
    surface,
    title,
    branchName,
    worktreeDirectory,
  };
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalView(value: unknown): value is TaskComposerDraft["surface"] {
  return value === undefined || value === "chat" || value === "terminal";
}

/** A pinned launch survives a reload; an unknown agent or a malformed profile is dropped. */
function readLaunchSelection(value: unknown): LaunchSelection | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const kind = AGENTS.find((agent) => agent === record["kind"]);
  const model = record["model"];
  if (kind === undefined || typeof model !== "string") return undefined;
  const acpAgent = readAcpAgent(record["acpAgent"]);
  if (acpAgent === undefined) return undefined;
  let expectedModel: LaunchSelection["expectedModel"];
  if (record["expectedModel"] !== undefined) {
    expectedModel = readChatModelRef(record["expectedModel"]);
    if (expectedModel === undefined) return undefined;
  }
  let thinking: LaunchSelection["thinking"];
  if (record["thinking"] !== undefined) {
    thinking = readLaunchThinking(record["thinking"]);
    if (thinking === undefined) return undefined;
  }
  const extras = { expectedModel, thinking };
  if (acpAgent !== null) {
    if (kind !== "acp" || record["profile"] !== null) return undefined;
    return { kind, profile: null, acpAgent, model, ...extras };
  }
  if (kind === "acp") return undefined;
  if (record["profile"] === null) return { kind, profile: null, model, ...extras };
  const profile = recordOf(record["profile"]);
  if (profile === undefined) return undefined;
  const { id, name, revision, model: profileModel, provider } = profile;
  if (typeof id !== "string" || typeof name !== "string" || typeof revision !== "string")
    return undefined;
  if (profileModel !== null && typeof profileModel !== "string") return undefined;
  if (provider !== null && typeof provider !== "string") return undefined;
  return {
    kind,
    profile: { id, name, revision, model: profileModel, provider },
    model,
    ...extras,
  };
}

function readChatModelRef(value: unknown): { provider: string | null; id: string } | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const provider = record["provider"];
  const id = record["id"];
  if (provider !== null && typeof provider !== "string") return undefined;
  if (typeof id !== "string" || id === "") return undefined;
  return { provider: typeof provider === "string" ? provider : null, id };
}

/** A draft's whole reasoning choice: the level or named variant, and explicit Default. */
function readLaunchThinking(value: unknown): LaunchSelection["thinking"] | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const model = readChatModelRef(record["model"]);
  if (model === undefined) return undefined;
  const level = record["level"];
  if (level !== undefined && typeof level !== "string") return undefined;
  let variant: ChatVariantChoice | undefined;
  if (record["variant"] !== undefined) {
    const raw = recordOf(record["variant"]);
    if (raw === undefined) return undefined;
    if (raw["kind"] === "default") variant = { kind: "default" };
    else if (raw["kind"] === "named" && typeof raw["name"] === "string" && raw["name"] !== "")
      variant = { kind: "named", name: raw["name"] };
    else return undefined;
  }
  const remembered = record["remembered"];
  if (remembered !== undefined && typeof remembered !== "boolean") return undefined;
  return {
    model,
    ...(level === undefined ? {} : { level }),
    ...(variant === undefined ? {} : { variant }),
    ...(remembered === undefined ? {} : { remembered }),
  };
}

/** A configured ACP entry as a draft stored it: `null` for a built-in launch, else its id and label. */
function readAcpAgent(value: unknown): { id: string; label: string } | null | undefined {
  if (value === undefined || value === null) return null;
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const { id, label } = record;
  return typeof id === "string" && typeof label === "string" ? { id, label } : undefined;
}

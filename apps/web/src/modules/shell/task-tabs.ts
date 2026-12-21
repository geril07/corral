import { AgentKind } from "@corral/protocol/config";
import type { Session, Task, TerminalInfo } from "@corral/protocol/rpc";
import { labelPathsByBasename } from "../../common/lib/file-labels.ts";
import { recordOf } from "./json-record.ts";

/** A device-local layout; the server owns the sessions, not their presentation. */
export type TaskTabKind = "session" | "changes" | "files" | "file" | "terminal" | "subagent";
export type TaskTabGroup = "main" | "companion";

/** The narrowest a group gets; a strip with one tab still fits, and the split stays free. */
export const COMPANION_MIN_WIDTH = 160;
export const COMPANION_DEFAULT_WIDTH = 600;
export const COMPANION_MAX_WIDTH = 900;

export interface TaskTab {
  kind: TaskTabKind;
  /** `session` only, and the parent session of a `subagent` tab. */
  sessionId?: string;
  /** `file` only. */
  path?: string;
  /** `file` only: single-click preview tab replaced by the next preview open; absent when pinned. */
  preview?: boolean;
  /** `terminal` only: an in-memory terminal owned by this task. */
  terminalId?: string;
  /** `subagent` only: the child conversation of `sessionId` this tab shows. */
  subagentId?: string;
  /** `subagent` only: the strip label, so a restored tab names itself before its child loads. */
  title?: string;
  /** `subagent` only: the provider mark on the tab. */
  agentKind?: AgentKind;
  group: TaskTabGroup;
}

export interface TaskTabLayout {
  tabs: readonly TaskTab[];
  /** The selected tab of each group, including a temporarily hidden group. */
  active: { main?: string; companion?: string };
  focused: TaskTabGroup;
  expanded: TaskTabGroup | null;
  companionWidth: number;
}

export type FileOpenLocation = "beside" | "current";

/** The canonical id of a file tab; the session scope joins the id only when it differs. */
export function fileTabId(path: string, sessionId?: string): string {
  return sessionId === undefined || sessionId === "" ? `file:${path}` : `file:${sessionId}:${path}`;
}

export function tabId(tab: TaskTab): string {
  if (tab.kind === "session") return `session:${tab.sessionId ?? ""}`;
  if (tab.kind === "changes") return "changes";
  if (tab.kind === "files") return "files";
  if (tab.kind === "terminal") return `terminal:${tab.terminalId ?? ""}`;
  if (tab.kind === "subagent") return `subagent:${tab.sessionId ?? ""}:${tab.subagentId ?? ""}`;
  return fileTabId(tab.path ?? "", tab.kind === "file" ? tab.sessionId : undefined);
}

/**
 * Where a workspace file target opens: `beside` puts it in the other group, `current` in the
 * focused group; an alternate click picks the opposite of the configured location.
 */
export function fileTargetGroup(
  focused: TaskTabGroup,
  openLocation: FileOpenLocation,
  alternate: boolean,
): TaskTabGroup {
  const other: TaskTabGroup = focused === "main" ? "companion" : "main";
  const preferred: TaskTabGroup = openLocation === "beside" ? other : focused;
  if (!alternate) return preferred;
  return preferred === "main" ? "companion" : "main";
}

/**
 * Opens a file tab once per canonical path and scope. An existing tab is focused where it lives;
 * an explicit alternate target moves it into that group instead of duplicating it. An existing
 * preview tab is pinned by the explicit open, while a new path always opens its own pinned tab
 * instead of replacing an unrelated preview.
 */
export function openFileTabLayout(
  layout: TaskTabLayout,
  file: { path: string; sessionId?: string | undefined },
  group: TaskTabGroup,
  options: { moveExisting?: boolean } = {},
): TaskTabLayout {
  const candidate: TaskTab = {
    kind: "file",
    path: file.path,
    ...(file.sessionId === undefined || file.sessionId === "" ? {} : { sessionId: file.sessionId }),
    group,
  };
  const id = tabId(candidate);
  const existing = layout.tabs.find((tab) => tabId(tab) === id);
  if (existing !== undefined) {
    const pinned = existing.preview === true ? pinFileTabLayout(layout, id) : layout;
    if (options.moveExisting === true && existing.group !== group)
      return moveTab(pinned, id, group);
    return selectTab(pinned, id);
  }
  return addTab(layout, candidate);
}

/**
 * Opens a file in the reusable single-click preview slot. A pinned tab for the same canonical
 * path wins and is only focused; an existing preview tab in the target group is updated in place
 * (or created there when the group has none). An alternate preview moves an existing tab.
 */
export function previewFileTabLayout(
  layout: TaskTabLayout,
  file: { path: string; sessionId?: string | undefined },
  group: TaskTabGroup,
  options: { moveExisting?: boolean } = {},
): TaskTabLayout {
  const candidate: TaskTab = {
    kind: "file",
    path: file.path,
    ...(file.sessionId === undefined || file.sessionId === "" ? {} : { sessionId: file.sessionId }),
    preview: true,
    group,
  };
  const id = tabId(candidate);
  const existing = layout.tabs.find((tab) => tabId(tab) === id);
  if (existing !== undefined) {
    if (options.moveExisting === true && existing.group !== group)
      return moveTab(layout, id, group);
    return selectTab(layout, id);
  }
  const preview = previewTabInGroup(layout, group);
  if (preview !== undefined) return replacePreviewTab(layout, tabId(preview), candidate);
  return addTab(layout, candidate);
}

/** Pins a preview tab in place; a pinned or non-file tab is returned unchanged. */
export function pinFileTabLayout(layout: TaskTabLayout, id: string): TaskTabLayout {
  const index = layout.tabs.findIndex((tab) => tabId(tab) === id);
  const tab = layout.tabs[index];
  if (tab === undefined || tab.kind !== "file" || tab.preview !== true) return layout;
  const { preview: _preview, ...pinned } = tab;
  const tabs = [...layout.tabs];
  tabs[index] = pinned;
  return { ...layout, tabs };
}

function previewTabInGroup(layout: TaskTabLayout, group: TaskTabGroup): TaskTab | undefined {
  return layout.tabs.find(
    (tab) => tab.kind === "file" && tab.group === group && tab.preview === true,
  );
}

function replacePreviewTab(
  layout: TaskTabLayout,
  oldId: string,
  candidate: TaskTab,
): TaskTabLayout {
  const index = layout.tabs.findIndex((tab) => tabId(tab) === oldId);
  const old = layout.tabs[index];
  if (old === undefined) return addTab(layout, candidate);
  const newId = tabId(candidate);
  const tabs = [...layout.tabs];
  tabs[index] = { ...candidate, group: old.group };
  return {
    ...layout,
    tabs,
    active: { ...layout.active, [old.group]: newId },
    focused: old.group,
    expanded: layout.expanded === null ? null : old.group,
  };
}

/** Opens or focuses a subagent conversation tab with the same reuse and alternate-group rules. */
export function openSubagentTabLayout(
  layout: TaskTabLayout,
  subagent: {
    sessionId: string;
    subagentId: string;
    title?: string | undefined;
    agentKind?: AgentKind | undefined;
  },
  group: TaskTabGroup,
  options: { moveExisting?: boolean } = {},
): TaskTabLayout {
  const candidate: TaskTab = {
    kind: "subagent",
    sessionId: subagent.sessionId,
    subagentId: subagent.subagentId,
    ...(subagent.title === undefined ? {} : { title: subagent.title }),
    ...(subagent.agentKind === undefined ? {} : { agentKind: subagent.agentKind }),
    group,
  };
  return openReusableTabLayout(layout, candidate, group, options);
}

/** Opens or focuses the task's singleton changes (Diff) tab. */
export function openChangesTabLayout(
  layout: TaskTabLayout,
  group: TaskTabGroup,
  options: { moveExisting?: boolean } = {},
): TaskTabLayout {
  const candidate: TaskTab = { kind: "changes", group };
  return openReusableTabLayout(layout, candidate, group, options);
}

/** Opens or focuses the task's singleton File Explorer (`files`) tab. */
export function openFilesTabLayout(
  layout: TaskTabLayout,
  group: TaskTabGroup,
  options: { moveExisting?: boolean } = {},
): TaskTabLayout {
  const candidate: TaskTab = { kind: "files", group };
  return openReusableTabLayout(layout, candidate, group, options);
}

function openReusableTabLayout(
  layout: TaskTabLayout,
  candidate: TaskTab,
  group: TaskTabGroup,
  options: { moveExisting?: boolean },
): TaskTabLayout {
  const id = tabId(candidate);
  const existing = layout.tabs.find((tab) => tabId(tab) === id);
  if (existing === undefined) return addTab(layout, candidate);
  if (options.moveExisting === true && existing.group !== group) return moveTab(layout, id, group);
  return selectTab(layout, id);
}

/**
 * The strip labels of a task's file tabs: each tab's basename, or as many trailing path segments
 * as needed to tell apart tabs that share a basename (`a/index.ts`, `b/index.ts`).
 */
export function fileTabLabels(
  tabs: readonly { id: string; path: string }[],
): ReadonlyMap<string, string> {
  return labelPathsByBasename(tabs);
}

export function tabsInGroup(
  layout: Pick<TaskTabLayout, "tabs">,
  group: TaskTabGroup,
): readonly TaskTab[] {
  return layout.tabs.filter((tab) => tab.group === group);
}

export function activeTab(
  layout: Pick<TaskTabLayout, "tabs" | "active">,
  group: TaskTabGroup,
): TaskTab | undefined {
  const id = layout.active[group];
  if (id === undefined) return undefined;
  return layout.tabs.find((tab) => tab.group === group && tabId(tab) === id);
}

export function taskSessions(task: Pick<Task, "id">, sessions: readonly Session[]): Session[] {
  return sessions
    .filter((session) => session.taskId === task.id)
    .toSorted((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The server's creation order, with the primary session pulled to the front. */
export function orderedTaskSessions(
  task: Pick<Task, "id" | "primarySessionId">,
  sessions: readonly Session[],
): Session[] {
  const ofTask = taskSessions(task, sessions);
  const primary = ofTask.find((session) => session.id === task.primarySessionId);
  return primary === undefined
    ? ofTask
    : [primary, ...ofTask.filter((session) => session.id !== primary.id)];
}

/** Live terminals belonging to this task. */
export function taskTerminals(
  task: Pick<Task, "id">,
  terminals: readonly TerminalInfo[],
): TerminalInfo[] {
  return terminals.filter((terminal) => terminal.taskId === task.id && terminal.exit === null);
}

export function defaultLayout(
  task: Pick<Task, "id" | "primarySessionId">,
  sessions: readonly Session[],
  terminals: readonly TerminalInfo[] = [],
): TaskTabLayout {
  const ordered = orderedTaskSessions(task, sessions);
  const tabs: TaskTab[] = [
    ...ordered.map<TaskTab>((session) => ({
      kind: "session",
      sessionId: session.id,
      group: "main",
    })),
    ...taskTerminals(task, terminals).map<TaskTab>((terminal) => ({
      kind: "terminal",
      terminalId: terminal.id,
      group: "main",
    })),
  ];
  const first = tabs[0];
  return {
    tabs,
    active: first === undefined ? {} : { main: tabId(first) },
    focused: "main",
    expanded: null,
    companionWidth: COMPANION_DEFAULT_WIDTH,
  };
}

function uniqueTabs(tabs: readonly TaskTab[]): TaskTab[] {
  const seen = new Set<string>();
  return tabs.filter((tab) => {
    const id = tabId(tab);
    if ((tab.kind === "session" && tab.sessionId === undefined) || seen.has(id)) return false;
    if (tab.kind === "file" && (tab.path === undefined || tab.path === "")) return false;
    if (tab.kind === "terminal" && (tab.terminalId === undefined || tab.terminalId === ""))
      return false;
    if (
      tab.kind === "subagent" &&
      (tab.sessionId === undefined || tab.subagentId === undefined || tab.subagentId === "")
    )
      return false;
    seen.add(id);
    return true;
  });
}

function hasBackingEntity(
  sessions: ReadonlySet<string>,
  terminals: ReadonlySet<string>,
  terminalsLoaded: boolean,
  pendingTerminals: ReadonlySet<string> | undefined,
  tab: TaskTab,
): boolean {
  if (tab.kind === "subagent") return tab.sessionId !== undefined && sessions.has(tab.sessionId);
  if (tab.kind === "session") return tab.sessionId !== undefined && sessions.has(tab.sessionId);
  if (tab.kind === "file" && tab.sessionId !== undefined) return sessions.has(tab.sessionId);
  if (tab.kind === "terminal") {
    if (tab.terminalId === undefined) return false;
    if (!terminalsLoaded) return true;
    return terminals.has(tab.terminalId) || (pendingTerminals?.has(tab.terminalId) ?? false);
  }
  return true;
}

/** The active id a group falls back to after its current tab leaves. */
function fallbackActive(
  before: readonly TaskTab[],
  after: readonly TaskTab[],
  group: TaskTabGroup,
  preferred: string | undefined,
): string | undefined {
  const inGroup = tabsInGroup({ tabs: after }, group);
  if (inGroup.length === 0) return undefined;
  if (preferred !== undefined && inGroup.some((tab) => tabId(tab) === preferred)) return preferred;
  const removed = tabsInGroup({ tabs: before }, group).find((tab) => tabId(tab) === preferred);
  return removed === undefined
    ? tabId(inGroup[0]!)
    : nextActiveAfterRemoval(before, after, group, removed);
}

function sameLayout(a: TaskTabLayout, b: TaskTabLayout): boolean {
  return (
    a.focused === b.focused &&
    a.expanded === b.expanded &&
    a.companionWidth === b.companionWidth &&
    a.active.main === b.active.main &&
    a.active.companion === b.active.companion &&
    a.tabs.length === b.tabs.length &&
    a.tabs.every(
      (tab, index) => tabId(tab) === tabId(b.tabs[index]!) && tab.group === b.tabs[index]!.group,
    )
  );
}

export interface ReconcileLayoutOptions {
  /** False until `terminals.watch` has answered once, so stored terminal tabs are not dropped early. */
  terminalsLoaded?: boolean;
  /** Terminals just created on this device that may not have arrived on `terminals.watch` yet. */
  pendingTerminals?: ReadonlySet<string>;
}

/**
 * Fits a stored device-local layout to the server's current session and live task terminals:
 * removed sessions and closed/exited terminals lose their tabs, and any session or live task
 * terminal not yet in the layout joins the main group at the end.
 */
export function reconcileLayout(
  stored: TaskTabLayout | undefined,
  task: Pick<Task, "id" | "primarySessionId">,
  sessions: readonly Session[],
  terminals: readonly TerminalInfo[] = [],
  options: ReconcileLayoutOptions = {},
): TaskTabLayout {
  if (stored === undefined) return defaultLayout(task, sessions, terminals);
  const terminalsLoaded = options.terminalsLoaded ?? true;
  const availableSessions = new Set(taskSessions(task, sessions).map((session) => session.id));
  const liveTaskTerminals = taskTerminals(task, terminals);
  const availableTerminals = new Set(liveTaskTerminals.map((terminal) => terminal.id));
  const tabs = uniqueTabs(
    stored.tabs.filter((tab) =>
      hasBackingEntity(
        availableSessions,
        availableTerminals,
        terminalsLoaded,
        options.pendingTerminals,
        tab,
      ),
    ),
  );
  const presentSessions = new Set(
    tabs.flatMap((tab) => (tab.kind === "session" && tab.sessionId ? [tab.sessionId] : [])),
  );
  for (const session of orderedTaskSessions(task, sessions)) {
    if (presentSessions.has(session.id)) continue;
    if (session.id !== task.primarySessionId && session.state === "stopped") continue;
    presentSessions.add(session.id);
    tabs.push({ kind: "session", sessionId: session.id, group: "main" });
  }
  const presentTerminals = new Set(
    tabs.flatMap((tab) => (tab.kind === "terminal" && tab.terminalId ? [tab.terminalId] : [])),
  );
  for (const terminal of liveTaskTerminals) {
    if (presentTerminals.has(terminal.id)) continue;
    presentTerminals.add(terminal.id);
    tabs.push({ kind: "terminal", terminalId: terminal.id, group: "main" });
  }
  const main = fallbackActive(stored.tabs, tabs, "main", stored.active.main);
  const companion = fallbackActive(stored.tabs, tabs, "companion", stored.active.companion);
  const next: TaskTabLayout = {
    ...stored,
    tabs,
    active: {
      ...(main === undefined ? {} : { main }),
      ...(companion === undefined ? {} : { companion }),
    },
  };
  const normalized = normalizeGroups(next);
  return sameLayout(stored, normalized) ? stored : normalized;
}

function normalizeGroups(layout: TaskTabLayout): TaskTabLayout {
  const hasMain = layout.tabs.some((tab) => tab.group === "main");
  const hasCompanion = layout.tabs.some((tab) => tab.group === "companion");
  const focused =
    layout.focused === "main"
      ? hasMain || !hasCompanion
        ? "main"
        : "companion"
      : hasCompanion
        ? "companion"
        : "main";
  const expanded = hasMain && hasCompanion ? layout.expanded : null;
  return focused === layout.focused && expanded === layout.expanded
    ? layout
    : { ...layout, focused, expanded };
}

export function selectTab(layout: TaskTabLayout, id: string): TaskTabLayout {
  const tab = layout.tabs.find((candidate) => tabId(candidate) === id);
  if (tab === undefined) return layout;
  if (layout.active[tab.group] === id && layout.focused === tab.group) return layout;
  return {
    ...layout,
    active: { ...layout.active, [tab.group]: id },
    focused: tab.group,
    expanded: layout.expanded === null ? null : tab.group,
  };
}

export function addTab(layout: TaskTabLayout, tab: TaskTab): TaskTabLayout {
  const id = tabId(tab);
  const existing = layout.tabs.find((candidate) => tabId(candidate) === id);
  if (existing !== undefined) {
    return existing.group === tab.group ? selectTab(layout, id) : moveTab(layout, id, tab.group);
  }
  const tabs = [...layout.tabs, tab];
  const active = { ...layout.active, [tab.group]: id };
  return {
    ...layout,
    tabs,
    active,
    focused: tab.group,
    expanded: layout.expanded === null ? null : tab.group,
  };
}

/** A subagent tab names itself from the child once it loads; the stored copy is only a filler. */
export function retitleTab(layout: TaskTabLayout, id: string, title: string): TaskTabLayout {
  const index = layout.tabs.findIndex((tab) => tabId(tab) === id);
  if (index < 0 || layout.tabs[index]!.title === title) return layout;
  const tabs = [...layout.tabs];
  tabs[index] = { ...tabs[index]!, title };
  return { ...layout, tabs };
}

/** Next right, else left, else the group's first remaining tab, as both references do. */
function nextActiveAfterRemoval(
  before: readonly TaskTab[],
  after: readonly TaskTab[],
  group: TaskTabGroup,
  removed: TaskTab,
): string | undefined {
  const inGroup = tabsInGroup({ tabs: before }, group);
  const remaining = tabsInGroup({ tabs: after }, group);
  if (remaining.length === 0) return undefined;
  const removedId = tabId(removed);
  const index = inGroup.findIndex((tab) => tabId(tab) === removedId);
  if (index === -1) return tabId(remaining[0]!);
  const right = inGroup[index + 1];
  if (right !== undefined && remaining.some((tab) => tabId(tab) === tabId(right)))
    return tabId(right);
  const left = inGroup[index - 1];
  if (left !== undefined && remaining.some((tab) => tabId(tab) === tabId(left))) return tabId(left);
  return tabId(remaining[0]!);
}

/**
 * The primary session cannot close. The workspace stops any other session before this call
 * so a closed tab never leaves a running process without a view.
 */
export function closeTab(
  layout: TaskTabLayout,
  id: string,
  primarySessionId: string | null,
): TaskTabLayout {
  const tab = layout.tabs.find((candidate) => tabId(candidate) === id);
  if (tab === undefined) return layout;
  if (tab.kind === "session" && tab.sessionId === primarySessionId) return layout;
  const tabs = layout.tabs.filter((candidate) => tabId(candidate) !== id);
  const active = { ...layout.active };
  if (layout.active[tab.group] === id) {
    const next = nextActiveAfterRemoval(layout.tabs, tabs, tab.group, tab);
    if (next === undefined) delete active[tab.group];
    else active[tab.group] = next;
  }
  return normalizeGroups({
    ...layout,
    tabs,
    active,
  });
}

/** Move to an index in the destination after removing the tab from its old position. */
export function moveTab(
  layout: TaskTabLayout,
  id: string,
  target: TaskTabGroup,
  index?: number,
): TaskTabLayout {
  const tab = layout.tabs.find((candidate) => tabId(candidate) === id);
  if (tab === undefined) return layout;
  const remaining = layout.tabs.filter((candidate) => tabId(candidate) !== id);
  const targetTabs = tabsInGroup({ tabs: remaining }, target);
  const at = Math.max(0, Math.min(index ?? targetTabs.length, targetTabs.length));
  const inTarget = [...targetTabs];
  const moved =
    tab.kind === "file" && tab.preview === true && tab.group !== target
      ? (({ preview: _preview, ...pinned }) => ({ ...pinned, group: target }))(tab)
      : { ...tab, group: target };
  inTarget.splice(at, 0, moved);
  const other: TaskTabGroup = target === "main" ? "companion" : "main";
  const otherTabs = tabsInGroup({ tabs: remaining }, other);
  const tabs = target === "main" ? [...inTarget, ...otherTabs] : [...otherTabs, ...inTarget];
  const active = { ...layout.active };
  if (tab.group !== target && layout.active[tab.group] === id) {
    const next = nextActiveAfterRemoval(layout.tabs, tabs, tab.group, tab);
    if (next === undefined) delete active[tab.group];
    else active[tab.group] = next;
  }
  active[target] = id;
  const next = normalizeGroups({
    ...layout,
    tabs,
    active,
    focused: target,
    expanded: layout.expanded === null ? null : target,
  });
  return sameLayout(layout, next) ? layout : next;
}

export function focusGroup(layout: TaskTabLayout, group: TaskTabGroup): TaskTabLayout {
  if (tabsInGroup(layout, group).length === 0) return layout;
  const expanded = layout.expanded === null ? null : group;
  if (layout.focused === group && layout.expanded === expanded) return layout;
  return { ...layout, focused: group, expanded };
}

export function toggleExpanded(layout: TaskTabLayout, group: TaskTabGroup): TaskTabLayout {
  if (tabsInGroup(layout, "main").length === 0 || tabsInGroup(layout, "companion").length === 0)
    return layout;
  return {
    ...layout,
    focused: group,
    expanded: layout.expanded === group ? null : group,
  };
}

/** Every tab of a group carries its position as 1–9; past nine it has no number to press. */
export function tabNumber(layout: Pick<TaskTabLayout, "tabs">, id: string): number | undefined {
  const tab = layout.tabs.find((candidate) => tabId(candidate) === id);
  if (tab === undefined) return undefined;
  let number = 0;
  for (const candidate of tabsInGroup(layout, tab.group)) {
    number += 1;
    if (tabId(candidate) === id) return number <= 9 ? number : undefined;
  }
  return undefined;
}

/** The n-th tab of a group, as the prefix number keys name it. */
export function tabAt(
  layout: Pick<TaskTabLayout, "tabs">,
  group: TaskTabGroup,
  number: number,
): TaskTab | undefined {
  let seen = 0;
  for (const tab of tabsInGroup(layout, group)) {
    seen += 1;
    if (seen === number) return tab;
  }
  return undefined;
}

/** One step within a group, wrapping; file tabs are steps too. */
export function stepTab(
  layout: Pick<TaskTabLayout, "tabs" | "active">,
  group: TaskTabGroup,
  step: 1 | -1,
): TaskTab | undefined {
  const inGroup = tabsInGroup(layout, group);
  if (inGroup.length < 2) return undefined;
  const current = layout.active[group];
  const index = inGroup.findIndex((tab) => tabId(tab) === current);
  const next = inGroup[(index < 0 ? 0 : index + step + inGroup.length) % inGroup.length];
  return next === undefined || tabId(next) === current ? undefined : next;
}

interface StoredTab {
  kind: TaskTabKind;
  sessionId?: string;
  path?: string;
  preview?: boolean;
  terminalId?: string;
  subagentId?: string;
  title?: string;
  agentKind?: AgentKind;
  group: TaskTabGroup;
  order: number;
}

interface StoredLayout {
  version: 2;
  tabs: StoredTab[];
  active: { main?: string; companion?: string };
  focused: TaskTabGroup;
  expanded: TaskTabGroup | null;
  companionWidth: number;
}

function storedTab(tab: TaskTab, order: number): StoredTab {
  return {
    kind: tab.kind,
    ...(tab.sessionId === undefined ? {} : { sessionId: tab.sessionId }),
    ...(tab.path === undefined ? {} : { path: tab.path }),
    ...(tab.kind === "file" && tab.preview === true ? { preview: true } : {}),
    ...(tab.terminalId === undefined ? {} : { terminalId: tab.terminalId }),
    ...(tab.subagentId === undefined ? {} : { subagentId: tab.subagentId }),
    ...(tab.title === undefined ? {} : { title: tab.title }),
    ...(tab.agentKind === undefined ? {} : { agentKind: tab.agentKind }),
    group: tab.group,
    order,
  };
}

/** The device-local record: tab identity, group and order, plus the active tab of each group. */
export function serializeLayout(layout: TaskTabLayout): string {
  const tabs: StoredTab[] = [];
  for (const group of ["main", "companion"] as const) {
    tabsInGroup(layout, group).forEach((tab, order) => tabs.push(storedTab(tab, order)));
  }
  const stored: StoredLayout = {
    version: 2,
    tabs,
    active: {
      ...(layout.active.main === undefined ? {} : { main: layout.active.main }),
      ...(layout.active.companion === undefined ? {} : { companion: layout.active.companion }),
    },
    focused: layout.focused,
    expanded: layout.expanded,
    companionWidth: layout.companionWidth,
  };
  return JSON.stringify(stored);
}

function asGroup(value: unknown): TaskTabGroup | undefined {
  return value === "main" || value === "companion" ? value : undefined;
}

function asKind(value: unknown): TaskTabKind | undefined {
  return value === "session" ||
    value === "changes" ||
    value === "files" ||
    value === "file" ||
    value === "terminal" ||
    value === "subagent"
    ? value
    : undefined;
}

interface ReadTab {
  tab: TaskTab;
  order: number;
}

function readStoredTab(value: unknown): ReadTab | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const kind = asKind(record["kind"]);
  const group = asGroup(record["group"]);
  const order = record["order"];
  if (
    kind === undefined ||
    group === undefined ||
    typeof order !== "number" ||
    !Number.isFinite(order)
  )
    return undefined;
  const sessionId = record["sessionId"];
  const path = record["path"];
  const preview = record["preview"];
  const terminalId = record["terminalId"];
  const subagentId = record["subagentId"];
  const title = record["title"];
  const agentKind = AgentKind.safeParse(record["agentKind"]);
  if (kind === "session" && (typeof sessionId !== "string" || sessionId === "")) return undefined;
  if (kind === "file" && (typeof path !== "string" || path === "")) return undefined;
  if (
    kind === "file" &&
    sessionId !== undefined &&
    (typeof sessionId !== "string" || sessionId === "")
  )
    return undefined;
  if (kind === "terminal" && (typeof terminalId !== "string" || terminalId === ""))
    return undefined;
  if (
    kind === "subagent" &&
    (typeof sessionId !== "string" ||
      sessionId === "" ||
      typeof subagentId !== "string" ||
      subagentId === "")
  )
    return undefined;
  return {
    tab: {
      kind,
      group,
      ...(typeof sessionId === "string" && sessionId !== "" ? { sessionId } : {}),
      ...(typeof path === "string" ? { path } : {}),
      ...(kind === "file" && preview === true ? { preview: true } : {}),
      ...(typeof terminalId === "string" ? { terminalId } : {}),
      ...(typeof subagentId === "string" ? { subagentId } : {}),
      ...(typeof title === "string" && title !== "" ? { title } : {}),
      ...(agentKind.success ? { agentKind: agentKind.data } : {}),
    },
    order: Math.max(0, Math.round(order)),
  };
}

/**
 * A stored record, or `undefined` when it is absent, another version or malformed. Older v2
 * records may still carry `closed`, `seenSessions`, or removed tab kinds; they are read cleanly
 * without them.
 */
export function parseLayout(raw: string | null): TaskTabLayout | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const record = recordOf(parsed);
  if (record === undefined) return undefined;
  if (record["version"] !== 2 || !Array.isArray(record["tabs"])) return undefined;
  const tabs = record["tabs"].flatMap((value) => {
    const entry = readStoredTab(value);
    return entry === undefined ? [] : [entry];
  });
  tabs.sort((a, b) => {
    if (a.tab.group !== b.tab.group) return a.tab.group === "main" ? -1 : 1;
    return a.order - b.order;
  });
  const active = recordOf(record["active"]);
  const activeMain = active?.["main"];
  const activeCompanion = active?.["companion"];
  const ordered = tabs.map((entry) => entry.tab);
  const namesTab = (group: TaskTabGroup, id: string) =>
    ordered.some((tab) => tab.group === group && tabId(tab) === id);
  const main =
    typeof activeMain === "string" && namesTab("main", activeMain) ? activeMain : undefined;
  const companion =
    typeof activeCompanion === "string" && namesTab("companion", activeCompanion)
      ? activeCompanion
      : undefined;
  const width = record["companionWidth"];
  const focused = asGroup(record["focused"]) ?? "main";
  const expanded = asGroup(record["expanded"]) ?? null;
  return normalizeGroups({
    tabs: ordered,
    active: {
      ...(main === undefined ? {} : { main }),
      ...(companion === undefined ? {} : { companion }),
    },
    focused,
    expanded,
    companionWidth:
      typeof width === "number" && Number.isFinite(width)
        ? Math.round(Math.max(COMPANION_MIN_WIDTH, Math.min(COMPANION_MAX_WIDTH, width)))
        : COMPANION_DEFAULT_WIDTH,
  });
}

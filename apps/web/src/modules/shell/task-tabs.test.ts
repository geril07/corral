import type { Session, Task, TerminalInfo } from "@corral/protocol/rpc";
import { describe, expect, test } from "vite-plus/test";
import {
  addTab,
  activeTab,
  closeTab,
  defaultLayout,
  fileTabId,
  fileTabLabels,
  fileTargetGroup,
  moveTab,
  openChangesTabLayout,
  openFileTabLayout,
  openFilesTabLayout,
  openSubagentTabLayout,
  parseLayout,
  pinFileTabLayout,
  previewFileTabLayout,
  reconcileLayout,
  selectTab,
  serializeLayout,
  tabAt,
  tabId,
  tabNumber,
  tabsInGroup,
  focusGroup,
  toggleExpanded,
  type TaskTabLayout,
} from "./task-tabs.ts";

function session(id: string, kind: Session["kind"], createdAt: number): Session {
  return {
    id,
    taskId: "task-1",
    launchCwd: "/tmp/workspace",
    kind,
    agentSessionId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt,
  };
}

function terminal(
  id: string,
  taskId: string | null = "task-1",
  exit: TerminalInfo["exit"] = null,
): TerminalInfo {
  return {
    id,
    taskId,
    command: "/bin/sh",
    args: [],
    cwd: "/tmp/workspace",
    size: { cols: 80, rows: 24 },
    exit,
    label: null,
  };
}

function task(primarySessionId: string | null = "s1"): Task {
  return {
    id: "task-1",
    projectId: "project-1",
    title: "Tabs",
    titleSource: "seed",
    prompt: null,
    primarySessionId,
    branch: null,
    workspacePath: "/tmp/task-1",
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 0,
  };
}

const SESSIONS = [
  session("s2", "claude", 20),
  session("s1", "pi", 10),
  session("s3", "opencode", 30),
];

function layout(primarySessionId: string | null = "s1"): TaskTabLayout {
  return defaultLayout(task(primarySessionId), SESSIONS);
}

function ids(l: TaskTabLayout): string[] {
  return l.tabs.map(tabId);
}

describe("the default working area", () => {
  test("puts the primary session first and the rest in creation order", () => {
    const l = layout();
    expect(ids(l)).toEqual(["session:s1", "session:s2", "session:s3"]);
    expect(l.active.main).toBe("session:s1");
    expect(l.expanded).toBeNull();
  });

  test("has no fake tab when the task has no sessions", () => {
    const l = defaultLayout(task(null), []);
    expect(l.tabs).toEqual([]);
    expect(l.active).toEqual({ main: undefined });
  });
});

describe("closing views", () => {
  test("closing an auxiliary tab removes its view from the strip", () => {
    const l = selectTab(layout(), "session:s2");
    const closed = closeTab(l, "session:s2", "s1");
    expect(ids(closed)).toEqual(["session:s1", "session:s3"]);
    expect(closed.active.main).toBe("session:s3");
  });

  test("the primary session is not a closable view", () => {
    const l = layout();
    expect(closeTab(l, "session:s1", "s1")).toBe(l);
  });

  test("close falls to the right, then the left, then the group's home", () => {
    let l = selectTab(layout(), "session:s2");
    l = closeTab(l, "session:s2", "s1");
    expect(l.active.main).toBe("session:s3");
    l = closeTab(l, "session:s3", "s1");
    expect(l.active.main).toBe("session:s1");
  });

  test("closing a terminal tab does not leave a history entry behind", () => {
    let l = layout();
    for (let index = 0; index < 25; index += 1) {
      l = addTab(l, { kind: "terminal", terminalId: `extra-${index}`, group: "main" });
      l = closeTab(l, `terminal:extra-${index}`, "s1");
    }
    expect(ids(l)).toEqual(["session:s1", "session:s2", "session:s3"]);
  });
});

const FILE_TAB = { kind: "file", path: "src/a.ts", group: "companion" } as const;
const TERMINAL_TAB = { kind: "terminal", terminalId: "t1", group: "companion" } as const;

describe("a task terminal's view", () => {
  test("opens as its own tab and closes without touching the task's sessions", () => {
    const l = addTab(layout(), TERMINAL_TAB);
    expect(l.active.companion).toBe("terminal:t1");
    expect(l.focused).toBe("companion");

    const closed = closeTab(l, "terminal:t1", "s1");
    expect(ids(closed)).toEqual(["session:s1", "session:s2", "session:s3"]);
    expect(closed.active.companion).toBeUndefined();
  });

  test("survives reconciliation while live and disappears when closed or exited", () => {
    const l = addTab(layout(), TERMINAL_TAB);
    const live = [terminal("t1")];
    const next = reconcileLayout(l, task("s1"), [...SESSIONS, session("s4", "claude", 40)], live);
    expect(ids(next)).toEqual([
      "session:s1",
      "session:s2",
      "session:s3",
      "terminal:t1",
      "session:s4",
    ]);
    expect(next.active.companion).toBe("terminal:t1");

    // When the terminal exits or is removed on the server, its tab disappears cleanly.
    const exited = reconcileLayout(next, task("s1"), SESSIONS, [
      terminal("t1", "task-1", { exitCode: 0 }),
    ]);
    expect(ids(exited)).toEqual(["session:s1", "session:s2", "session:s3"]);
    expect(exited.active.companion).toBeUndefined();
  });

  test("another device discovers live task terminals in main while keeping its own layout", () => {
    const deviceB = defaultLayout(task("s1"), [SESSIONS[1]!]);
    const reconciled = reconcileLayout(
      deviceB,
      task("s1"),
      [SESSIONS[1]!],
      [
        terminal("t1", "task-1"),
        terminal("t2", "task-1"),
        terminal("other-task", "task-2"),
        terminal("standalone", null),
      ],
    );
    expect(tabsInGroup(reconciled, "main").map(tabId)).toEqual([
      "session:s1",
      "terminal:t1",
      "terminal:t2",
    ]);
  });

  test("keeps stored or newly created terminal tabs before terminals.watch catches up", () => {
    const l = addTab(layout(), TERMINAL_TAB);
    const unloaded = reconcileLayout(l, task("s1"), SESSIONS, [], { terminalsLoaded: false });
    expect(ids(unloaded)).toContain("terminal:t1");

    const pending = reconcileLayout(l, task("s1"), SESSIONS, [], {
      terminalsLoaded: true,
      pendingTerminals: new Set(["t1"]),
    });
    expect(ids(pending)).toContain("terminal:t1");
  });
});

describe("the companion group", () => {
  test("a file view has its own active tab and leaves the main session alone", () => {
    const l = addTab(layout(), FILE_TAB);
    expect(l.focused).toBe("companion");
    expect(l.active.companion).toBe("file:src/a.ts");
    expect(l.active.main).toBe("session:s1");
    const selected = selectTab(l, "file:src/a.ts");
    expect(selected.active.main).toBe("session:s1");
  });

  test("closing the last companion tab collapses the group and keeps the other tabs", () => {
    const l = addTab(layout(), FILE_TAB);
    const closed = closeTab(l, "file:src/a.ts", "s1");
    expect(closed.expanded).toBeNull();
    expect(closed.active.companion).toBeUndefined();
    expect(ids(closed)).toEqual(["session:s1", "session:s2", "session:s3"]);
  });

  test("expansion requires two groups and is reversible", () => {
    const l = layout();
    expect(toggleExpanded(l, "main")).toBe(l);

    const withFile = addTab(l, FILE_TAB);
    const expanded = toggleExpanded(withFile, "companion");
    expect(expanded.expanded).toBe("companion");
    const focusedMain = focusGroup(expanded, "main");
    expect(focusedMain.expanded).toBe("main");
    expect(toggleExpanded(focusedMain, "main").expanded).toBeNull();
  });
});

describe("moving tabs between groups", () => {
  test("a session moves beside the main group and back", () => {
    const moved = moveTab(layout(), "session:s3", "companion");
    expect(tabsInGroup(moved, "main").map(tabId)).toEqual(["session:s1", "session:s2"]);
    expect(tabsInGroup(moved, "companion").map(tabId)).toEqual(["session:s3"]);
    expect(moved.active.companion).toBe("session:s3");
    expect(moved.focused).toBe("companion");

    const back = moveTab(moved, "session:s3", "main");
    expect(tabsInGroup(back, "main").map(tabId)).toEqual([
      "session:s1",
      "session:s2",
      "session:s3",
    ]);
    expect(back.expanded).toBeNull();
  });

  test("moving the last tab collapses the empty group without losing the tab", () => {
    const one = defaultLayout(task("s1"), [SESSIONS[1]!]);
    const moved = moveTab(one, "session:s1", "companion");
    expect(tabsInGroup(moved, "main")).toEqual([]);
    expect(tabsInGroup(moved, "companion").map(tabId)).toEqual(["session:s1"]);
    expect(moved.focused).toBe("companion");
    expect(moved.expanded).toBeNull();
  });

  test("the primary can be reordered and moved without becoming closable", () => {
    const reordered = moveTab(layout(), "session:s1", "main", 2);
    expect(tabsInGroup(reordered, "main").map(tabId)).toEqual([
      "session:s2",
      "session:s3",
      "session:s1",
    ]);
    const moved = moveTab(reordered, "session:s1", "companion");
    expect(tabsInGroup(moved, "companion").map(tabId)).toEqual(["session:s1"]);
    expect(closeTab(moved, "session:s1", "s1")).toBe(moved);
  });
});

describe("reconciling with the server", () => {
  test("a new session joins the main group, and a removed one loses its tab", () => {
    const l = layout();
    const withNew = [...SESSIONS, session("s4", "claude", 40)];
    const next = reconcileLayout(l, task("s1"), withNew);
    expect(ids(next)).toEqual(["session:s1", "session:s2", "session:s3", "session:s4"]);

    const withoutS2 = withNew.filter((each) => each.id !== "s2");
    const dropped = reconcileLayout(next, task("s1"), withoutS2);
    expect(ids(dropped)).toEqual(["session:s1", "session:s3", "session:s4"]);
  });

  test("a task never opened on this device gets the default layout including live task terminals", () => {
    expect(reconcileLayout(undefined, task("s1"), SESSIONS, [terminal("t1")])).toEqual(
      defaultLayout(task("s1"), SESSIONS, [terminal("t1")]),
    );
  });

  test("a stored primary keeps its group and position after reconciliation", () => {
    const stored: TaskTabLayout = {
      tabs: [
        { kind: "session", sessionId: "s1", group: "companion" },
        { kind: "session", sessionId: "s2", group: "main" },
      ],
      active: { main: "session:s2", companion: "session:s1" },
      focused: "companion",
      expanded: null,
      companionWidth: 420,
    };
    const next = reconcileLayout(stored, task("s1"), SESSIONS);
    expect(tabsInGroup(next, "main").map(tabId)).toEqual(["session:s2", "session:s3"]);
    expect(tabsInGroup(next, "companion").map(tabId)).toEqual(["session:s1"]);
    expect(next.active.main).toBe("session:s2");
    expect(next.focused).toBe("companion");
    expect(next.companionWidth).toBe(420);
  });
});

describe("the device-local record", () => {
  test("round-trips tab identity, group, order and active tabs", () => {
    let l = addTab(layout(), FILE_TAB);
    l = moveTab(l, "session:s3", "companion");
    l = { ...toggleExpanded(l, "companion"), companionWidth: 450 };
    l = closeTab(l, "session:s2", "s1");
    const stored = serializeLayout(l);
    expect(parseLayout(stored)).toEqual(l);
  });

  test("round-trips a loose terminal's tab", () => {
    const l = addTab(layout(), TERMINAL_TAB);
    expect(parseLayout(serializeLayout(l))).toEqual(l);
  });

  test("drops a terminal tab whose terminal id is missing", () => {
    const stored = JSON.stringify({
      version: 2,
      tabs: [{ kind: "terminal", group: "main", order: 0 }],
      active: { main: "terminal:" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
      seenSessions: [],
    });
    expect(parseLayout(stored)).toMatchObject({ tabs: [], active: {} });
  });

  test("reads an older v2 record carrying closed history, seenSessions, and dead shell session tabs", () => {
    const stored = JSON.stringify({
      version: 2,
      tabs: [
        { kind: "session", sessionId: "s1", group: "main", order: 0 },
        { kind: "session", sessionId: "old-shell", group: "main", order: 1 },
      ],
      active: { main: "session:old-shell" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
      closed: [{ kind: "session", sessionId: "s2", group: "main", order: 1 }],
      seenSessions: ["s1", "s2", "old-shell"],
    });
    expect(parseLayout(stored)).toEqual({
      tabs: [
        { kind: "session", sessionId: "s1", group: "main" },
        { kind: "session", sessionId: "old-shell", group: "main" },
      ],
      active: { main: "session:old-shell" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
    });
    const reloaded = reconcileLayout(
      parseLayout(stored),
      task("s1"),
      [SESSIONS[1]!],
      [terminal("t1")],
    );
    expect(ids(reloaded)).toEqual(["session:s1", "terminal:t1"]);
    expect(reloaded.active.main).toBe("session:s1");
  });

  test("reads a record that carries the singleton changes tab", () => {
    const stored = JSON.stringify({
      version: 2,
      tabs: [
        { kind: "session", sessionId: "s1", group: "main", order: 0 },
        { kind: "changes", group: "companion", order: 0 },
      ],
      active: { main: "session:s1", companion: "changes" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
      seenSessions: ["s1"],
    });
    expect(parseLayout(stored)).toEqual({
      tabs: [
        { kind: "session", sessionId: "s1", group: "main" },
        { kind: "changes", group: "companion" },
      ],
      active: { main: "session:s1", companion: "changes" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
    });
    const reloaded = reconcileLayout(parseLayout(stored), task("s1"), SESSIONS);
    expect(tabsInGroup(reloaded, "companion").map(tabId)).toEqual(["changes"]);
    expect(reloaded.active.companion).toBe("changes");
  });

  test("drops a version 1 record instead of partly reading it", () => {
    const stored = JSON.stringify({
      version: 1,
      tabs: [{ kind: "session", sessionId: "s1", group: "main", order: 0 }],
      active: { main: "session:s1" },
      companionOpen: true,
      seenSessions: ["s1"],
    });
    expect(parseLayout(stored)).toBeUndefined();
  });

  test("rejects malformed and unknown records instead of dropping the task's layout", () => {
    expect(parseLayout(null)).toBeUndefined();
    expect(parseLayout("{")).toBeUndefined();
    expect(parseLayout(JSON.stringify({ version: 3, tabs: [] }))).toBeUndefined();
    expect(
      parseLayout(
        '{"version":2,"tabs":[{"kind":"file","path":"a.ts","group":"companion","order":1e999}]}',
      ),
    ).toEqual({
      tabs: [],
      active: {},
      focused: "main",
      expanded: null,
      companionWidth: 600,
    });
    expect(
      parseLayout(JSON.stringify({ version: 2, tabs: [{ kind: "unknown", group: "main" }] })),
    ).toEqual({
      tabs: [],
      active: {},
      focused: "main",
      expanded: null,
      companionWidth: 600,
    });
  });
});

describe("file tabs", () => {
  test("the default file tab id stays path-only, while a differing session adds its scope", () => {
    expect(fileTabId("src/a.ts")).toBe("file:src/a.ts");
    expect(fileTabId("src/a.ts", "s1")).toBe("file:s1:src/a.ts");
    expect(tabId({ kind: "file", path: "src/a.ts", group: "main" })).toBe("file:src/a.ts");
    expect(tabId({ kind: "file", path: "src/a.ts", sessionId: "s1", group: "main" })).toBe(
      "file:s1:src/a.ts",
    );
  });

  test("the open location picks beside or current and its alternate flips it", () => {
    expect(fileTargetGroup("main", "beside", false)).toBe("companion");
    expect(fileTargetGroup("companion", "beside", false)).toBe("main");
    expect(fileTargetGroup("main", "current", false)).toBe("main");
    expect(fileTargetGroup("companion", "current", false)).toBe("companion");
    expect(fileTargetGroup("main", "beside", true)).toBe("main");
    expect(fileTargetGroup("companion", "beside", true)).toBe("companion");
    expect(fileTargetGroup("main", "current", true)).toBe("companion");
    expect(fileTargetGroup("companion", "current", true)).toBe("main");
  });

  test("opening a file tab reuses an existing view and moves it only for an alternate target", () => {
    let l = openFileTabLayout(layout(), { path: "src/a.ts" }, "companion");
    expect(ids(l)).toContain("file:src/a.ts");
    expect(l.active.companion).toBe("file:src/a.ts");

    const reopened = openFileTabLayout(l, { path: "src/a.ts" }, "main");
    expect(ids(reopened)).toEqual(ids(l));
    expect(reopened.active.companion).toBe("file:src/a.ts");

    const moved = openFileTabLayout(l, { path: "src/a.ts" }, "main", { moveExisting: true });
    expect(tabsInGroup(moved, "main").map(tabId)).toContain("file:src/a.ts");
    expect(tabsInGroup(moved, "companion")).toEqual([]);
    expect(moved.active.main).toBe("file:src/a.ts");

    // The same path in another session's scope is its own view.
    l = openFileTabLayout(l, { path: "src/a.ts", sessionId: "s2" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/a.ts", "file:s2:src/a.ts"]);
    expect(parseLayout(serializeLayout(l))).toEqual(l);

    // Reconcile drops session-scoped file tabs whose session disappeared while keeping task-scoped ones.
    const pruned = reconcileLayout(l, task("s1"), [SESSIONS[1]!]);
    expect(tabsInGroup(pruned, "companion").map(tabId)).toEqual(["file:src/a.ts"]);
  });

  test("subagent tabs reuse an existing view and move only for an alternate target", () => {
    let l = openSubagentTabLayout(
      layout(),
      { sessionId: "s1", subagentId: "child-1", title: "Child", agentKind: "claude" },
      "companion",
    );
    expect(l.active.companion).toBe("subagent:s1:child-1");
    expect(l.tabs.find((tab) => tab.kind === "subagent")).toMatchObject({
      title: "Child",
      agentKind: "claude",
      group: "companion",
    });

    const focused = openSubagentTabLayout(
      l,
      { sessionId: "s1", subagentId: "child-1", title: "Child", agentKind: "claude" },
      "main",
    );
    expect(ids(focused)).toEqual(ids(l));
    expect(focused.active.companion).toBe("subagent:s1:child-1");

    const moved = openSubagentTabLayout(
      l,
      { sessionId: "s1", subagentId: "child-1", title: "Child", agentKind: "claude" },
      "main",
      { moveExisting: true },
    );
    expect(tabsInGroup(moved, "main").map(tabId)).toContain("subagent:s1:child-1");
    expect(tabsInGroup(moved, "companion")).toEqual([]);
    expect(moved.active.main).toBe("subagent:s1:child-1");
  });

  test("labels disambiguate a shared basename with the minimal distinguishing parent segments", () => {
    const labels = fileTabLabels([
      { id: "a", path: "src/a/index.ts" },
      { id: "b", path: "src/b/index.ts" },
      { id: "c", path: "src/a/util.ts" },
      { id: "d", path: "src/unique.ts" },
    ]);
    expect(labels.get("a")).toBe("a/index.ts");
    expect(labels.get("b")).toBe("b/index.ts");
    expect(labels.get("c")).toBe("util.ts");
    expect(labels.get("d")).toBe("unique.ts");

    // Sharing the immediate parent needs one more segment; a root file cannot add one.
    const nested = fileTabLabels([
      { id: "x", path: "a/x/index.ts" },
      { id: "y", path: "b/x/index.ts" },
      { id: "r", path: "index.ts" },
    ]);
    expect(nested.get("x")).toBe("a/x/index.ts");
    expect(nested.get("y")).toBe("b/x/index.ts");
    expect(nested.get("r")).toBe("index.ts");
  });
});

describe("the singleton files tab", () => {
  test("opens once per task, focuses where it lives and moves only on alternate", () => {
    let l = openFilesTabLayout(layout(), "companion");
    expect(ids(l)).toContain("files");
    expect(tabId({ kind: "files", group: "main" })).toBe("files");
    expect(l.active.companion).toBe("files");
    expect(l.focused).toBe("companion");

    const again = openFilesTabLayout(l, "main");
    expect(again.tabs.filter((tab) => tab.kind === "files")).toHaveLength(1);
    expect(again.active.companion).toBe("files");

    const moved = openFilesTabLayout(l, "main", { moveExisting: true });
    expect(tabsInGroup(moved, "companion")).toEqual([]);
    expect(tabsInGroup(moved, "main").map(tabId)).toContain("files");
    expect(moved.active.main).toBe("files");

    const closed = closeTab(moved, "files", "s1");
    expect(ids(closed)).not.toContain("files");
    expect(parseLayout(serializeLayout(closed))).toEqual(closed);
  });
});

describe("file preview tabs", () => {
  test("single-click replaces the preview slot and keeps pinned tabs", () => {
    let l = previewFileTabLayout(layout(), { path: "src/a.ts" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/a.ts"]);
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/a.ts")).toMatchObject({ preview: true });
    expect(l.active.companion).toBe("file:src/a.ts");

    l = previewFileTabLayout(l, { path: "src/b.ts" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/b.ts"]);
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/b.ts")).toMatchObject({
      preview: true,
    });
    expect(l.active.companion).toBe("file:src/b.ts");

    // Pinning via explicit open of the same preview keeps its position and clears the preview flag.
    l = openFileTabLayout(l, { path: "src/b.ts" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/b.ts"]);
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/b.ts")?.preview).toBeUndefined();

    // A preview slot remains when another file is explicitly opened, and the new path is pinned.
    l = previewFileTabLayout(l, { path: "src/c.ts" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/b.ts", "file:src/c.ts"]);
    l = openFileTabLayout(l, { path: "src/d.ts" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual([
      "file:src/b.ts",
      "file:src/c.ts",
      "file:src/d.ts",
    ]);
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/c.ts")?.preview).toBe(true);
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/d.ts")?.preview).toBeUndefined();
    expect(l.active.companion).toBe("file:src/d.ts");
  });

  test("an alternate preview click moves an already-open tab to the alternate group", () => {
    let l = openFileTabLayout(layout(), { path: "src/a.ts" }, "companion");
    l = previewFileTabLayout(l, { path: "src/a.ts" }, "main");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/a.ts"]);

    l = previewFileTabLayout(l, { path: "src/a.ts" }, "main", { moveExisting: true });
    expect(tabsInGroup(l, "companion")).toEqual([]);
    expect(tabsInGroup(l, "main").map(tabId)).toEqual([
      "session:s1",
      "session:s2",
      "session:s3",
      "file:src/a.ts",
    ]);
    expect(l.active.main).toBe("file:src/a.ts");
    expect(l.focused).toBe("main");
  });

  test("moving a preview tab to another group pins it so a group never holds two previews", () => {
    let l = previewFileTabLayout(layout(), { path: "src/a.ts" }, "companion");
    l = moveTab(l, "file:src/a.ts", "main");
    const moved = l.tabs.find((tab) => tabId(tab) === "file:src/a.ts");
    expect(moved).toMatchObject({ kind: "file", path: "src/a.ts", group: "main" });
    expect(moved?.preview).toBeUndefined();

    // Reordering inside its own group leaves the preview slot marked.
    const same = moveTab(
      previewFileTabLayout(layout(), { path: "src/b.ts" }, "main"),
      "file:src/b.ts",
      "main",
      0,
    );
    expect(same.tabs.find((tab) => tabId(tab) === "file:src/b.ts")?.preview).toBe(true);
  });

  test("single-click focuses an already pinned tab without demoting it or duplicating it", () => {
    let l = openFileTabLayout(layout(), { path: "src/a.ts" }, "companion");
    l = previewFileTabLayout(l, { path: "src/b.ts" }, "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/a.ts", "file:src/b.ts"]);

    l = previewFileTabLayout(l, { path: "src/a.ts" }, "main");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/a.ts", "file:src/b.ts"]);
    expect(l.active.companion).toBe("file:src/a.ts");
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/a.ts")?.preview).toBeUndefined();
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/b.ts")?.preview).toBe(true);
  });

  test("pinning updates preview in place and round-trips through the stored layout", () => {
    let l = previewFileTabLayout(layout(), { path: "src/a.ts" }, "companion");
    expect(parseLayout(serializeLayout(l))).toEqual(l);
    l = pinFileTabLayout(l, "file:src/a.ts");
    expect(l.tabs.find((tab) => tabId(tab) === "file:src/a.ts")?.preview).toBeUndefined();
    expect(pinFileTabLayout(l, "file:src/a.ts")).toBe(l);
    expect(parseLayout(serializeLayout(l))).toEqual(l);

    // An existing preview from a stored record is read; explicit open pins it.
    const stored = JSON.stringify({
      version: 2,
      tabs: [{ kind: "file", path: "src/a.ts", preview: true, group: "companion", order: 0 }],
      active: { companion: "file:src/a.ts" },
      focused: "companion",
      expanded: null,
      companionWidth: 600,
    });
    expect(parseLayout(stored)?.tabs[0]).toMatchObject({ preview: true });
    expect(
      openFileTabLayout(parseLayout(stored)!, { path: "src/a.ts" }, "companion"),
    ).toMatchObject({
      tabs: [{ kind: "file", path: "src/a.ts", group: "companion" }],
    });
  });
});

describe("the singleton changes tab", () => {
  test("opens once per task, focuses where it lives and moves only on alternate", () => {
    let l = openChangesTabLayout(layout(), "companion");
    expect(ids(l)).toContain("changes");
    expect(tabId({ kind: "changes", group: "main" })).toBe("changes");
    expect(l.active.companion).toBe("changes");
    expect(l.focused).toBe("companion");

    const again = openChangesTabLayout(l, "main");
    expect(again.tabs.filter((tab) => tab.kind === "changes")).toHaveLength(1);
    expect(again.active.companion).toBe("changes");

    const moved = openChangesTabLayout(l, "main", { moveExisting: true });
    expect(tabsInGroup(moved, "companion")).toEqual([]);
    expect(tabsInGroup(moved, "main").map(tabId)).toContain("changes");
    expect(moved.active.main).toBe("changes");

    const closed = closeTab(moved, "changes", "s1");
    expect(ids(closed)).not.toContain("changes");
    expect(parseLayout(serializeLayout(closed))).toEqual(closed);
  });
});

describe("numbers and stepping", () => {
  test("every tab is numbered by its place in the group, whatever its kind", () => {
    let l = addTab(layout(), FILE_TAB);
    expect(tabAt(l, "main", 1)).toMatchObject({ sessionId: "s1" });
    expect(tabAt(l, "companion", 1)).toMatchObject({ kind: "file" });
    expect(activeTab(l, "companion")).toMatchObject({ kind: "file" });
    expect(tabNumber(l, "session:s2")).toBe(2);
    expect(tabNumber(l, "file:src/a.ts")).toBe(1);

    // A session and a file view keep the places they hold in their own group.
    l = moveTab(l, "session:s2", "companion");
    expect(tabsInGroup(l, "companion").map(tabId)).toEqual(["file:src/a.ts", "session:s2"]);
    expect(tabNumber(l, "file:src/a.ts")).toBe(1);
    expect(tabNumber(l, "session:s2")).toBe(2);
    expect(tabAt(l, "companion", 2)).toMatchObject({ sessionId: "s2" });
  });
});

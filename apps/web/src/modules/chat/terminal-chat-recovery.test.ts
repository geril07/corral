import { terminalChatRecoveryKey } from "../../common/storage-keys.ts";
import { expect, test } from "vite-plus/test";
import { createTerminalRecoveryStore, MAX_DRAFTS_PER_SESSION } from "./terminal-chat-recovery.ts";

class MemoryStorage implements Storage {
  get length() {
    return Object.keys(this).length;
  }
  clear() {
    for (const key of Object.keys(this)) this.removeItem(key);
  }
  getItem(key: string) {
    return Object.hasOwn(this, key) ? (Reflect.get(this, key) as string) : null;
  }
  key(index: number) {
    return Object.keys(this)[index] ?? null;
  }
  removeItem(key: string) {
    Reflect.deleteProperty(this, key);
  }
  setItem(key: string, value: string) {
    Object.defineProperty(this, key, { value, enumerable: true, configurable: true });
  }
}

test("reopening an untouched binding and switching away retains its draft", () => {
  const storage = new MemoryStorage();
  const key = "corral.chat-draft.terminal:session:A";
  storage.setItem(key, "draft A");
  let recovery = createTerminalRecoveryStore(storage);
  expect(recovery.retireDrafts("session", "A", "corral.chat-draft.")).toEqual([]);
  expect(storage.getItem(key)).toBe("draft A");
  recovery = createTerminalRecoveryStore(storage);
  expect(recovery.retireDrafts("session", "B", "corral.chat-draft.")).toEqual(["A"]);
  expect(recovery.getSnapshot().map((entry) => entry.text)).toEqual(["draft A"]);
  recovery = createTerminalRecoveryStore(storage);
  expect(recovery.getSnapshot().map((entry) => entry.text)).toEqual(["draft A"]);
});

test("failed persistence leaves the original draft and reports storage failure", () => {
  const storage = new MemoryStorage();
  const key = "corral.chat-draft.terminal:session:A";
  storage.setItem(key, "draft A");
  const original = storage.setItem.bind(storage);
  storage.setItem = (name, value) => {
    if (name.startsWith("corral.terminal-chat-recovery.v2:")) throw new Error("quota");
    original(name, value);
  };
  const recovery = createTerminalRecoveryStore(storage);
  expect(recovery.retireDrafts("session", "B", "corral.chat-draft.")).toEqual([]);
  expect(storage.getItem(key)).toBe("draft A");
  expect(recovery.storageFailed()).toBe(true);
});

test("independent stores keep both attempts, and stale updates cannot revive a discard", () => {
  const storage = new MemoryStorage();
  const a = createTerminalRecoveryStore(storage);
  const b = createTerminalRecoveryStore(storage);
  const attempt = { sessionId: "s", binding: "A", state: "pending" as const, note: "" };
  expect(a.addAttempt({ ...attempt, id: "a", text: "first" })).toBe("stored");
  expect(b.addAttempt({ ...attempt, id: "b", text: "second" })).toBe("stored");
  expect(
    createTerminalRecoveryStore(storage)
      .getSnapshot()
      .map((entry) => entry.text),
  ).toEqual(["first", "second"]);
  b.remove("a");
  // This tab still shows the row, so its own discard of it is not a failure.
  expect(a.remove("a")).toBe(true);
  a.updateAttempt("a", { state: "uncertain" });
  expect(
    createTerminalRecoveryStore(storage)
      .getSnapshot()
      .map((entry) => entry.text),
  ).toEqual(["second"]);
});

test("a binding's recovered draft is replaced instead of appended", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  recovery.addDraft("session", "A", "first words");
  recovery.addDraft("session", "A", "second words");
  expect(
    recovery.getSnapshot().map((entry) => ({ binding: entry.binding, text: entry.text })),
  ).toEqual([{ binding: "A", text: "second words" }]);
  expect(
    createTerminalRecoveryStore(storage)
      .getSnapshot()
      .map((entry) => entry.text),
  ).toEqual(["second words"]);
});

test("retiring the same binding twice keeps one recovered copy of its latest text", () => {
  const storage = new MemoryStorage();
  const key = "corral.chat-draft.terminal:session:A";
  const recovery = createTerminalRecoveryStore(storage);
  storage.setItem(key, "first words");
  recovery.retireDrafts("session", undefined, "corral.chat-draft.");
  storage.setItem(key, "second words");
  recovery.retireDrafts("session", undefined, "corral.chat-draft.");
  expect(
    recovery.getSnapshot().map((entry) => ({ binding: entry.binding, text: entry.text })),
  ).toEqual([{ binding: "A", text: "second words" }]);
});

test("the draft cap refuses a new binding and leaves its live draft in place", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  for (let index = 0; index < MAX_DRAFTS_PER_SESSION; index += 1)
    storage.setItem(`corral.chat-draft.terminal:session:B${index}`, `draft ${index}`);
  const extra = "corral.chat-draft.terminal:session:extra";
  storage.setItem(extra, "still saved");
  expect(recovery.retireDrafts("session", undefined, "corral.chat-draft.")).toHaveLength(
    MAX_DRAFTS_PER_SESSION,
  );
  expect(storage.getItem(extra)).toBe("still saved");
  expect(
    recovery
      .getSnapshot()
      .filter((entry) => entry.kind === "draft")
      .map((entry) => entry.text),
  ).toEqual(Array.from({ length: MAX_DRAFTS_PER_SESSION }, (_, index) => `draft ${index}`));
  // Another session has its own budget.
  recovery.addDraft("other", "A", "another session");
  expect(
    recovery
      .getSnapshot()
      .filter((entry) => entry.kind === "draft")
      .map((entry) => entry.text),
  ).toContain("another session");
});

test("drafts above the cap remain readable after a refused add", () => {
  const storage = new MemoryStorage();
  const stored = Array.from({ length: MAX_DRAFTS_PER_SESSION + 2 }, (_, index) => ({
    kind: "draft",
    id: `old-${index}`,
    sessionId: "session",
    binding: `B${index}`,
    text: `text ${index}`,
    createdAt: index,
  }));
  for (const entry of stored)
    storage.setItem(terminalChatRecoveryKey(entry.id), JSON.stringify(entry));
  const recovery = createTerminalRecoveryStore(storage);
  recovery.addDraft("session", "extra", "refused");
  expect(
    createTerminalRecoveryStore(storage)
      .getSnapshot()
      .map((entry) => entry.text),
  ).toEqual(stored.map((entry) => entry.text));
});

test("an interrupted attempt is uncertain after reopening", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  recovery.addAttempt({
    id: "attempt",
    sessionId: "session",
    binding: "A",
    text: "hello",
    state: "pending",
    note: "Sending",
  });
  recovery.refresh();
  expect(recovery.getSnapshot()[0]).toMatchObject({ state: "pending" });
  expect(createTerminalRecoveryStore(storage).getSnapshot()).toMatchObject([
    { text: "hello", binding: "A", state: "uncertain" },
  ]);
});

test("a value this build does not read is dropped without reporting a storage failure", () => {
  const storage = new MemoryStorage();
  storage.setItem("corral.terminal-chat-recovery.v1", "broken");
  storage.setItem("corral.terminal-chat-recovery.v2:old", '{"deleted":true}');
  const recovery = createTerminalRecoveryStore(storage);
  expect(recovery.getSnapshot()).toEqual([]);
  expect(recovery.storageFailed()).toBe(false);
  expect(storage.getItem("corral.terminal-chat-recovery.v2:old")).toBeNull();
  expect(storage.getItem("corral.terminal-chat-recovery.v1")).toBe("broken");
});

test("attempt capacity refuses another reservation without evicting older text", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  const attempt = {
    sessionId: "session",
    binding: "A",
    text: "saved",
    state: "pending" as const,
    note: "Sending",
  };
  for (let index = 0; index < 50; index++)
    expect(recovery.addAttempt({ ...attempt, id: String(index) })).toBe("stored");
  expect(recovery.addAttempt({ ...attempt, id: "extra" })).toBe("full");
  const reopened = createTerminalRecoveryStore(storage);
  expect(reopened.getSnapshot()).toHaveLength(50);
  expect(reopened.getSnapshot()[0]?.id).toBe("0");
  recovery.remove("0");
  expect(recovery.addAttempt({ ...attempt, id: "extra" })).toBe("stored");
});

test("a failed reservation never removes an existing recovery copy", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  recovery.addDraft("session", "A", "existing");
  storage.setItem = () => {
    throw new Error("quota");
  };
  expect(
    recovery.addAttempt({
      id: "attempt",
      sessionId: "session",
      binding: "A",
      text: "new",
      state: "pending",
      note: "Sending",
    }),
  ).toBe("storage-failed");
  expect(recovery.getSnapshot().map((entry) => entry.text)).toEqual(["existing"]);
  expect(
    createTerminalRecoveryStore(storage)
      .getSnapshot()
      .map((entry) => entry.text),
  ).toEqual(["existing"]);
});

test("attempts above the limit remain available after a refused reservation", () => {
  const storage = new MemoryStorage();
  const stored = Array.from({ length: 51 }, (_, index) => ({
    kind: "attempt",
    id: `${index}`,
    sessionId: "session",
    binding: "A",
    text: `text ${index}`,
    state: "uncertain",
    note: "",
    createdAt: index,
  }));
  for (const entry of stored)
    storage.setItem(terminalChatRecoveryKey(entry.id), JSON.stringify(entry));
  const recovery = createTerminalRecoveryStore(storage);
  expect(
    recovery.addAttempt({
      id: "new",
      sessionId: "session",
      binding: "A",
      text: "new",
      state: "pending",
      note: "",
    }),
  ).toBe("full");
  expect(createTerminalRecoveryStore(storage).getSnapshot()).toHaveLength(51);
});

test("a discard deletes the key, stays discarded, and undo restores it", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  recovery.addAttempt({
    id: "a",
    sessionId: "s",
    binding: "A",
    text: "hello",
    state: "uncertain",
    note: "",
  });
  const discarded = recovery.getSnapshot()[0];
  if (discarded === undefined) throw new Error("the attempt was not stored");
  expect(recovery.remove("a")).toBe(true);
  expect(storage.getItem("corral.terminal-chat-recovery.v2:a")).toBeNull();
  expect(Object.keys(storage)).toEqual([]);
  // A page that still held the row cannot revive it with a late update.
  createTerminalRecoveryStore(storage).updateAttempt("a", { state: "refused", note: "late" });
  expect(createTerminalRecoveryStore(storage).getSnapshot()).toEqual([]);
  recovery.restore(discarded);
  expect(createTerminalRecoveryStore(storage).getSnapshot()).toMatchObject([
    { id: "a", text: "hello" },
  ]);
});

test("ordinary reserve and remove cycles never approach the attempt cap", () => {
  const storage = new MemoryStorage();
  const recovery = createTerminalRecoveryStore(storage);
  for (let index = 0; index < 60; index += 1) {
    expect(
      recovery.addAttempt({
        id: `attempt-${index}`,
        sessionId: "s",
        binding: "A",
        text: `message ${index}`,
        state: "pending",
        note: "Sending",
      }),
    ).toBe("stored");
    expect(recovery.remove(`attempt-${index}`)).toBe(true);
  }
  expect(recovery.getSnapshot()).toEqual([]);
  expect(Object.keys(storage)).toEqual([]);
  expect(
    recovery.addAttempt({
      id: "last",
      sessionId: "s",
      binding: "A",
      text: "last",
      state: "pending",
      note: "Sending",
    }),
  ).toBe("stored");
});

import type {
  ChatItem,
  ChatSubagentDescriptor,
  ChatSubagentResultItem,
  ChatToolCall,
} from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import {
  chatRows,
  commandProgramName,
  compactionNoticeState,
  pendingRequest,
  searchLabel,
  toolAction,
  toolCommand,
  toolLabel,
  toolSummary,
  toolWrite,
  terminalAssistantIds,
} from "./chat-rows.ts";

const call = (
  id: string,
  status: ChatToolCall["status"],
  overrides: Partial<ChatToolCall> = {},
): ChatToolCall => ({
  kind: "tool-call",
  id,
  name: "read",
  arguments: `{"path":"${id}.ts"}`,
  status,
  output: null,
  diff: null,
  ...overrides,
});

const user = (id: string): ChatItem => ({ kind: "user-message", id, text: "hello" });

const readCall = (id: string): ChatToolCall =>
  call(id, "done", { arguments: '{"path":"src/a.ts"}' });
const runCall = (id: string): ChatToolCall =>
  call(id, "done", { arguments: '{"command":"pnpm test"}' });

const message = (id: string, text: string): ChatItem => ({
  kind: "assistant-message",
  id,
  text,
  streaming: false,
});

const settled = { turn: "settled" } as const;
const working = { turn: "working" } as const;

test("every call keeps its own row, finished or still running", () => {
  expect(
    chatRows({
      items: [call("a", "done"), call("b", "error"), call("c", "running")],
      ...settled,
    }),
  ).toEqual([
    expect.objectContaining({ kind: "tool", key: "a" }),
    expect.objectContaining({ kind: "tool", key: "b" }),
    expect.objectContaining({ kind: "tool", key: "c" }),
  ]);
});

test("identical calls in a row stay separate rows, with no verb summary", () => {
  const rows = chatRows({
    items: [user("u1"), readCall("t1"), readCall("t2"), runCall("t3"), user("u2")],
    ...settled,
  });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  expect(fold.rows.map((row) => [row.kind, row.key])).toEqual([
    ["tool", "t1"],
    ["tool", "t2"],
    ["tool", "t3"],
  ]);
  expect([...fold.hidden]).toEqual(["t1", "t2", "t3"]);
});

test("a single finished call is not a group", () => {
  expect(chatRows({ items: [call("a", "done")], ...settled })).toEqual([
    expect.objectContaining({ kind: "tool", key: "a" }),
  ]);
});

test("a finished turn folds its work and leaves its answer as the row after it", () => {
  const answer: ChatItem = {
    kind: "assistant-message",
    id: "a1",
    text: "Done.",
    streaming: false,
  };
  const rows = chatRows({
    items: [user("u1"), call("t1", "done"), call("t2", "done"), answer, user("u2")],
    ...settled,
  });
  // The answer is the turn's text, not its work: it keeps its own row, so a pinned `Worked` header
  // never holds over it (T3 keeps the run's terminal entry out of the folded work too).
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1", "a1", "u2"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  expect(fold.rows.map((row) => row.key)).toEqual(["t1", "t2"]);
  expect([...fold.hidden]).toEqual(["t1", "t2"]);
});

test("a narrating turn folds its intermediate messages and keeps only the last one", () => {
  const rows = chatRows({
    items: [
      user("u1"),
      message("a1", "Let me read the test first."),
      call("t1", "done"),
      message("a2", "Now the module it exercises."),
      call("t2", "done"),
      message("a3", "Fixed."),
      user("u2"),
    ],
    ...settled,
  });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  // Every text block is its own item (`pi-projection.test.ts`), so a turn normally has several;
  // the commentary folds with the work, and only the terminal message survives — as its own row.
  expect(fold.rows.map((row) => row.key)).toEqual(["a1", "t1", "a2", "t2"]);
  expect([...fold.hidden]).toEqual(["a1", "t1", "a2", "t2"]);
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1", "a3", "u2"]);
});

test("a resolved request folds with work while notices and errors remain visible", () => {
  const notice: ChatItem = { kind: "notice", id: "n1", text: "Compacted." };
  const error: ChatItem = { kind: "error", id: "e1", text: "The retry failed." };
  const request: ChatItem = {
    kind: "user-request",
    id: "q1",
    request: "confirm",
    title: "Proceed?",
    body: null,
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "answered",
    answer: true,
  };
  const rows = chatRows({
    items: [user("u1"), call("t1", "done"), notice, error, request, user("u2")],
    ...settled,
  });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  expect([...fold.hidden]).toEqual(["t1", "q1"]);
});

test("an answer followed by a pending request stays visible outside the fold's work", () => {
  const request: ChatItem = {
    kind: "user-request",
    id: "q1",
    request: "confirm",
    title: "Proceed?",
    body: null,
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "pending",
  };
  const items = [user("u1"), call("t1", "done"), message("a1", "Ready to continue."), request];
  expect([...terminalAssistantIds(items)]).toEqual(["a1"]);
  for (const turn of [working.turn, settled.turn]) {
    const rows = chatRows({ items, turn });
    const fold = rows[1];
    if (fold?.kind !== "turn") throw new Error("the turn did not fold");
    // The request is not work, so it does not turn the text that introduced it into commentary.
    expect([...fold.hidden]).toEqual(["t1"]);
    expect(fold.rows.map((row) => row.key)).toEqual(["t1"]);
    expect(rows[2]?.key).toBe("a1");
  }
  // A driver can emit its call before the dialog (pi streams the text, calls a tool, then asks),
  // and that call still belongs to the work the request's answer sits above.
  const between = [user("u1"), message("a1", "Ready to continue."), call("t1", "done"), request];
  expect([...terminalAssistantIds(between)]).toEqual(["a1"]);
  const rows = chatRows({ items: between, ...settled });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  expect([...fold.hidden]).toEqual(["t1"]);
  expect(fold.rows.map((row) => row.key)).toEqual(["a1", "t1"]);
});

test("work after a request invalidates the earlier text and makes a later answer terminal", () => {
  const request: ChatItem = {
    kind: "user-request",
    id: "q1",
    request: "confirm",
    title: "Proceed?",
    body: null,
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "answered",
    answer: true,
  };
  const items: ChatItem[] = [
    user("u1"),
    call("t1", "done"),
    message("a1", "Should I run the tests?"),
    request,
    call("t2", "done"),
    message("a2", "They pass."),
  ];
  expect([...terminalAssistantIds(items)]).toEqual(["a2"]);
  const rows = chatRows({ items, ...settled });
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1", "a2"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  expect(fold.rows.map((row) => row.key)).toEqual(["t1", "a1", "q1", "t2"]);
  expect([...fold.hidden]).toEqual(["t1", "a1", "q1", "t2"]);
});

test("a settled turn with nothing to hide stays unfolded", () => {
  const answer: ChatItem = { kind: "assistant-message", id: "a1", text: "Hi.", streaming: false };
  expect(chatRows({ items: [user("u1"), answer], ...settled })).toEqual([
    { kind: "item", key: "u1", item: user("u1") },
    { kind: "item", key: "a1", item: answer },
  ]);
});

test("the live turn folds its work under one row naming its action", () => {
  const rows = chatRows({ items: [user("u1"), call("t1", "done")], ...working });
  expect(rows.map((row) => row.kind)).toEqual(["item", "turn"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the live turn did not fold");
  expect(fold).toMatchObject({
    key: "turn:u1",
    live: true,
    activeLabel: null,
    startedAt: null,
    endedAt: null,
  });
  expect(fold.rows.map((row) => row.key)).toEqual(["t1"]);
  expect([...fold.hidden]).toEqual(["t1"]);
});

test("the live row names the action that started last and is still running", () => {
  const rows = chatRows({
    items: [
      user("u1"),
      call("a", "running", { arguments: '{"path":"src/a.ts"}' }),
      call("b", "running", { arguments: '{"command":"pnpm test"}' }),
    ],
    ...working,
  });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the live turn did not fold");
  // B started after A, so the one line names B.
  expect(fold.activeLabel).toBe("Running pnpm");

  // B finished first; A is still active, so the same label and clock name A again.
  const afterB = chatRows({
    items: [
      user("u1"),
      call("a", "running", { arguments: '{"path":"src/a.ts"}' }),
      call("b", "done", { arguments: '{"command":"pnpm test"}' }),
    ],
    ...working,
  });
  const live = afterB[1];
  if (live?.kind !== "turn") throw new Error("the live turn did not fold");
  expect(live.activeLabel).toBe("Reading src/a.ts");

  // Every action has finished while the turn continues: the row falls back to `Working`.
  const idle = chatRows({
    items: [user("u1"), call("a", "done"), call("b", "done")],
    ...working,
  });
  const settledWork = idle[1];
  if (settledWork?.kind !== "turn") throw new Error("the live turn did not fold");
  expect(settledWork.activeLabel).toBeNull();
});

test("an open reasoning stream is the live row's action", () => {
  const thinking: ChatItem = {
    kind: "reasoning",
    id: "r1",
    text: "Weighing the two fixes.",
    streaming: true,
  };
  const rows = chatRows({ items: [user("u1"), call("a", "running"), thinking], ...working });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the live turn did not fold");
  // Reasoning started after the call, so it is the most recent active action.
  expect(fold.activeLabel).toBe("Thinking");
});

test("a live turn with nothing to hide is a plain Working row", () => {
  const answer: ChatItem = {
    kind: "assistant-message",
    id: "a1",
    text: "Streaming…",
    streaming: true,
  };
  const rows = chatRows({ items: [user("u1"), answer], ...working });
  // The answer is not work, so it stays outside the fold; the fold has nothing to disclose.
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1", "a1"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the live turn did not fold");
  expect(fold.hidden.size).toBe(0);
  expect(fold.rows).toEqual([]);
  expect(fold.live).toBe(true);
});

test("a working session with no prompt yet keeps a plain Working row", () => {
  expect(chatRows({ items: [], turn: "working", turnStartedAt: 1_000 })).toEqual([
    { kind: "working", key: "working", startedAt: 1_000 },
  ]);
});

test("an aborted or failed turn does not fold, so the stopped work stays visible", () => {
  for (const turn of ["aborted", "error"] as const) {
    expect(
      chatRows({ items: [user("u1"), call("a", "done"), call("b", "done")], turn }).map(
        (row) => row.kind,
      ),
    ).toEqual(["item", "tool", "tool"]);
  }
});

test("only resolved requests enter the turn chronology", () => {
  const request: ChatItem = {
    kind: "user-request",
    id: "q1",
    request: "confirm",
    title: "Proceed?",
    body: null,
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "pending",
    answer: null,
  };
  const rows = chatRows({ items: [user("u1"), call("t1", "running"), request], ...working });
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the live turn did not fold");
  expect(fold.rows.map((row) => row.key)).toEqual(["t1"]);
  for (const status of ["answered", "dismissed", "expired"] as const) {
    const done = chatRows({ items: [user("u1"), { ...request, status }], ...settled });
    expect(done).toHaveLength(2);
    expect(done[1]).toMatchObject({ kind: "turn", hidden: new Set([request.id]) });
  }
});

test("a streaming reasoning row is hidden inside the live fold", () => {
  const thinking: ChatItem = {
    kind: "reasoning",
    id: "r1",
    text: "Weighing the two fixes.",
    streaming: true,
  };
  const rows = chatRows({ items: [user("u1"), thinking], ...working });
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the live turn did not fold");
  expect([...fold.hidden]).toEqual(["r1"]);
  expect(fold.activeLabel).toBe("Thinking");

  // A running call joins the same fold: the turn is one row whatever it is doing.
  const withCall = chatRows({ items: [user("u1"), thinking, call("t1", "running")], ...working });
  expect(withCall.map((row) => row.key)).toEqual(["u1", "turn:u1"]);
  const callFold = withCall[1];
  if (callFold?.kind !== "turn") throw new Error("the live turn did not fold");
  expect([...callFold.hidden]).toEqual(["r1", "t1"]);
  // The call started after the reasoning, so it is the row's action.
  expect(callFold.activeLabel).toBe("Reading t1.ts");
});

test("an empty reasoning phase still folds the turn, and adds no blank Thought row", () => {
  const empty: ChatItem = { kind: "reasoning", id: "r0", text: "  ", streaming: false };
  const rows = chatRows({ items: [user("u1"), empty, message("a1", "Done.")], ...settled });
  // The phase says the turn worked, so its header is `Worked`; the row itself has nothing to read.
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1", "a1"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  expect(fold.rows).toEqual([]);
  expect(fold.hidden.size).toBe(0);
});

test("only the current prompt can borrow session times when prompt timing is absent", () => {
  const rows = chatRows({
    items: [
      user("u1"),
      call("t1", "done"),
      message("a1", "One."),
      user("u2"),
      call("t2", "done"),
      message("a2", "Two."),
    ],
    turn: "settled",
    turnStartedAt: 1_000,
    turnEndedAt: 5_000,
  });
  const folds = rows.filter((row) => row.kind === "turn");
  expect(folds[0]).toMatchObject({ startedAt: null, endedAt: null, live: false });
  expect(folds[1]).toMatchObject({ startedAt: 1_000, endedAt: 5_000, live: false });
});

test("history uses recorded intervals and keeps interrupted work open after another turn starts", () => {
  const items: ChatItem[] = [];
  for (const outcome of ["settled", "aborted", "error"] as const) {
    items.push(
      {
        kind: "user-message",
        id: outcome,
        text: outcome,
        acceptedAt: 10,
        turn: { startedAt: 100, endedAt: 200, outcome },
      },
      readCall(`read-${outcome}`),
    );
  }
  const rows = chatRows({ items, turn: "working", turnStartedAt: 300 });
  expect(rows.map((row) => row.key)).toEqual([
    "settled",
    "turn:settled",
    "aborted",
    "read-aborted",
    "error",
    "read-error",
    "working",
  ]);
  expect(rows[1]).toMatchObject({ startedAt: 100, endedAt: 200, live: false });
  expect(rows.at(-1)).toMatchObject({ startedAt: 300 });
});

test("a steer stays visible inside the same timed turn and later work invalidates commentary", () => {
  const steer: ChatItem = {
    kind: "user-message",
    id: "s",
    steer: true,
    acceptedAt: 200,
    text: "also test",
  };
  const items: ChatItem[] = [
    { kind: "user-message", id: "u", text: "fix", turn: { startedAt: 100 } },
    readCall("first"),
    message("note", "Looking."),
    steer,
  ];
  expect([...terminalAssistantIds(items)]).toEqual([]);
  items.push(message("more", "Testing."), call("test", "running"));
  expect([...terminalAssistantIds(items)]).toEqual([]);
  const rows = chatRows({ items, ...working });
  expect(rows.map((row) => row.key)).toEqual(["u", "turn:u"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("missing live fold");
  expect(fold.startedAt).toBe(100);
  expect(fold.rows.map((row) => row.key)).toEqual(["first", "note", "s", "more", "test"]);
  expect(fold.rows.filter((row) => !fold.hidden.has(row.key))).toEqual([
    { kind: "item", key: "s", item: steer },
  ]);
  const done = [...items.slice(0, -1), readCall("test"), message("answer", "Done.")];
  expect([...terminalAssistantIds(done)]).toEqual(["answer"]);
  expect(
    chatRows({ items: done, ...settled, turnStartedAt: 100, turnEndedAt: 400 })[1],
  ).toMatchObject({
    key: "turn:u",
    startedAt: 100,
    endedAt: 400,
    live: false,
  });
});

test("a partial page and provider handoff never manufacture a prompt or absorb an earlier answer", () => {
  const items: ChatItem[] = [
    { kind: "user-message", id: "s", text: "continue", steer: true },
    readCall("old"),
    message("answer", "Done."),
    {
      kind: "provider-switch",
      id: "switch",
      fromKind: "pi",
      toKind: "claude",
      fromModel: null,
      toModel: null,
      handoff: { includedItems: 3, omittedItems: 0, truncated: false, charCount: 42 },
    },
    { kind: "notice", id: "notice", text: "Ready." },
    readCall("new"),
  ];
  expect([...terminalAssistantIds(items)]).toEqual(["answer"]);
  expect(chatRows({ items, ...working }).map((row) => row.key)).toEqual([
    "s",
    "old",
    "answer",
    "switch",
    "notice",
    "new",
    "working",
  ]);
});

test("an action is read from the call's shape, never its name", () => {
  expect(toolAction(call("a", "done", { name: "whatever", arguments: '{"path":"x"}' }))).toBe(
    "read",
  );
  expect(
    toolAction(call("b", "done", { name: "read", arguments: '{"command":"pnpm test"}' })),
  ).toBe("run");
  // A search carries a path too; the query is what makes it a search.
  expect(
    toolAction(call("c", "done", { name: "grep", arguments: '{"pattern":"x","path":"src"}' })),
  ).toBe("search");
  expect(toolAction(call("d", "done", { name: "apply_patch", arguments: '{"edits":[]}' }))).toBe(
    "edit",
  );
  expect(
    toolAction(
      call("e", "done", {
        name: "edit",
        arguments: '{"path":"x"}',
        diff: { path: "x", text: "--- x\n+++ x\n" },
      }),
    ),
  ).toBe("edit");
  expect(toolAction(call("f", "done", { name: "think", arguments: '{"thought":"hmm"}' }))).toBe(
    "other",
  );
  const write = call("write", "done", {
    name: "Write",
    arguments: '{"file_path":"new.ts","content":"hello"}',
  });
  expect(toolAction(write)).toBe("edit");
  expect(toolLabel(write)).toBe("Changed 1 file");
});

test("a call's row says what it did, in the reference's words", () => {
  expect(toolLabel(call("a", "done", { arguments: '{"path":"src/a.ts"}' }))).toBe("Read src/a.ts");
  expect(toolLabel(call("b", "done", { arguments: '{"path":""}' }))).toBe("Read file");
  expect(toolLabel(call("c", "done", { arguments: '{"command":"pnpm vitest run"}' }))).toBe(
    "pnpm vitest run",
  );
  expect(toolLabel(call("d", "running", { arguments: '{"command":"pnpm vitest run"}' }))).toBe(
    "Running pnpm",
  );
  expect(
    toolLabel(call("e", "done", { arguments: '{"pattern":"cookie","path":"src/x.ts"}' })),
  ).toBe("Searched cookie in x.ts");
  expect(toolLabel(call("f", "done", { diff: { path: "src/a.ts", text: "--- a\n+++ b\n" } }))).toBe(
    "Changed 1 file",
  );
  expect(toolLabel(call("g", "done", { arguments: '{"note":"looking"}' }))).toBe("looking");
});

test("a patch that changed several files counts them in its row", () => {
  const twoFiles = [
    "--- src/a.ts",
    "+++ src/a.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "--- src/b.ts",
    "+++ src/b.ts",
    "@@ -1 +1 @@",
    "-c",
    "+d",
    "",
  ].join("\n");
  const both = call("a", "done", { diff: { path: null, text: twoFiles } });
  expect(toolLabel(both)).toBe("Changed 2 files");
});

test("a turn's answer is the message that carries its actions, not its commentary", () => {
  const items: ChatItem[] = [
    user("u1"),
    message("a1", "First."),
    message("a2", "Second."),
    user("u2"),
    message("a3", "Third."),
  ];
  expect([...terminalAssistantIds(items)]).toEqual(["a2", "a3"]);
});

test("the expanded body carries the command the row truncated", () => {
  expect(
    toolCommand(call("a", "done", { arguments: '{"command":"pnpm vitest run --coverage"}' })),
  ).toBe("pnpm vitest run --coverage");
  expect(toolCommand(call("b", "done", { arguments: '{"path":"src/a.ts"}' }))).toBeUndefined();
  expect(toolCommand(call("c", "done", { arguments: "not json" }))).toBeUndefined();
});

test("a whole-file write is its path and its text, with the file's own line breaks", () => {
  expect(
    toolWrite(
      call("a", "done", {
        arguments: JSON.stringify({ file_path: "src/new.ts", content: "export {}\n\nexport *;\n" }),
      }),
    ),
  ).toEqual({ path: "src/new.ts", text: "export {}\n\nexport *;\n" });
  // A patch carries its own diff, and an edit of two strings has no whole file to show.
  expect(
    toolWrite(
      call("b", "done", {
        diff: { path: "src/a.ts", text: "--- a\n+++ b\n" },
        arguments: '{"path":"src/a.ts"}',
      }),
    ),
  ).toBeUndefined();
  expect(
    toolWrite(call("c", "done", { arguments: '{"old_string":"a","new_string":"b"}' })),
  ).toBeUndefined();
  expect(toolWrite(call("d", "done", { arguments: "not json" }))).toBeUndefined();
});

test("a command's program is found past assignments, wrappers and a shell's -c", () => {
  expect(commandProgramName("pnpm vitest run src/a.test.ts")).toBe("pnpm");
  expect(commandProgramName("FOO=1 BAR=2 pnpm test")).toBe("pnpm");
  expect(commandProgramName("env -i node script.mjs")).toBe("node");
  expect(commandProgramName('bash -lc "pnpm typecheck"')).toBe("pnpm");
  expect(commandProgramName("/usr/bin/git status")).toBe("git");
  expect(commandProgramName("")).toBeUndefined();
});

test("a search sentence names the query, the glob and the target it has", () => {
  expect(searchLabel({ pattern: "cookie", path: "src/lib/x.ts" })).toBe("Searched cookie in x.ts");
  expect(searchLabel({ glob: "**/*.ts" })).toBe("Searched files **/*.ts");
  expect(searchLabel({ query: "cookie", glob: "**/*.ts" })).toBe("Searched files **/*.ts");
  // A call that named no query, glob or target has no sentence; the caller falls through to the
  // argument hint, as T3's `formatSearchToolLabel` answers `undefined` there.
  expect(searchLabel({})).toBeUndefined();
});

test("the argument hint reads the first string of the shape, not the tool name", () => {
  expect(toolSummary('{"path":"src/a.ts","edits":[]}')).toBe("src/a.ts");
  expect(toolSummary('{"command":"pnpm test"}')).toBe("pnpm test");
  expect(toolSummary("not json")).toBe("not json");
  expect(toolSummary('{"count":2}')).toBe('{"count":2}');
});

test("the last pending request is the one the view answers", () => {
  const answered: ChatItem = {
    kind: "user-request",
    id: "q1",
    request: "confirm",
    title: "Proceed?",
    body: null,
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "answered",
    answer: true,
  };
  const pending: ChatItem = {
    ...answered,
    id: "q2",
    status: "pending",
    answer: undefined,
  };
  expect(pendingRequest([answered])).toBeUndefined();
  expect(pendingRequest([answered, pending])?.id).toBe("q2");
});

const subagent = (
  id: string,
  overrides: Partial<ChatSubagentDescriptor> = {},
): ChatSubagentDescriptor => ({
  id,
  parentSubagentId: null,
  origin: "provider_native",
  kind: "claude",
  runId: null,
  toolCallId: id,
  title: id,
  subtitle: null,
  status: "running",
  startedAt: null,
  endedAt: null,
  resultPreview: null,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const result = (
  id: string,
  subagentId: string,
  overrides: Partial<ChatSubagentResultItem> = {},
): ChatSubagentResultItem => ({
  kind: "subagent-result",
  id,
  subagentId,
  origin: "provider_native",
  agentKind: "claude",
  title: subagentId,
  model: null,
  status: "completed",
  endedAt: 500,
  resultPreview: "Done.",
  ...overrides,
});

test("a turn's subagents are one card between its folded work and its answer", () => {
  const items: ChatItem[] = [
    user("u1"),
    call("tool:t1", "done", { arguments: '{"task":"Explore"}' }),
    call("tool:t2", "done", { arguments: '{"task":"Review"}' }),
    message("a1", "Both launched."),
  ];
  const rows = chatRows({ items, ...settled, subagents: [subagent("t1"), subagent("t2")] });
  expect(rows.map((row) => row.key)).toEqual(["u1", "turn:u1", "subagent-group:u1", "a1"]);
  const fold = rows[1];
  if (fold?.kind !== "turn") throw new Error("the turn did not fold");
  // The card is the turn's sibling: expanding the fold never shows a second copy inside it.
  expect(fold.rows.map((row) => row.key)).toEqual(["tool:t1", "tool:t2"]);
  const group = rows[2];
  if (group?.kind !== "subagent-group") throw new Error("the group is missing");
  expect(group.members.map((member) => member.id)).toEqual(["t1", "t2"]);
});

test("a result row stays outside every fold and its parent's reaction folds after it", () => {
  const items: ChatItem[] = [
    user("u1"),
    call("tool:t1", "done"),
    message("a1", "Launched."),
    result("r1", "t1"),
    call("t2", "done", { arguments: '{"path":"src/a.ts"}' }),
    message("a2", "Read the result."),
  ];
  const rows = chatRows({ items, ...settled, subagents: [subagent("t1")] });
  expect(rows.map((row) => row.key)).toEqual([
    "u1",
    "turn:u1",
    "subagent-group:u1",
    "a1",
    "r1",
    "turn:r1",
    "a2",
  ]);
  // The reaction's fold carries its own key, so either disclosure moves alone.
  const reaction = rows[5];
  if (reaction?.kind !== "turn") throw new Error("the reaction did not fold");
  expect(reaction.rows.map((row) => row.key)).toEqual(["t2"]);
  expect([...reaction.hidden]).toEqual(["t2"]);
});

test("a result row with no parent reaction stays a row of its own", () => {
  const items: ChatItem[] = [user("u1"), call("tool:t1", "done"), result("r1", "t1")];
  expect(
    chatRows({ items, ...settled, subagents: [subagent("t1")] }).map((row) => row.key),
  ).toEqual(["u1", "turn:u1", "subagent-group:u1", "r1"]);
});

test("a Corral-managed subagent is placed by when it started", () => {
  const items: ChatItem[] = [
    {
      kind: "user-message",
      id: "u1",
      text: "Delegate",
      turn: { startedAt: 100, endedAt: 900, outcome: "settled" },
    },
    call("tool:t1", "done"),
    {
      kind: "user-message",
      id: "u2",
      text: "Again",
      turn: { startedAt: 1_000, endedAt: 2_000, outcome: "settled" },
    },
    call("tool:t2", "done"),
  ];
  const managed = subagent("managed", {
    origin: "corral_managed",
    toolCallId: null,
    startedAt: 1_500,
  });
  const rows = chatRows({ items, ...settled, subagents: [managed] });
  const groups = rows.filter((row) => row.kind === "subagent-group");
  expect(groups).toHaveLength(1);
  expect(groups[0]?.key).toBe("subagent-group:u2");
});

test("a nested subagent belongs to its parent's chat, not to the parent turn's card", () => {
  const items: ChatItem[] = [user("u1"), call("tool:t1", "done")];
  const rows = chatRows({
    items,
    ...settled,
    subagents: [subagent("t1"), subagent("nested", { parentSubagentId: "t1" })],
  });
  const group = rows.find((row) => row.kind === "subagent-group");
  if (group?.kind !== "subagent-group") throw new Error("the group is missing");
  expect(group.members.map((member) => member.id)).toEqual(["t1"]);
});

test("a subagent whose turn is not in the page is not drawn as a card", () => {
  const items: ChatItem[] = [user("u1"), readCall("t1")];
  const rows = chatRows({
    items,
    ...settled,
    subagents: [subagent("gone", { toolCallId: "elsewhere" })],
  });
  expect(rows.some((row) => row.kind === "subagent-group")).toBe(false);
});

test("startupPhase and dispatching show an intermediate row before working starts", () => {
  expect(chatRows({ items: [], turn: "idle", startupPhase: "starting" })).toEqual([
    { kind: "starting", key: "starting", phase: "starting" },
  ]);
  expect(chatRows({ items: [user("u1")], turn: "idle", dispatching: true })).toEqual([
    { kind: "item", key: "u1", item: user("u1") },
    { kind: "working", key: "working", startedAt: null },
  ]);
  expect(
    chatRows({
      items: [],
      turn: "working",
      turnStartedAt: 1_000,
      startupPhase: "connecting",
    }),
  ).toEqual([{ kind: "working", key: "working", startedAt: 1_000 }]);
});

test("compactionNoticeState distinguishes active compaction, completed compaction, and ordinary notices", () => {
  expect(
    compactionNoticeState({
      kind: "notice",
      id: "compaction:1",
      text: "Compacting context…",
    }),
  ).toBe("active");
  expect(
    compactionNoticeState({
      kind: "notice",
      id: "compaction:1",
      text: "Context compacted 120k → 30k tokens",
    }),
  ).toBe("completed");
  expect(
    compactionNoticeState({
      kind: "notice",
      id: "notice-1",
      text: "Compacting the conversation…",
    }),
  ).toBe("active");
  expect(
    compactionNoticeState({
      kind: "notice",
      id: "notice-2",
      text: "Compacted the conversation.",
    }),
  ).toBe("completed");
  expect(
    compactionNoticeState({
      kind: "notice",
      id: "notice-3",
      text: "Session resumed.",
    }),
  ).toBeNull();
});

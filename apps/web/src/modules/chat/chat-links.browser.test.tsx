import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import type { SessionsSnapshot } from "@corral/client/sessions-store";
import { Store } from "@corral/client/store";
import type { TasksSnapshot } from "@corral/client/tasks-store";
import type { ChatItem } from "@corral/protocol/chat";
import type { FileResolution, Session, Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { writeConfig } from "../../../test/config-command.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { writeRepoFile } from "../../../test/repo-file-command.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { ToastProvider } from "../../common/ui/index.ts";
import { LocalLinks, type ChatFiles } from "./local-links.tsx";
import { UserMessageItem } from "./chat-items.tsx";

const { newClient } = realServerClients();

/** A one-frame VP8 WebM (548 bytes, 16×16): Chromium decodes it, so the `<video>` really loads. */
const WEBM_BASE64 =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAH0EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggHe7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAWQAAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIytW+8ezQKLecgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgRC6gRCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PVY8CLY8WIytW+8ezQKLdnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuMTAwMDAwMDAwAB9DtnWo54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiIWEiAICAAwNYAD+/6tQgBxTu2uRu4+zgQC3iveBAfGCAbHwgQM=";

/** A 1×1 PNG: enough for a real `<img>` to decode, small enough to keep a fixture readable. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function seededTask(projectId: string, workspacePath: string, sessionId: string): Task {
  return {
    id: "task-links",
    projectId,
    title: "Local links",
    titleSource: "user",
    prompt: null,
    primarySessionId: sessionId,
    branch: "main",
    workspacePath,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
}

function seededSession(taskId: string, sessionId: string, launchCwd: string): Session {
  return {
    id: sessionId,
    taskId,
    launchCwd,
    kind: "pi",
    agentSessionId: "pi-links",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
}

function assistant(text: string): ChatItem {
  return { kind: "assistant-message", id: "a1", text, streaming: false };
}

function chatStoreWith(items: readonly ChatItem[]): ChatStore {
  return streamingChatStore(items).store;
}

/** The same store, with a way to push the next snapshot: a streamed message growing a delta at a time. */
function streamingChatStore(items: readonly ChatItem[]): {
  store: ChatStore;
  append: (delta: string) => void;
} {
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 0,
    state: IDLE_CHAT,
    items: [...items],
    hasOlder: false,
    oldestSeq: items.length > 0 ? 1 : null,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  return {
    store: {
      subscribe: state.subscribe,
      getSnapshot: state.getSnapshot,
      setWatching: () => {},
      loadOlder: () => Promise.resolve(),
      loadWindow: () => Promise.resolve(),
      reloadHistory: () => Promise.resolve(),
      close: () => {},
    },
    append: (delta) => {
      const snapshot = state.getSnapshot();
      const last = snapshot.items.at(-1);
      if (last?.kind !== "assistant-message") return;
      state.set({
        ...snapshot,
        sequence: (snapshot.sequence ?? 0) + 1,
        items: [...snapshot.items.slice(0, -1), { ...last, text: last.text + delta }],
      });
    },
  };
}

/**
 * The app with one real task (created through the API, so `files.*` knows its workspace) and one
 * seeded chat session whose only item is the assistant text under test. Seeding the stores is how
 * the chat tab's own tests open a lane without a driver; `prepare` writes files before the lane
 * mounts, so the first resolution already sees them.
 */
async function laneWith(text: string, prepare?: (repo: string) => Promise<void>) {
  const real = newClient();
  const tasks = new Store<TasksSnapshot>({ loaded: true, tasks: [] });
  const sessions = new Store<SessionsSnapshot>({ loaded: true, sessions: [] });
  const chatStore = chatStoreWith([assistant(text)]);
  const client: CorralClient = {
    ...real,
    tasks: {
      subscribe: tasks.subscribe,
      getSnapshot: tasks.getSnapshot,
      failure: { subscribe: () => () => {}, getSnapshot: () => undefined },
      retry: () => {},
      close: () => {},
    },
    sessions: {
      subscribe: sessions.subscribe,
      getSnapshot: sessions.getSnapshot,
      failure: { subscribe: () => () => {}, getSnapshot: () => undefined },
      retry: () => {},
      close: () => {},
    },
    openChat: () => chatStore,
  };
  await expect.poll(() => real.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo");
  const project = await real.connection.api.projects.add({ path: repo });
  const created = await real.connection.api.tasks.create({
    projectId: project.id,
    title: "Local links",
    workspace: { type: "main-worktree" },
  });
  await prepare?.(repo);
  // Chat file links resolve against a real session row, which is what carries the launch
  // directory; the seeded session in the store reuses that id for the chat view.
  const shell = await real.connection.api.sessions.start({
    taskId: created.id,
    kind: "shell",
    size: { cols: 80, rows: 24 },
  });
  tasks.set({
    loaded: true,
    tasks: [{ ...seededTask(project.id, created.workspacePath, shell.id), id: created.id }],
  });
  sessions.set({
    loaded: true,
    sessions: [seededSession(created.id, shell.id, created.workspacePath)],
  });
  const rendered = await renderApp(client, [`/?task=${created.id}`]);
  rendered.container.style.height = "100vh";
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  return { real, repo, task: created };
}

test("a resolved path is a link that opens the editor; an unresolved one stays text", async () => {
  await writeConfig({ editor: { command: "/bin/cat {file}" } });
  const { real, repo, task } = await laneWith(
    "Look at src/app.ts:3 and src/missing.ts, then done.",
    (root) => writeRepoFile(root, "src/app.ts", { text: "const answer = 42;\n" }),
  );

  // A file link is an action, not a URL: a button, so no `href` can be copied or opened.
  const link = page.getByRole("button", { name: "src/app.ts:3" });
  await expect.element(link).toBeVisible();
  // `src/missing.ts` is not in the workspace, so resolution left it plain text.
  await expect.element(page.getByRole("button", { name: /missing/ })).not.toBeInTheDocument();

  await link.click();

  // The editor runs as a loose terminal in the task's workspace, with the resolved absolute path.
  const opened = await vi.waitFor(async () => {
    const listed = await real.connection.api.terminals.list();
    const terminal = listed.find((each) => each.command === "/bin/cat");
    if (terminal === undefined) throw new Error("the editor terminal is not open yet");
    return terminal;
  });
  expect(opened.args).toEqual([`${repo}/src/app.ts`]);
  expect(opened.cwd).toBe(task.workspacePath);
  expect(opened.taskId).toBeNull();
  expect(opened.sessionId).toBeNull();
  // Clicking also shows it: the lane gives way to the terminal that was opened.
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("tab", { name: /^cat · / })).toBeVisible();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();

  // Closing that tab closes the process and the chat is the view left behind. The close control
  // lives on the tab itself; a terminal tab has no context menu of its own.
  const editorTab = page.getByRole("tab", { name: /^cat · / });
  await userEvent.hover(editorTab);
  const close = editorTab
    .element()
    .closest(".visual-tab")
    ?.querySelector<HTMLElement>('[aria-label^="Close "]');
  if (close === null || close === undefined) throw new Error("the tab has no close control");
  await userEvent.click(close);
  await vi.waitFor(async () => {
    const listed = await real.connection.api.terminals.list();
    expect(listed.find((each) => each.command === "/bin/cat")).toBeUndefined();
  });
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
});

test("an explicit Markdown link to a workspace path opens the editor", async () => {
  await writeConfig({ editor: { command: "/bin/cat {file}" } });
  const { real, repo } = await laneWith("See [the file](src/app.ts:3) for it.", (root) =>
    writeRepoFile(root, "src/app.ts", { text: "const answer = 42;\n" }),
  );

  // The label is the agent's words; the destination is the path that opens the editor.
  const link = page.getByRole("button", { name: "the file" });
  await expect.element(link).toBeVisible();
  await link.click();

  const opened = await vi.waitFor(async () => {
    const listed = await real.connection.api.terminals.list();
    const terminal = listed.find((each) => each.command === "/bin/cat");
    if (terminal === undefined) throw new Error("the editor terminal is not open yet");
    return terminal;
  });
  expect(opened.args).toEqual([`${repo}/src/app.ts`]);
});

test("a destination outside the workspace is refused in place, whichever way it arrives", async () => {
  const openTab = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    // The verifier's case: `[forbidden](/etc/passwd)` used to render as a plain anchor and open a
    // second tab on the static server. A reference link and a raw HTML anchor are the same hole.
    await laneWith(
      'Read [forbidden](/etc/passwd), [the reference][passwd], or <a href="/etc/passwd">raw</a>.\n\n[passwd]: /etc/passwd\n',
    );

    // The message rendered (its labels are there whatever the destinations become)…
    await expect.element(page.getByText(/forbidden/).first()).toBeVisible();
    // …and nothing in it is an anchor: the verifier's `[forbidden](/etc/passwd)` opened a tab from
    // one.
    expect(document.querySelectorAll("a")).toHaveLength(0);
    expect(document.querySelector('a[href*="passwd"]')).toBeNull();
    // In its place, one refusal per destination, once the lookup has answered.
    await expect.element(page.getByText(/outside the workspace/).first()).toBeVisible();
    expect(document.querySelectorAll('[role="note"]')).toHaveLength(3);

    const before = window.location.href;
    document
      .querySelector("article")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(window.location.href).toBe(before);
    expect(openTab).not.toHaveBeenCalled();
  } finally {
    openTab.mockRestore();
  }
});

test("an explicit link the lane does not own stays text and does not navigate", async () => {
  const openTab = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    // A relative destination that is not a file of the workspace, and a `mailto:`: both are text.
    await laneWith("Read [handbook](docs/handbook) or [the mail](mailto:dev@example.com) first.");
    await expect.element(page.getByText(/handbook/)).toBeVisible();
    await expect.element(page.getByText(/the mail/)).toBeVisible();
    // Neither destination became a link or an action: the lane owns no URL for them.
    expect(
      [...document.querySelectorAll("a, button")].filter((element) =>
        ["handbook", "the mail"].some((name) => element.textContent === name),
      ),
    ).toEqual([]);
    // No anchor at all in this lane: neither destination reached the DOM.
    expect(document.querySelectorAll("a")).toHaveLength(0);

    const before = window.location.href;
    await page.getByRole("log", { name: "Chat transcript" }).click();
    expect(window.location.href).toBe(before);
    expect(openTab).not.toHaveBeenCalled();
  } finally {
    openTab.mockRestore();
  }
});

test("an image previews inline and its lightbox is keyboard operable", async () => {
  await laneWith("Screenshot: shot.png", (repo) =>
    writeRepoFile(repo, "shot.png", { base64: PNG_BASE64 }),
  );

  const preview = page.getByRole("button", { name: "Preview shot.png" });
  await expect.element(preview).toBeVisible();
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();

  // The preview is a button, so a keyboard user opens the lightbox with Enter…
  preview.element().focus();
  await userEvent.keyboard("{Enter}");
  const lightbox = page.getByRole("dialog", { name: "shot.png" });
  await expect.element(lightbox).toBeVisible();
  // …and Escape closes it again.
  await userEvent.keyboard("{Escape}");
  await expect.element(lightbox).not.toBeInTheDocument();
});

test("a video previews inline as a video, with its lightbox", async () => {
  await laneWith("Recording: clip.webm", (repo) =>
    writeRepoFile(repo, "clip.webm", { base64: WEBM_BASE64 }),
  );

  await page.getByRole("button", { name: "Preview clip.webm" }).click();
  const lightbox = page.getByRole("dialog", { name: "clip.webm" });
  await expect.element(lightbox).toBeVisible();
  // Inline preview and lightbox: two `<video>` elements, the lightbox one with controls.
  await expect.poll(() => document.querySelectorAll("video").length).toBe(2);
  await userEvent.keyboard("{Escape}");
  await expect.element(lightbox).not.toBeInTheDocument();
});

test("a video whose bytes do not decode is one row too", async () => {
  await laneWith("Recording: broken.webm", (repo) =>
    writeRepoFile(repo, "broken.webm", { text: "not a webm at all" }),
  );
  await expect
    .element(page.getByRole("button", { name: "Open broken.webm in the editor" }))
    .toBeVisible();
  await expect.element(page.getByText(/Preview unavailable/)).toBeVisible();
});

test("bytes that do not decode become one row with the editor, not a broken frame", async () => {
  await laneWith("Screenshot: broken.png", (root) =>
    // A `.png` name with text inside: the extension says image, the bytes do not decode.
    writeRepoFile(root, "broken.png", { text: "this is not a png" }),
  );

  const row = page.getByRole("button", { name: "Open broken.png in the editor" });
  await expect.element(row).toBeVisible();
  await expect.element(page.getByRole("img", { name: "broken.png" })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Preview unavailable/)).toBeVisible();
});

test("a refused read becomes the same row, and the row's Open still reaches the editor", async () => {
  const open = vi.fn<(path: string, line?: number, column?: number) => Promise<void>>(async () => {
    throw new Error("Editor unavailable");
  });
  const target = {
    requested: "shot.png",
    path: "shot.png",
    name: "shot.png",
    kind: "file" as const,
    size: 2048,
    media: "image" as const,
    mime: "image/png",
    previewable: true,
  };
  const files: ChatFiles = {
    resolve: async (paths) =>
      paths.map((requested) => ({ status: "ok" as const, target: { ...target, requested } })),
    read: async () => {
      throw new Error("the server refused the read");
    },
    open,
  };
  await render(
    <ToastProvider>
      <div className="h-screen w-full">
        <ChatView
          store={chatStoreWith([assistant("Screenshot: shot.png")])}
          agent="pi"
          followUp={true}
          files={files}
          onSend={async () => {}}
          onAbort={async () => {}}
          onRespond={async () => ({ status: "answered" })}
          onChangeModel={() => {}}
          onChangeReasoning={() => {}}
        />
      </div>
    </ToastProvider>,
  );

  await expect.element(page.getByText(/Preview unavailable/)).toBeVisible();
  await page.getByRole("button", { name: "Open shot.png in the editor" }).click();
  await expect.element(page.getByText("shot.png: Editor unavailable")).toBeVisible();
  expect(page.getByRole("alert").elements()).toHaveLength(0);
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith("shot.png", undefined, undefined));
});

test("a streaming lane asks about each path once, and never retries a refused lookup", async () => {
  // A refused lookup is a transport problem, not a path that appeared again: one ask per path.
  const resolve = vi.fn<(paths: readonly string[]) => Promise<FileResolution[]>>(async () => {
    throw new Error("the server refused the lookup");
  });
  const files: ChatFiles = {
    resolve,
    read: async () => {
      throw new Error("no reads here");
    },
    open: async () => undefined,
  };
  const { store, append } = streamingChatStore([assistant("See src/app.ts")]);
  await render(
    <div className="h-screen w-full">
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={files}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );
  await expect.element(page.getByText("See src/app.ts")).toBeVisible();
  await vi.waitFor(() => expect(resolve.mock.calls.length).toBe(1));

  // Three deltas naming the same path: an in-flight or already-asked path is not asked again.
  append(" now");
  append(" please");
  append(", see src/app.ts again");
  // The appended text is on screen, so every delta's render ran; a re-ask would already be counted.
  await expect
    .element(page.getByRole("article", { name: "Agent message" }))
    .toMatchTextContent(/see src\/app\.ts again/);
  expect(resolve.mock.calls.length).toBe(1);
});

test("a media file too large to preview is one row, not a broken image", async () => {
  const tooLarge = {
    requested: "shot.png",
    path: "shot.png",
    name: "shot.png",
    kind: "file" as const,
    size: 9_000_000,
    media: "image" as const,
    mime: "image/png",
    previewable: false,
  };
  const open = vi.fn<(path: string, line?: number, column?: number) => Promise<void>>(
    async () => undefined,
  );
  const files: ChatFiles = {
    resolve: async (paths) =>
      paths.includes("shot.png")
        ? [{ status: "ok", target: tooLarge }]
        : paths.map((requested) => ({ status: "missing" as const, requested })),
    read: async () => {
      throw new Error("a file past the preview bound is never read");
    },
    open,
  };
  await render(
    <div className="h-screen w-full">
      <ChatView
        store={chatStoreWith([assistant("Screenshot: shot.png")])}
        agent="pi"
        followUp={true}
        files={files}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );

  await expect.element(page.getByText("Too large to preview · 8.6 MB")).toBeVisible();
  await expect.element(page.getByRole("img", { name: "shot.png" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Open shot.png in the editor" }).click();
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith("shot.png", undefined, undefined));
});

test("a server without files.* says so once and leaves the paths as text", async () => {
  // A daemon from before this slice on the same protocol answers oRPC's own "no procedure
  // matched" (§ `packages/client/src/rpc-errors.ts` `procedureMissing`, as C6's finish bar does).
  const { ORPCError } = await import("@orpc/client");
  const resolve = vi.fn<(paths: readonly string[]) => Promise<FileResolution[]>>(async () => {
    throw new ORPCError("NOT_FOUND", { message: "No procedure matched" });
  });
  const files: ChatFiles = {
    resolve,
    read: async () => {
      throw new Error("this server has no file bytes");
    },
    open: async () => undefined,
  };
  const { store, append } = streamingChatStore([assistant("See src/app.ts and src/b.ts")]);
  await render(
    <div className="h-screen w-full">
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={files}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
      />
    </div>,
  );

  await expect.element(page.getByText(/does not offer file links/)).toBeVisible();
  // One muted line, however many paths the message names.
  expect(document.querySelectorAll('p[role="note"]')).toHaveLength(1);
  // The paths stay the text they already were: no link, no editor action.
  expect(document.querySelectorAll("a")).toHaveLength(0);
  await expect.element(page.getByText(/src\/app\.ts/)).toBeVisible();

  // A streaming delta with another path does not ask the old server again, and adds no line.
  const asked = resolve.mock.calls.length;
  append(" and src/c.ts too");
  await expect
    .element(page.getByRole("article", { name: "Agent message" }))
    .toMatchTextContent(/and src\/c\.ts too/);
  expect(resolve.mock.calls.length).toBe(asked);
  expect(document.querySelectorAll('p[role="note"]')).toHaveLength(1);
});

test("a web link goes to the desktop shell instead of loading in the app window", async () => {
  const opened = vi.fn<(url: string) => Promise<void>>(async () => undefined);
  const openTab = vi.spyOn(window, "open").mockReturnValue(null);
  // The preload bridge is what makes this the desktop app.
  window.corral = { server: async () => null, openExternal: opened };
  try {
    await laneWith("Read https://example.com/docs for the details.");
    const before = window.location.href;

    const link = page.getByRole("link", { name: "https://example.com/docs" });
    await expect.element(link).toBeVisible();
    await link.click();

    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith("https://example.com/docs"));
    // The shell is the only path in the desktop app: no browser tab, no navigation here.
    expect(openTab).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
  } finally {
    openTab.mockRestore();
    delete window.corral;
  }
});

test("in a browser a web link opens a new tab, and this window stays where it was", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    await laneWith("Read https://example.com/docs for the details.");
    const before = window.location.href;

    await page.getByRole("link", { name: "https://example.com/docs" }).click();

    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        "https://example.com/docs",
        "_blank",
        "noopener,noreferrer",
      ),
    );
    expect(window.location.href).toBe(before);
  } finally {
    open.mockRestore();
  }
});

test("user message renders resolved workspace file chips, outside notes, unresolved text, active skills, and literal Markdown", async () => {
  const open = vi.fn<(path: string, line?: number, column?: number) => Promise<void>>(
    async () => undefined,
  );
  const files: ChatFiles = {
    resolve: async (paths) =>
      paths.map((requested) => {
        if (requested === "src/app.ts") {
          return {
            status: "ok" as const,
            target: {
              requested,
              path: requested,
              name: "app.ts",
              kind: "file" as const,
              size: 100,
              media: null,
              mime: "text/plain",
              previewable: false,
            },
          };
        }
        if (requested === "/etc/passwd") {
          return { status: "outside" as const, requested };
        }
        return { status: "missing" as const, requested };
      }),
    read: async () => {
      throw new Error("no reads here");
    },
    open,
  };
  const text = [
    "# literal heading",
    "---",
    "```ts",
    "**bold**",
    "```",
    "Open [app.ts](src/app.ts), skip [missing.ts](src/missing.ts), refuse [passwd](/etc/passwd).",
    "Run $review not $unknown or $10k.",
  ].join("\n");

  await render(
    <ToastProvider>
      <LocalLinks
        files={files}
        texts={[]}
        extraPaths={["src/app.ts", "src/missing.ts", "/etc/passwd"]}
      >
        <UserMessageItem
          item={{ kind: "user-message", id: "u1", text }}
          skills={new Set(["review"])}
        />
      </LocalLinks>
    </ToastProvider>,
  );

  const article = page.getByRole("article", { name: "Your message" }).element();
  expect(article.querySelector("h1, hr, pre, code, strong")).toBeNull();

  const fileChip = page.getByRole("button", { name: "app.ts" });
  await expect.element(fileChip).toBeVisible();
  await fileChip.click();
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith("src/app.ts", undefined, undefined));

  expect(article.textContent).toContain("[missing.ts](src/missing.ts)");
  expect(page.getByRole("button", { name: /missing/ }).elements()).toHaveLength(0);
  expect(page.getByRole("button", { name: /passwd/ }).elements()).toHaveLength(0);
  await expect.element(page.getByText(/outside the workspace/)).toBeVisible();

  const skillChips = article.querySelectorAll('[data-kind="skill"]');
  expect(skillChips).toHaveLength(1);
  expect(skillChips[0]?.textContent).toBe("$review");
  expect(article.textContent).toContain("$unknown");
  expect(article.textContent).toContain("$10k");
});

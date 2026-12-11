import type { ChatSearchResult } from "@corral/protocol/rpc";
import type { VisualTaskRow } from "../../common/ui/index.ts";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { SearchDialog } from "./search-dialog.tsx";

const searchDialog = () => page.getByRole("dialog", { name: "Search tasks and messages" });
const searchInput = () =>
  searchDialog().getByRole("combobox", { name: "Search tasks and messages" });
const list = () => searchDialog().getByRole("listbox", { name: "Results" });
const option = (name: RegExp) => searchDialog().getByRole("option", { name });
const highlighted = () => list().element().querySelector<HTMLElement>("[data-highlighted]");

const row = (
  id: string,
  title: string,
  options: {
    project?: string;
    branch?: string | null;
    settled?: boolean;
    snoozed?: boolean;
    status?: VisualTaskRow["status"];
    activityAge?: string;
  } = {},
): VisualTaskRow => {
  const project = options.project ?? "corral";
  const branch = options.branch === undefined ? `corral/${id}` : options.branch;
  const activityAt = 1_700_000_000_000;
  return {
    id,
    title,
    project,
    projectInitial: project[0]!.toUpperCase(),
    workspacePath: `/work/${id}`,
    hasSource: false,
    ...(branch === null ? {} : { copyBranch: branch }),
    ...(options.settled === true ? { settled: true } : {}),
    ...(options.snoozed === true ? { snoozed: true } : {}),
    ...(options.status === undefined ? {} : { status: options.status }),
    activityAt,
    activityAge: options.activityAge ?? "1h",
    metadata: { project, ...(branch === null ? {} : { branch }) },
  };
};

const hit = (overrides: Partial<ChatSearchResult> = {}): ChatSearchResult => ({
  taskId: "t1",
  sessionId: "s1",
  subagentId: null,
  seq: 1,
  itemId: "m1",
  snippet: "the matched line",
  updatedAt: 1,
  ...overrides,
});

function props(
  rows: readonly VisualTaskRow[],
  options: {
    searchMessages?: (query: string) => Promise<ChatSearchResult[]>;
    onOpen?: (id: string) => void;
    onReveal?: (found: ChatSearchResult) => void;
    onClose?: () => void;
  } = {},
) {
  return {
    rows,
    searchMessages:
      options.searchMessages ?? vi.fn<() => Promise<ChatSearchResult[]>>(async () => []),
    onOpen: options.onOpen ?? vi.fn<(id: string) => void>(),
    onReveal: options.onReveal ?? vi.fn<(found: ChatSearchResult) => void>(),
    onClose: options.onClose ?? vi.fn<() => void>(),
  };
}

/** An answer the test can hold open, so two requests can settle in either order. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

test("opening focuses one search field over one list, and the first row is the visible selection", async () => {
  await render(<SearchDialog {...props([row("t1", "Fix login"), row("t2", "Write docs")])} />);

  await expect.element(searchInput()).toHaveFocus();
  // One query, one field: no task/chat mode switch sits beside this search.
  expect(searchDialog().getByRole("combobox").elements()).toHaveLength(1);
  // The sr-only title names the dialog for assistive tech; the visible box has no title band.
  const heading = searchDialog().getByText("Search tasks and messages").element().parentElement;
  if (heading === null) throw new Error("the title has no header");
  const headingBox = heading.getBoundingClientRect();
  expect(Math.max(headingBox.width, headingBox.height)).toBeLessThanOrEqual(1);
  expect(document.querySelectorAll('[data-slot="dialog-description"]')).toHaveLength(0);
  expect(searchDialog().element().querySelectorAll('[data-slot="dialog-footer"]')).toHaveLength(0);
  expect(searchDialog().getByRole("button").elements()).toHaveLength(0);

  await expect.element(list()).toBeVisible();
  // The frame's one label names the group; the field sits under the dialog's own row.
  await expect.element(searchDialog().getByText("Results", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Fix login/));
});

test("typing filters the list and Enter opens the highlighted task", async () => {
  const onOpen = vi.fn<(id: string) => void>();
  const propsFor = props([row("t1", "Fix login"), row("t2", "Write docs")], { onOpen });
  await render(<SearchDialog {...propsFor} />);
  await expect.element(searchInput()).toHaveFocus();

  await userEvent.keyboard("docs");
  await expect.element(option(/Write docs/)).toBeVisible();
  await expect.element(option(/Fix login/)).not.toBeInTheDocument();
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Write docs/));

  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("t2");
  await vi.waitFor(() => expect(propsFor.onClose).toHaveBeenCalledOnce());
});

test("Arrow keys move the selection and wrap, and Escape closes without opening", async () => {
  const onOpen = vi.fn<(id: string) => void>();
  const propsFor = props([row("t1", "Fix login"), row("t2", "Write docs")], { onOpen });
  await render(<SearchDialog {...propsFor} />);
  await expect.element(searchInput()).toHaveFocus();

  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Fix login/));
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Write docs/));
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Fix login/));
  await userEvent.keyboard("{ArrowUp}");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Write docs/));

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(propsFor.onClose).toHaveBeenCalledOnce());
  expect(onOpen).not.toHaveBeenCalled();
});

test("an empty or punctuation-only query shows the task list without asking the content index", async () => {
  const searchMessages = vi.fn<(query: string) => Promise<ChatSearchResult[]>>(async () => []);
  await render(<SearchDialog {...props([row("t1", "Fix login")], { searchMessages })} />);
  await expect.element(searchInput()).toHaveFocus();
  await expect.element(option(/Fix login/)).toBeVisible();

  await searchInput().fill("!!! …");
  await expect.element(searchDialog().getByText("No results found")).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(searchMessages).not.toHaveBeenCalled();
});

test("content hits join below the ranked tasks, and Enter on a snippet reveals its exact item", async () => {
  const snippet = hit({ subagentId: "child-1", itemId: "m9", snippet: "child login detail" });
  const searchMessages = vi.fn<() => Promise<ChatSearchResult[]>>(async () => [snippet]);
  const onOpen = vi.fn<(id: string) => void>();
  const onReveal = vi.fn<(found: ChatSearchResult) => void>();
  await render(
    <SearchDialog
      {...props([row("t1", "Fix login"), row("t2", "Other work")], {
        searchMessages,
        onOpen,
        onReveal,
      })}
    />,
  );

  await searchInput().fill("login");
  await expect.element(option(/child login detail/)).toBeVisible();
  // The task's own title match stays above the snippet from the same task.
  const labels = list()
    .getByRole("option")
    .elements()
    .map((element) => element.getAttribute("aria-label") ?? "");
  expect(labels[0]).toMatch(/Fix login/);
  expect(labels[1]).toMatch(/child login detail/);

  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Fix login/));
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() =>
    expect(highlighted()?.getAttribute("aria-label")).toMatch(/child login detail/),
  );
  await userEvent.keyboard("{Enter}");
  expect(onReveal).toHaveBeenCalledExactlyOnceWith(snippet);
  expect(onOpen).not.toHaveBeenCalled();
});

test("a repeated hit collapses, and the server's message order stays", async () => {
  const second = hit({ itemId: "m2", snippet: "second match" });
  const first = hit({ itemId: "m1", snippet: "first match" });
  const searchMessages = vi.fn<() => Promise<ChatSearchResult[]>>(async () => [
    second,
    first,
    second,
  ]);
  await render(<SearchDialog {...props([row("t1", "Login docs")], { searchMessages })} />);

  await searchInput().fill("login");
  await expect.element(option(/second match/)).toBeVisible();
  await expect.element(option(/first match/)).toBeVisible();
  const snippets = list()
    .getByRole("option")
    .elements()
    .map((element) => element.textContent ?? "");
  expect(snippets.filter((text) => text.includes("second match"))).toHaveLength(1);
  expect(snippets.findIndex((text) => text.includes("second match"))).toBeLessThan(
    snippets.findIndex((text) => text.includes("first match")),
  );
});

test("a settled row is listed and opens as it is, and a subagent hit keeps its scope", async () => {
  const settled = row("t1", "Old work", { settled: true });
  const found = hit({ taskId: "t1", subagentId: "child-2", snippet: "old child line" });
  const onReveal = vi.fn<(value: ChatSearchResult) => void>();
  await render(
    <SearchDialog
      {...props([settled], {
        searchMessages: vi.fn<() => Promise<ChatSearchResult[]>>(async () => [found]),
        onReveal,
      })}
    />,
  );

  await expect.element(option(/Old work/)).toMatchTextContent(/settled/);
  await searchInput().fill("old");
  await expect.element(option(/old child line/)).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() =>
    expect(highlighted()?.getAttribute("aria-label")).toMatch(/old child line/),
  );
  await userEvent.keyboard("{Enter}");

  expect(onReveal).toHaveBeenCalledExactlyOnceWith(found);
  expect(onReveal.mock.calls[0]?.[0].subagentId).toBe("child-2");
});

test("a snoozed task is listed, opens from its row, and reveals its message hit", async () => {
  const snoozed = row("t1", "Nap work", { snoozed: true });
  const found = hit({ taskId: "t1", snippet: "nap break" });
  const onOpen = vi.fn<(id: string) => void>();
  const onReveal = vi.fn<(value: ChatSearchResult) => void>();
  const searchMessages = vi.fn<() => Promise<ChatSearchResult[]>>(async () => [found]);

  const first = await render(
    <SearchDialog {...props([snoozed], { searchMessages, onOpen, onReveal })} />,
  );
  await searchInput().fill("nap");
  await expect.element(option(/nap break/)).toBeVisible();
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Nap work/));
  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("t1");
  expect(onReveal).not.toHaveBeenCalled();
  await first.unmount();

  const reveal = vi.fn<(value: ChatSearchResult) => void>();
  await render(<SearchDialog {...props([snoozed], { searchMessages, onReveal: reveal })} />);
  await searchInput().fill("nap");
  await expect.element(option(/nap break/)).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/nap break/));
  await userEvent.keyboard("{Enter}");
  expect(reveal).toHaveBeenCalledExactlyOnceWith(found);
});

test("a response for an older query never replaces results or redirects Enter", async () => {
  const first = deferred<ChatSearchResult[]>();
  const second = deferred<ChatSearchResult[]>();
  const searchMessages = vi.fn<(query: string) => Promise<ChatSearchResult[]>>((query) =>
    query === "first" ? first.promise : second.promise,
  );
  const onReveal = vi.fn<(value: ChatSearchResult) => void>();
  const onOpen = vi.fn<(id: string) => void>();
  await render(
    <SearchDialog {...props([row("t1", "Destination")], { searchMessages, onReveal, onOpen })} />,
  );

  await searchInput().fill("first");
  await vi.waitFor(() => expect(searchMessages).toHaveBeenCalledWith("first"));
  await searchInput().fill("second");
  await vi.waitFor(() => expect(searchMessages).toHaveBeenCalledWith("second"));

  const secondHit = hit({ itemId: "m2", snippet: "second answer" });
  second.resolve([secondHit]);
  await expect.element(option(/second answer/)).toBeVisible();

  const firstHit = hit({ itemId: "m1", snippet: "first answer" });
  first.resolve([firstHit]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect.element(option(/first answer/)).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(highlighted()?.getAttribute("aria-label")).toMatch(/second answer/),
  );

  await userEvent.keyboard("{Enter}");
  expect(onReveal).toHaveBeenCalledExactlyOnceWith(secondHit);
  expect(onOpen).not.toHaveBeenCalled();
});

test("a late content answer keeps the task the user already highlighted", async () => {
  const pending = deferred<ChatSearchResult[]>();
  const searchMessages = vi.fn<(query: string) => Promise<ChatSearchResult[]>>(
    () => pending.promise,
  );
  const onOpen = vi.fn<(id: string) => void>();
  await render(
    <SearchDialog
      {...props([row("t1", "Login alpha"), row("t2", "Login beta")], {
        searchMessages,
        onOpen,
      })}
    />,
  );

  await searchInput().fill("login");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Login alpha/));
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Login beta/));

  pending.resolve([hit({ taskId: "t2", itemId: "m7", snippet: "late answer" })]);
  await expect.element(option(/late answer/)).toBeVisible();
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/Login beta/));

  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("t2");
});

test("a failing content search leaves the local matches usable", async () => {
  const searchMessages = vi.fn<() => Promise<ChatSearchResult[]>>(async () => {
    throw new Error("content index unavailable");
  });
  const onOpen = vi.fn<(id: string) => void>();
  await render(<SearchDialog {...props([row("t1", "Fix login")], { searchMessages, onOpen })} />);

  await searchInput().fill("login");
  await expect.element(option(/Fix login/)).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(option(/Fix login/)).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("t1");
});

test("a scratch task joins the same list as No project and opens with Enter", async () => {
  const scratch = row("t1", "Scratch notes", { project: "No project", branch: null });
  const onOpen = vi.fn<(id: string) => void>();
  const propsFor = props([scratch, row("t2", "Project work")], { onOpen });
  await render(<SearchDialog {...propsFor} />);
  await expect.element(searchInput()).toHaveFocus();

  await expect.element(option(/Scratch notes/)).toMatchTextContent(/No project/);
  await expect.element(option(/Project work/)).toMatchTextContent(/corral/);

  await userEvent.keyboard("scratch");
  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("t1");
  await vi.waitFor(() => expect(propsFor.onClose).toHaveBeenCalledOnce());
});

test("the dialog follows its rows up to the list's cap, and an empty answer is one row", async () => {
  const many = Array.from({ length: 20 }, (_unused, index) => row(`t${index}`, `Task ${index}`));
  const heights: number[] = [];
  for (const rows of [[row("t1", "One task")], many.slice(0, 4), many, many.slice(0, 19)]) {
    const screen = await render(<SearchDialog {...props(rows)} />);
    await expect.element(searchInput()).toHaveFocus();
    const dialog = searchDialog().element();
    if (!(dialog instanceof HTMLElement)) throw new Error("the search is not an element");
    heights.push(dialog.offsetHeight);
    await screen.unmount();
  }

  // One row, four rows, then the cap: adding a row past the cap changes nothing.
  expect(heights[0]!).toBeLessThan(heights[1]!);
  expect(heights[2]!).toBeGreaterThan(heights[1]!);
  expect(heights[3]).toBe(heights[2]);

  const screen = await render(<SearchDialog {...props([row("t1", "Fix login")])} />);
  await expect.element(searchInput()).toHaveFocus();
  await userEvent.keyboard("zz");
  await expect.element(searchDialog().getByText("No results found")).toBeVisible();
  const empty = searchDialog().element();
  if (!(empty instanceof HTMLElement)) throw new Error("the search is not an element");
  // An empty answer is one centered line in place of the list, shorter than a one-row list.
  expect(empty.offsetHeight).toBeLessThan(heights[0]!);
  const line = searchDialog().element().querySelector('[data-slot="picker-empty"]');
  if (!(line instanceof HTMLElement)) throw new Error("the empty answer has no line");
  expect(line.getBoundingClientRect().height).toBeLessThanOrEqual(40);
  expect(searchDialog().getByRole("listbox").elements()).toHaveLength(0);
  await screen.unmount();
});

test("a row shows the recorded branch beside its project, and an unbranched task shows only the project", async () => {
  const branched = row("t1", "Archived work");
  const detached = row("t2", "Detached work", { branch: null });
  await render(<SearchDialog {...props([branched, detached])} />);

  await expect.element(option(/Archived work/)).toMatchTextContent(/corral · corral\/t1/);
  expect(
    option(/Archived work/)
      .element()
      .getAttribute("aria-label"),
  ).toContain("branch corral/t1");

  const plain = option(/Detached work/);
  await expect.element(plain).toMatchTextContent(/corral/);
  await expect.element(plain).not.toMatchTextContent(/corral\/t2|HEAD|no branch/);
  expect(plain.element().getAttribute("aria-label")).not.toMatch(/branch /);
});

test("the status the sidebar shows for a task rides its search row, with one age per row", async () => {
  await render(
    <SearchDialog
      {...props([
        row("t1", "Busy task", {
          status: { tone: "working", label: "Working" },
          activityAge: "4m",
        }),
        row("t2", "Finished task", {
          status: { tone: "done", label: "Done", time: "2m" },
          activityAge: "2m",
        }),
      ])}
    />,
  );

  // The status keeps its label; the row's own age sits at the right for every row.
  await expect.element(option(/Busy task/)).toMatchTextContent(/Working4m/);
  await expect.element(option(/Finished task/)).toMatchTextContent(/Done2m/);
  // A status's own time is not printed twice.
  expect(
    option(/Finished task/)
      .element()
      .textContent?.match(/2m/g),
  ).toHaveLength(1);
});

test("removing the selected task while the search is open falls back to the first remaining one", async () => {
  const beta = row("t2", "Archived beta");
  const alpha = row("t1", "Archived alpha");
  const onOpen = vi.fn<(id: string) => void>();
  const onClose = vi.fn<() => void>();
  const screen = await render(<SearchDialog {...props([beta, alpha], { onOpen, onClose })} />);
  await expect.element(searchInput()).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/alpha/));

  await screen.rerender(<SearchDialog {...props([beta], { onOpen, onClose })} />);
  await expect.element(option(/Archived alpha/)).not.toBeInTheDocument();
  await vi.waitFor(() => expect(highlighted()?.getAttribute("aria-label")).toMatch(/beta/));

  await userEvent.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("t2");
});

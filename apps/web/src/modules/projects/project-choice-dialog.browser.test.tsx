import type { Project } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ProjectChoiceDialog } from "./project-choice-dialog.tsx";

const project = (
  id: string,
  name: string,
  path: string,
  pinnedAt: number | null = null,
): Project => ({
  id,
  name,
  path,
  defaultBaseBranch: "main",
  pinnedAt,
});

const alpha = project("alpha", "alpha", "/repos/alpha");
const beta = project("beta", "beta", "/repos/beta");
const pinnedBeta = project("beta", "beta", "/repos/beta", 1);

async function renderDialog(
  projects: readonly Project[],
  overrides: Partial<Parameters<typeof ProjectChoiceDialog>[0]> = {},
) {
  const onChoose = vi.fn<(projectId: string | null) => void>();
  const onSetPinned = vi.fn<(id: string, pinned: boolean) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const onClose = vi.fn<() => void>();
  const screen = await render(
    <ProjectChoiceDialog
      projects={projects}
      projectRecency={new Map()}
      onChoose={onChoose}
      onSetPinned={onSetPinned}
      onClose={onClose}
      {...overrides}
    />,
  );
  return { screen, onChoose, onSetPinned, onClose };
}

const search = () => page.getByRole("combobox", { name: "Search projects" });
const choose = (name: string) => page.getByRole("option", { name, exact: true });
const list = () => page.getByRole("listbox", { name: "Projects" });
const highlightedName = () =>
  list().element().querySelector<HTMLElement>("[data-highlighted]")?.getAttribute("aria-label");
const expectHighlight = (name: string) => vi.waitFor(() => expect(highlightedName()).toBe(name));
const optionNames = () =>
  list()
    .getByRole("option")
    .elements()
    .map((option) => option.getAttribute("aria-label"));

test("search filters projects by name and path and No project by label", async () => {
  const { screen } = await renderDialog([alpha, beta]);
  await expect.element(search()).toHaveFocus();
  expect(optionNames()).toEqual(["alpha", "beta", "No project"]);

  await userEvent.fill(search(), "bet");
  expect(optionNames()).toEqual(["beta"]);
  await userEvent.fill(search(), "/repos/alpha");
  expect(optionNames()).toEqual(["alpha"]);
  await userEvent.fill(search(), " No PROJECT ");
  expect(optionNames()).toEqual(["No project"]);
  await screen.unmount();
});

test("an empty install offers No project, and a query with no matches shows no options", async () => {
  const empty = await renderDialog([]);
  expect(optionNames()).toEqual(["No project"]);
  await expect.element(page.getByText(/No projects found/)).not.toBeInTheDocument();
  expect(document.querySelector('[data-slot="path-picker-message"]')).toBeNull();
  await empty.screen.unmount();

  const { screen } = await renderDialog([alpha, beta]);
  await userEvent.fill(search(), "nothing matches");
  expect(optionNames()).toEqual([]);
  await expect.element(page.getByText(/No projects found/)).not.toBeInTheDocument();
  expect(document.querySelector('[data-slot="path-picker-message"]')).toBeNull();
  await screen.unmount();
});

test("pins keep their order above recency; equal and absent history sort by name", async () => {
  const pinnedAardvark = project("aardvark", "aardvark", "/repos/aardvark", 2);
  const zulu = project("zulu", "zulu", "/repos/zulu");
  const { screen } = await renderDialog([pinnedBeta, zulu, pinnedAardvark, alpha], {
    projectRecency: new Map([
      [null, 100],
      [zulu.id, 100],
      [pinnedAardvark.id, 50],
    ]),
  });
  expect(optionNames()).toEqual(["beta", "aardvark", "No project", "zulu", "alpha"]);
  await userEvent.fill(search(), "/repos");
  expect(optionNames()).toEqual(["beta", "aardvark", "zulu", "alpha"]);
  await userEvent.fill(search(), "alpha");
  expect(optionNames()).toEqual(["alpha"]);
  await screen.unmount();
});

test("ArrowDown and ArrowUp walk the whole list in order and wrap at both ends", async () => {
  const { screen } = await renderDialog([alpha, pinnedBeta]);
  await expect.element(search()).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("beta");
  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("alpha");
  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("No project");
  // One more down from the last row lands on the first instead of parking on the field.
  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("beta");
  // Up from the first row lands on the last one.
  await userEvent.keyboard("{ArrowUp}");
  await expectHighlight("No project");
  await expect.element(search()).toHaveFocus();
  await screen.unmount();
});

test("Enter chooses the highlighted project", async () => {
  const { onChoose, screen } = await renderDialog([alpha, pinnedBeta]);
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("beta");
  await userEvent.keyboard("{Enter}");
  expect(onChoose).toHaveBeenLastCalledWith("beta");
  await screen.unmount();
});

test("Enter chooses the No project row", async () => {
  const { onChoose, screen } = await renderDialog([alpha, pinnedBeta]);
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}".repeat(3));
  await expectHighlight("No project");
  await userEvent.keyboard("{Enter}");
  expect(onChoose).toHaveBeenLastCalledWith(null);
  await screen.unmount();
});

test("Enter without a highlight does nothing", async () => {
  const { onChoose, screen } = await renderDialog([alpha]);
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onChoose).not.toHaveBeenCalled();
  await screen.unmount();
});

test("typing clears the highlight, so Enter cannot press a stale row", async () => {
  const { onChoose, screen } = await renderDialog([alpha, beta]);
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("alpha");
  await userEvent.type(search(), "bet");
  await vi.waitFor(() => expect(highlightedName()).toBeUndefined());
  expect(optionNames()).toEqual(["beta"]);
  await userEvent.keyboard("{Enter}");
  expect(onChoose).not.toHaveBeenCalled();
  await screen.unmount();
});

test("the highlighted row scrolls into view and the long list scrolls inside its frame", async () => {
  const many = Array.from({ length: 20 }, (_, index) =>
    project(`p${index}`, `project-${String(index).padStart(2, "0")}`, `/repos/project-${index}`),
  );
  const { screen } = await renderDialog(many);
  await expect.element(search()).toHaveFocus();
  const listElement = list().element();
  expect(listElement.scrollHeight).toBeGreaterThan(listElement.clientHeight);
  const dialog = page.getByRole("dialog", { name: "New task" }).element();
  expect(dialog.scrollHeight).toBeLessThanOrEqual(dialog.clientHeight + 1);

  await userEvent.keyboard("{ArrowDown}".repeat(21));
  await expectHighlight("project-19");
  await vi.waitFor(() => expect(listElement.scrollTop).toBeGreaterThan(0));
  listElement.scrollTop = 0;
  await userEvent.keyboard("{ArrowUp}");
  await expectHighlight("project-18");
  await screen.unmount();
});

test("the search field shows the caret, not a focus ring or outline", async () => {
  const { screen } = await renderDialog([alpha]);
  const field = search().element();
  if (!(field instanceof HTMLInputElement)) throw new Error("the search field is not an input");
  await expect.element(search()).toHaveFocus();
  expect(field.selectionStart).not.toBeNull();
  const style = getComputedStyle(field);
  expect(style.outlineStyle).toBe("none");
  expect(style.boxShadow).toBe("none");
  await screen.unmount();
});

test("pin and unpin call the RPC without choosing the project", async () => {
  const { screen, onChoose, onSetPinned } = await renderDialog([alpha]);
  await userEvent.click(page.getByRole("button", { name: "Pin alpha" }));
  expect(onSetPinned).toHaveBeenCalledExactlyOnceWith("alpha", true);
  expect(onChoose).not.toHaveBeenCalled();

  await screen.rerender(
    <ProjectChoiceDialog
      projects={[{ ...alpha, pinnedAt: 1 }]}
      projectRecency={new Map()}
      onChoose={onChoose}
      onSetPinned={onSetPinned}
      onClose={() => undefined}
    />,
  );
  await userEvent.click(page.getByRole("button", { name: "Unpin alpha" }));
  expect(onSetPinned).toHaveBeenLastCalledWith("alpha", false);
  expect(onChoose).not.toHaveBeenCalled();
  await screen.unmount();
});

test("Enter on a focused pin toggles the pin and never chooses the project", async () => {
  const { screen, onChoose, onSetPinned } = await renderDialog([alpha]);
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "Pin alpha" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onSetPinned).toHaveBeenCalledExactlyOnceWith("alpha", true);
  expect(onChoose).not.toHaveBeenCalled();
  await screen.unmount();
});

test("a failed pin keeps the confirmed state and says why", async () => {
  const onSetPinned = vi.fn<(id: string, pinned: boolean) => Promise<void>>(() =>
    Promise.reject(new Error("the server is gone")),
  );
  const { screen } = await renderDialog([alpha], { onSetPinned });
  await userEvent.click(page.getByRole("button", { name: "Pin alpha" }));
  await expect.element(page.getByText("Could not pin project", { exact: true })).toBeVisible();
  await expect.element(page.getByText("the server is gone", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Pin alpha" })).toBeVisible();
  await screen.unmount();
});

test("pin actions stay hidden until the row is hovered or the pin is focused", async () => {
  const { screen } = await renderDialog([alpha]);
  const pin = page.getByRole("button", { name: "Pin alpha" });
  const slot = pin.element().parentElement;
  if (!(slot instanceof HTMLElement)) throw new Error("the pin has no slot");
  // The pointer outlives a test; park it on the field so a previous row hover cannot leak in.
  await userEvent.hover(search());
  await vi.waitFor(() => expect(getComputedStyle(slot).opacity).toBe("0"));

  await userEvent.hover(choose("alpha"));
  await vi.waitFor(() => expect(getComputedStyle(slot).opacity).toBe("1"));
  await userEvent.unhover(choose("alpha"));
  await vi.waitFor(() => expect(getComputedStyle(slot).opacity).toBe("0"));

  pin.element().focus();
  await vi.waitFor(() => expect(getComputedStyle(slot).opacity).toBe("1"));
  await screen.unmount();
});

test("the dialog has no close button; Escape still closes it", async () => {
  const { onClose, screen } = await renderDialog([alpha]);
  await expect.element(page.getByRole("button", { name: "Close" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  await screen.unmount();
});

test("No project has no description or pin action and chooses the scratch workspace", async () => {
  const { onChoose, screen } = await renderDialog([alpha, beta]);
  await expect.element(choose("No project")).toHaveTextContent("No project");
  await expect.element(choose("No project").getByRole("button")).not.toBeInTheDocument();
  await expect
    .element(page.getByText("A scratch workspace outside any project", { exact: true }))
    .not.toBeInTheDocument();
  await choose("No project").click();
  expect(onChoose).toHaveBeenCalledExactlyOnceWith(null);
  await screen.unmount();
});

test("hover and keyboard highlights leave padding around both lines of a project row", async () => {
  const { screen, onChoose } = await renderDialog([alpha]);
  const row = choose("alpha").element();
  const scratchStyle = getComputedStyle(choose("No project").element());
  expect(scratchStyle.paddingTop).toBe("0px");
  expect(scratchStyle.paddingBottom).toBe("0px");
  await userEvent.hover(search());
  const rest = getComputedStyle(row).backgroundColor;
  const expectInset = () => {
    const bounds = row.getBoundingClientRect();
    const name = choose("alpha").getByText("alpha", { exact: true }).element();
    const path = choose("alpha").getByText(alpha.path, { exact: true }).element();
    expect(name.getBoundingClientRect().top - bounds.top).toBeGreaterThanOrEqual(2);
    expect(bounds.bottom - path.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(2);
  };
  await userEvent.hover(choose("alpha"));
  const hover = getComputedStyle(row).backgroundColor;
  expect(hover).not.toBe(rest);
  expectInset();

  await userEvent.hover(search());
  await userEvent.keyboard("{ArrowDown}");
  await expectHighlight("alpha");
  expect(getComputedStyle(row).backgroundColor).toBe(hover);
  expectInset();
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onChoose).toHaveBeenCalledExactlyOnceWith("alpha");
  await screen.unmount();
});

test("the Add project frame carries the field, the label and the list", async () => {
  const { screen } = await renderDialog([alpha]);
  const field = search().element();
  expect(field.closest(".visual-path-input-row")).not.toBeNull();
  expect(field.className).toContain("visual-path-input");
  expect(document.querySelectorAll(".visual-path-list-frame")).toHaveLength(1);
  expect(list().element().className).toContain("visual-path-list");
  await userEvent.fill(search(), "nothing matches");
  expect(document.querySelector('[data-slot="path-picker-message"]')).toBeNull();
  await screen.unmount();
});

test("the frame's import action calls its handler without choosing a project", async () => {
  const onImportSession = vi.fn<() => void>();
  const { screen, onChoose, onClose } = await renderDialog([alpha], { onImportSession });
  const action = page.getByRole("button", { name: "Import agent session" });
  const fieldRow = search().element().closest(".visual-path-input-row");
  if (fieldRow === null) throw new Error("the search field is not in the frame's input row");
  expect(fieldRow.contains(action.element())).toBe(true);

  await userEvent.click(action);
  expect(onImportSession).toHaveBeenCalledTimes(1);
  expect(onChoose).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await screen.unmount();
});

test("a picker without an import handler draws no import action", async () => {
  const { screen } = await renderDialog([alpha]);
  await expect
    .element(page.getByRole("button", { name: "Import agent session" }))
    .not.toBeInTheDocument();
  await screen.unmount();
});

test("the field takes plain letters, / and digits instead of hotkeys", async () => {
  const { onChoose, screen } = await renderDialog([alpha, beta]);
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("2/b");
  await expect.element(search()).toHaveValue("2/b");
  expect(optionNames()).toEqual([]);
  expect(onChoose).not.toHaveBeenCalled();
  await screen.unmount();
});

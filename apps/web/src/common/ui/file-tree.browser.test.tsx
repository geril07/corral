import { expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { FileTree } from "./file-tree.tsx";

const entries = [
  { path: "src/a.ts", status: "M", additions: 1, deletions: 0 },
  { path: "src/b.ts", status: "M", additions: 1, deletions: 0 },
  { path: "README.md", status: "A", additions: 1, deletions: 0 },
];

function focusedId(): string | null {
  return document.activeElement?.getAttribute("data-file-tree-id") ?? null;
}

test("keyboard navigation traverses rows and collapses or expands folders from a selected file", async () => {
  await render(
    <div className="h-64 w-64">
      <FileTree entries={entries} selectedPath="src/a.ts" />
    </div>,
  );
  const selected = page.getByRole("treeitem", { name: "src/a.ts" });
  await expect.element(selected).toBeVisible();
  selected.element().focus();
  expect(focusedId()).toBe("file:src/a.ts");

  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(focusedId).toBe("file:src/b.ts");
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(focusedId).toBe("file:README.md");

  await userEvent.keyboard("{ArrowUp}");
  await expect.poll(focusedId).toBe("file:src/b.ts");
  await userEvent.keyboard("{ArrowUp}");
  await expect.poll(focusedId).toBe("file:src/a.ts");
  await userEvent.keyboard("{ArrowUp}");
  await expect.poll(focusedId).toBe("folder:src");
  expect(page.getByRole("treeitem", { name: "src/a.ts" }).element().tabIndex).toBe(-1);

  const folder = page.getByRole("treeitem", { name: "src" });
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(folder).toHaveAttribute("aria-expanded", "false");
  expect(focusedId()).toBe("folder:src");
  await expect.element(page.getByRole("treeitem", { name: "src/a.ts" })).not.toBeInTheDocument();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  expect(focusedId()).toBe("folder:src");
  await expect.element(page.getByRole("treeitem", { name: "src/a.ts" })).toBeVisible();
});

import { defaultClientConfig } from "@corral/protocol/config";
import { expect, test } from "vite-plus/test";
import { branchKey, defaultWorkspace, isBranchKey, workspaceChoices } from "./new-task-defaults.ts";

test("the workspace picker offers the main tree, a new worktree and every existing branch", () => {
  expect(workspaceChoices(["main", "feature/x"]).map((choice) => choice.label)).toEqual([
    "Current checkout",
    "New worktree",
    "main",
    "feature/x",
  ]);
  expect(workspaceChoices(["main"]).at(-1)?.input).toEqual({
    type: "existing-branch",
    branch: "main",
  });
  expect(isBranchKey(workspaceChoices(["main"]).at(-1)!.key)).toBe(true);
  expect(isBranchKey("new-worktree")).toBe(false);
});

test("the workspace default is the project's configured mode", () => {
  const settings = defaultClientConfig("/data").tasks;
  expect(
    defaultWorkspace({ ...settings, workspace: { value: "new-worktree", source: "global" } }).input,
  ).toEqual({ type: "new-branch" });
  expect(defaultWorkspace(settings).input).toEqual({ type: "main-worktree" });
});

test("a saved branch stays selectable before its refs load", () => {
  const key = branchKey("feature/x");
  expect(workspaceChoices([], key).find((choice) => choice.key === key)?.input).toEqual({
    type: "existing-branch",
    branch: "feature/x",
  });
  expect(workspaceChoices(["feature/x"], key).filter((choice) => choice.key === key)).toHaveLength(
    1,
  );
});

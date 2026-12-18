import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import { searchCommands, searchSkills } from "./composer-command-search.ts";

test("searchCommands deduplicates, preserves order on empty query, and ranks matches", () => {
  const commands: readonly AgentCommandItem[] = [
    { name: "my-review-helper", description: "Helper command" },
    { name: "preview", description: "Open preview pane" },
    { name: "review-pr", description: "Review a pull request" },
    { name: "review", description: "Review current changes" },
    { name: "review", description: "Duplicate entry" },
    { name: "status", description: "Show review status" },
    { name: "refactor-view", description: "Refactor a view" },
  ];

  expect(searchCommands(commands, "").map((c) => c.name)).toEqual([
    "my-review-helper",
    "preview",
    "review-pr",
    "review",
    "status",
    "refactor-view",
  ]);

  // Exact > prefix > boundary > substring > description > subsequence.
  expect(searchCommands(commands, "review").map((c) => c.name)).toEqual([
    "review",
    "review-pr",
    "my-review-helper",
    "preview",
    "status",
    "refactor-view",
  ]);
  expect(searchCommands(commands, "/rev").map((c) => c.name)).toContain("review");
});

test("searchCommands ranks subsequence matches after substring and description matches", () => {
  const commands: readonly AgentCommandItem[] = [
    { name: "compact-session", description: "Trim history" },
    { name: "cmp", description: "Compare branches" },
    { name: "check", description: "Run checks" },
  ];

  expect(searchCommands(commands, "cmp").map((c) => c.name)).toEqual(["cmp", "compact-session"]);
});

test("searchSkills ranks name, displayName, description, and scope", () => {
  const skills: readonly AgentSkillItem[] = [
    { name: "alpha", description: "Run deployment pipeline", scope: "project" },
    { name: "beta", displayName: "Deploy Assistant", scope: "user" },
    { name: "quick-deploy", description: "Fast release", scope: "user" },
    { name: "deployer", description: "Full deploy", scope: "plugin" },
    { name: "deploy", description: "Main deploy", scope: "project" },
    { name: "deploy", description: "Duplicate", scope: "user" },
  ];

  expect(searchSkills(skills, "deploy").map((s) => s.name)).toEqual([
    "deploy",
    "deployer",
    "beta",
    "quick-deploy",
    "alpha",
  ]);
  expect(searchSkills(skills, "$project").map((s) => s.name)).toEqual(["alpha", "deploy"]);
  expect(searchSkills(skills, "plugin").map((s) => s.name)).toEqual(["deployer"]);
});

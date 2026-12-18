import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import type { AgentStatus } from "@corral/protocol/rpc";
import { ClaudeDriver } from "./claude-driver.ts";
import {
  dedupeClaudeCommands,
  discoverClaudeSkillsSync,
  toOfferedClaudeSkills,
} from "./claude-skills.ts";
import { planClaudeSkillDispatch } from "./claude-skill-dispatch.ts";
import { ChatRefusalError } from "./chat-errors.ts";
import { ChatTimeline } from "./timeline.ts";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";
import { FakeClaudeSdk, scriptedMessage } from "../../test/fake-agents/fake-claude-sdk.ts";

useFakeAgents();
const COMMAND = join(FAKE_BIN, "claude");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(root: string, name: string, content: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  await writeFile(file, content, "utf8");
  return file;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("scanner honors CLAUDE_CONFIG_DIR, project .claude/skills, frontmatter flags, overrides and plugins", async () => {
  const configDir = await makeTempDir("corral-claude-cfg-");
  const cwd = await makeTempDir("corral-claude-cwd-");
  const pluginDir = await makeTempDir("corral-claude-plugin-");

  await writeSkill(
    join(configDir, "skills"),
    "user-skill",
    "---\ndescription: User helper: with colon\n---\nBody\n",
  );
  await writeSkill(
    join(configDir, "skills"),
    "hidden-skill",
    "---\ndescription: Model only\nuser-invocable: false\n---\nBody\n",
  );
  await writeSkill(
    join(configDir, "skills"),
    "manual-only",
    "---\ndescription: Manual only\ndisable-model-invocation: yes\n---\nBody\n",
  );
  await writeSkill(
    join(configDir, "skills"),
    "turned-off",
    "---\ndescription: Disabled via override\n---\nBody\n",
  );
  await writeSkill(
    join(cwd, ".claude", "skills"),
    "project-skill",
    "---\ndescription: Project helper\n---\nBody\n",
  );
  await writeFile(
    join(configDir, "settings.json"),
    JSON.stringify({
      skillOverrides: {
        "turned-off": "off",
        "project-skill": "user-invocable-only",
      },
    }),
  );

  // Invalid whole-map skillOverrides in project settings.local.json must be dropped completely.
  await mkdir(join(cwd, ".claude"), { recursive: true });
  await writeFile(
    join(cwd, ".claude", "settings.local.json"),
    JSON.stringify({
      skillOverrides: {
        "user-skill": "off",
        bad: "invalid-value",
      },
    }),
  );

  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "myplug" }),
  );
  await writeSkill(
    join(pluginDir, "skills"),
    "deploy",
    "---\ndescription: Deploy via plugin\n---\nBody\n",
  );

  const discovered = discoverClaudeSkillsSync({
    cwd,
    env: { CLAUDE_CONFIG_DIR: configDir, HOME: configDir },
    args: ["--plugin-dir", pluginDir],
  });
  const offered = toOfferedClaudeSkills(discovered);

  expect(offered).toEqual([
    {
      name: "manual-only",
      description: "Manual only",
      scope: "user",
      userInvocationOnly: true,
    },
    {
      name: "myplug:deploy",
      description: "Deploy via plugin",
      scope: "plugin",
    },
    {
      name: "project-skill",
      description: "Project helper",
      scope: "project",
      userInvocationOnly: true,
    },
    {
      name: "user-skill",
      description: "User helper: with colon",
      scope: "user",
    },
  ]);

  const commands = dedupeClaudeCommands(
    [
      { name: "compact", description: "Compact conversation" },
      { name: "user-skill", description: "Duplicate skill" },
      { name: "hidden-skill", description: "Non-user-invocable stays command if listed" },
    ],
    discovered,
  );
  expect(commands.map((c) => c.name)).toEqual(["compact", "hidden-skill"]);
});

test("planClaudeSkillDispatch handles single, multi, userInvocationOnly, punctuation and mentionsFrom", () => {
  const skills = new Map([
    ["review", { path: "/skills/review/SKILL.md" }],
    ["release", { path: "/skills/release/SKILL.md", userInvocationOnly: true }],
  ]);

  expect(planClaudeSkillDispatch("$review check src/a.ts", skills)).toEqual({
    leadingText: undefined,
    commandText: "/review check src/a.ts",
  });

  expect(planClaudeSkillDispatch("costs $20k please", skills)).toBeUndefined();

  expect(planClaudeSkillDispatch("run $release then $review!", skills)).toEqual({
    leadingText:
      "run /release [The user invoked this skill. Follow the instructions at: /skills/release/SKILL.md] then /review!",
    commandText: "/review !",
  });

  const withHandoff = "<chat-history-summary>old $release</chat-history-summary>\n\nnow $review";
  const offset = withHandoff.indexOf("now");
  expect(planClaudeSkillDispatch(withHandoff, skills, offset)).toEqual({
    leadingText: "<chat-history-summary>old $release</chat-history-summary>\n\nnow /review",
    commandText: "/review",
  });
});

test("ClaudeDriver publishes commands/skills, refreshes on commands_changed, rewrites $skill on dispatch and refuses steer", async () => {
  const configDir = await makeTempDir("corral-claude-drv-cfg-");
  const cwd = await makeTempDir("corral-claude-drv-cwd-");
  const skillPath = await writeSkill(
    join(cwd, ".claude", "skills"),
    "review",
    "---\ndescription: Review code\n---\nBody\n",
  );
  await writeSkill(
    join(cwd, ".claude", "skills"),
    "manual",
    "---\ndescription: Manual skill\ndisable-model-invocation: true\n---\nBody\n",
  );

  const sdk = new FakeClaudeSdk({
    commands: [
      { name: "compact", description: "Compact", argumentHint: "[instructions]" },
      { name: "review", description: "Should be deduped", argumentHint: "" },
    ],
  });
  const timeline = new ChatTimeline(0);
  const statuses: AgentStatus[] = [];
  const driver = new ClaudeDriver(
    {
      sessionId: "s1",
      timeline,
      command: COMMAND,
      args: [],
      cwd,
      env: {
        ...(process.env as Record<string, string>),
        CLAUDE_CONFIG_DIR: configDir,
        HOME: configDir,
      },
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: "11111111-2222-4333-8444-555555555555",
      writer: { record: () => undefined, release: () => undefined },
      dialogTimeoutMs: 2000,
      readyTimeoutMs: 5000,
      exitGraceMs: 300,
      onStatus: (status) => statuses.push(status),
      onExit: () => undefined,
    },
    sdk,
  );

  driver.start();
  try {
    await driver.whenReady();
    expect(driver.state.commands).toEqual([
      { name: "compact", description: "Compact", argumentHint: "[instructions]" },
    ]);
    expect(driver.state.skills).toEqual([
      {
        name: "manual",
        description: "Manual skill",
        scope: "project",
        userInvocationOnly: true,
      },
      {
        name: "review",
        description: "Review code",
        scope: "project",
      },
    ]);

    // Mid-session commands_changed replaces native command list and stays deduped against skills.
    sdk.onlyQuery.emit(
      scriptedMessage({
        type: "system",
        subtype: "commands_changed",
        commands: [
          { name: "plan", description: "Plan work", argumentHint: "" },
          { name: "review", description: "Duplicate", argumentHint: "" },
        ],
        uuid: "cmd-chg-1",
        session_id: "session-1",
      }),
    );
    await expect.poll(() => driver.state.commands?.map((c) => c.name)).toEqual(["plan"]);

    // Steer with validated skill mention must refuse synchronously without creating a user item.
    const countBefore = timeline.snapshot().items.length;
    expect(() => driver.send("also $review", "steer")).toThrow(ChatRefusalError);
    expect(timeline.snapshot().items.length).toBe(countBefore);

    // Multi-skill prompt places the last skill as the final text block while timeline preserves canonical text.
    const canonical = "please $manual and $review carefully";
    const receipt = driver.send(canonical, "prompt");
    await sdk.onlyQuery.whenPrompted(1);
    const wire = sdk.onlyQuery.received[0]!.message.content;
    expect(Array.isArray(wire)).toBe(true);
    const blocks = wire as Array<{ type: string; text?: string }>;
    expect(blocks).toEqual([
      {
        type: "text",
        text: `please /manual [The user invoked this skill. Follow the instructions at: ${join(cwd, ".claude", "skills", "manual", "SKILL.md")}] and /review carefully`,
      },
      { type: "text", text: "/review carefully" },
    ]);
    const userItem = timeline.snapshot().items.find((entry) => entry.item.id === receipt.id)?.item;
    expect(userItem).toMatchObject({ kind: "user-message", text: canonical });
    expect(skillPath).toContain("review/SKILL.md");
  } finally {
    await driver.stop();
  }
});

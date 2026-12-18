import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { PiDriver } from "./pi-driver.ts";
import { expandPiSkillMentions, parsePiDiscoveredCommands } from "./pi-commands.ts";
import { ChatTimeline } from "./timeline.ts";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";

useFakeAgents();
const COMMAND = join(FAKE_BIN, "pi");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("parsePiDiscoveredCommands splits skills from extension/prompt commands and normalizes scopes", () => {
  const parsed = parsePiDiscoveredCommands({
    commands: [
      {
        name: "review",
        description: "Extension command",
        source: "extension",
      },
      {
        name: "skill:deploy",
        description: "Deploy service",
        source: "skill",
        sourceInfo: { path: "/skills/deploy/SKILL.md", scope: "global" },
      },
      {
        name: "local-check",
        description: "Run checks",
        source: "skill",
        sourceInfo: { path: "/repo/.pi/skills/local-check/SKILL.md", scope: "workspace" },
      },
    ],
  });

  expect(parsed.commands).toEqual([{ name: "review", description: "Extension command" }]);
  expect(parsed.skills).toEqual([
    {
      name: "deploy",
      description: "Deploy service",
      scope: "user",
      path: "/skills/deploy/SKILL.md",
    },
    {
      name: "local-check",
      description: "Run checks",
      scope: "project",
      path: "/repo/.pi/skills/local-check/SKILL.md",
    },
  ]);
});

test("expandPiSkillMentions expands single/multiple skills, strips frontmatter, dedupes and skips leading /skill:name", async () => {
  const dir = await makeTempDir("corral-pi-expand-");
  const deployPath = join(dir, "deploy", "SKILL.md");
  const lintPath = join(dir, "lint", "SKILL.md");
  await mkdir(join(dir, "deploy"), { recursive: true });
  await mkdir(join(dir, "lint"), { recursive: true });
  await writeFile(deployPath, "---\nname: deploy\ndescription: Deploy\n---\nRun deploy steps.\n");
  await writeFile(lintPath, "---\nname: lint\n---\nRun lint checks.\n");

  const skills = new Map([
    ["deploy", { name: "deploy", path: deployPath }],
    ["lint", { name: "lint", path: lintPath }],
  ]);

  const expanded = expandPiSkillMentions("use $deploy then $lint and $deploy for $20k", skills);
  expect(expanded).toBe(
    [
      "use $deploy then $lint and $deploy for $20k",
      `<skill name="deploy" location="${deployPath}">\nReferences are relative to ${join(dir, "deploy")}\n\nRun deploy steps.\n</skill>`,
      `<skill name="lint" location="${lintPath}">\nReferences are relative to ${join(dir, "lint")}\n\nRun lint checks.\n</skill>`,
    ].join("\n\n"),
  );

  // Leading /skill:deploy avoids double-expanding deploy while still expanding $lint.
  const noDouble = expandPiSkillMentions("/skill:deploy with $deploy and $lint", skills);
  expect(noDouble).not.toContain('<skill name="deploy"');
  expect(noDouble).toContain('<skill name="lint"');
});

test("PiDriver discovers get_commands and expands $skill server-side even with --no-extensions while preserving canonical user-message", async () => {
  const home = await makeTempDir("corral-pi-home-");
  const cwd = await makeTempDir("corral-pi-cwd-");
  const skillDir = join(cwd, "skills", "audit");
  const skillPath = join(skillDir, "SKILL.md");
  await mkdir(skillDir, { recursive: true });
  await writeFile(skillPath, "---\ndescription: Audit repository\n---\nCheck security issues.\n");

  await writeFile(
    join(home, "commands.json"),
    JSON.stringify([
      { name: "deploy", description: "Deploy app", source: "prompt" },
      {
        name: "skill:audit",
        description: "Audit repository",
        source: "skill",
        sourceInfo: { path: skillPath, scope: "project" },
      },
    ]),
  );

  const timeline = new ChatTimeline(0);
  const driver = new PiDriver({
    sessionId: "s-pi",
    timeline,
    command: COMMAND,
    args: ["--no-extensions", "--mode", "rpc", "--session-id", "pi-skill-test"],
    cwd,
    env: {
      ...(process.env as Record<string, string>),
      FAKE_PI_RPC_HOME: home,
      FAKE_PI_RPC_DIALOG: "none",
    },
    model: null,
    how: "start",
    prompt: null,
    agentSessionId: "pi-skill-test",
    writer: { record: () => undefined, release: () => undefined },
    dialogTimeoutMs: 2000,
    readyTimeoutMs: 5000,
    exitGraceMs: 400,
    onStatus: () => undefined,
    onExit: () => undefined,
  });

  driver.start();
  try {
    await driver.whenReady();
    expect(driver.state.commands).toEqual([{ name: "deploy", description: "Deploy app" }]);
    expect(driver.state.skills).toEqual([
      { name: "audit", description: "Audit repository", scope: "project" },
    ]);

    const receipt = driver.send("please run $audit", "prompt");
    expect(await receipt.outcome).toBeNull();
    // Projected timeline item keeps the canonical text.
    expect(timeline.item(receipt.id)).toMatchObject({
      kind: "user-message",
      text: "please run $audit",
    });

    // Wait for fake pi journal to record the prompt command sent over RPC.
    const commandsFile = join(home, "pi-skill-test.commands.json");
    await expect
      .poll(async () => {
        try {
          const parsed = JSON.parse(await readFile(commandsFile, "utf8")) as Array<{
            message?: string;
          }>;
          return parsed.length;
        } catch {
          return 0;
        }
      })
      .toBeGreaterThanOrEqual(1);
    const journal = JSON.parse(await readFile(commandsFile, "utf8")) as Array<{
      text?: string;
    }>;
    expect(journal[0]?.text).toContain("please run $audit");
    expect(journal[0]?.text).toContain(`<skill name="audit" location="${skillPath}">`);
    expect(journal[0]?.text).toContain("Check security issues.");
  } finally {
    await driver.stop();
  }
});

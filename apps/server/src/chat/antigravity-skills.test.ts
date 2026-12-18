import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { AcpDriver } from "./acp-driver.ts";
import { AcpProjection } from "./acp-projection.ts";
import { antigravityChatDriver } from "./antigravity-driver.ts";
import {
  discoverAntigravitySkillsSync,
  offeredAntigravitySkills,
  rewriteAntigravitySkillMentions,
} from "./antigravity-skills.ts";
import { ChatTimeline } from "./timeline.ts";

const SCRIPT = join(import.meta.dirname, "../../test/fake-agents/acp-agent.mjs");
const PROCESS_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(dir: string, name: string, body: string): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, name, "SKILL.md"), body, "utf8");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("AcpProjection captures available_commands_update into session state", () => {
  const timeline = new ChatTimeline(0);
  const projection = new AcpProjection(timeline, { now: () => 0, dialogTimeoutMs: 1000 });
  projection.apply({
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "plan", description: "Create a plan", input: { hint: "<goal>" } },
      { name: "plan", description: "Duplicate" },
      { name: "status" },
    ],
  });

  expect(timeline.state.commands).toEqual([
    { name: "plan", description: "Create a plan", argumentHint: "<goal>" },
    { name: "status" },
  ]);
});

test("Antigravity scanner honors GEMINI_HOME, project roots, skills.json, plugins and filters inactive system builtins", async () => {
  const home = await makeTempDir("corral-agy-home-");
  const geminiHome = await makeTempDir("corral-agy-gemini-");
  const cwd = await makeTempDir("corral-agy-cwd-");
  const manifestDir = await makeTempDir("corral-agy-manifest-");

  await writeSkill(
    join(geminiHome, "config", "skills"),
    "user-skill",
    "---\nname: user-skill\ndescription: User skill\n---\nBody\n",
  );
  await writeSkill(
    join(cwd, ".agents", "skills"),
    "proj-skill",
    "---\nname: proj-skill\ndescription: Project skill\n---\nBody\n",
  );
  await writeSkill(manifestDir, "included", "---\nname: included\n---\nBody\n");
  await writeSkill(manifestDir, "excluded", "---\nname: excluded\n---\nBody\n");
  await mkdir(join(cwd, ".agents"), { recursive: true });
  await writeFile(
    join(cwd, ".agents", "skills.json"),
    JSON.stringify({ entries: [{ path: manifestDir, exclude: ["excluded"] }] }),
  );
  await mkdir(join(geminiHome, "config", "plugins", "myplug"), { recursive: true });
  await writeFile(join(geminiHome, "config", "plugins", "myplug", "plugin.json"), "{}");
  await writeSkill(
    join(geminiHome, "config", "plugins", "myplug", "skills"),
    "plug-skill",
    "---\nname: plug-skill\n---\nBody\n",
  );
  await writeSkill(
    join(geminiHome, "antigravity-acp", "builtin", "skills"),
    "active-builtin",
    "---\nname: active-builtin\n---\nBody\n",
  );
  await writeSkill(
    join(geminiHome, "antigravity-acp", "builtin", "skills"),
    "inactive-builtin",
    "---\nname: inactive-builtin\n---\nBody\n",
  );

  const discovered = discoverAntigravitySkillsSync({
    cwd,
    env: { HOME: home, GEMINI_HOME: geminiHome },
  });
  const offered = offeredAntigravitySkills(discovered, [{ name: "active-builtin" }]);

  expect(offered.map((s) => `${s.scope}:${s.name}`)).toEqual([
    "system:active-builtin",
    "project:included",
    "plugin:plug-skill",
    "project:proj-skill",
    "user:user-skill",
  ]);
  expect(rewriteAntigravitySkillMentions("run $proj-skill for $20k", offered)).toBe(
    "run /proj-skill for $20k",
  );
});

test("Antigravity driver rewrites validated $skill to /skill on dispatch while generic ACP leaves $skill untouched", async () => {
  const cwd = await makeTempDir("corral-agy-drv-cwd-");
  const geminiHome = await makeTempDir("corral-agy-drv-gem-");
  const agyLog = join(cwd, "agy.jsonl");
  const acpLog = join(cwd, "acp.jsonl");
  await writeSkill(
    join(geminiHome, "config", "skills"),
    "review",
    "---\nname: review\ndescription: Review changes\n---\nBody\n",
  );

  const commands = [{ name: "plan", description: "Plan task", input: { hint: "<topic>" } }];

  const agyTimeline = new ChatTimeline(0);
  const agy = antigravityChatDriver.create({
    sessionId: "s-agy",
    timeline: agyTimeline,
    command: process.execPath,
    args: [SCRIPT],
    cwd,
    env: {
      ...PROCESS_ENV,
      HOME: cwd,
      GEMINI_HOME: geminiHome,
      FAKE_ACP_LOG: agyLog,
      FAKE_ACP_COMMANDS: JSON.stringify(commands),
    },
    model: null,
    how: "start",
    prompt: null,
    agentSessionId: null,
    writer: { record: () => undefined, release: () => undefined },
    dialogTimeoutMs: 2000,
    readyTimeoutMs: 5000,
    exitGraceMs: 300,
    onStatus: () => undefined,
    onExit: () => undefined,
  });

  const acpTimeline = new ChatTimeline(0);
  const acp = new AcpDriver(
    {
      sessionId: "s-acp",
      timeline: acpTimeline,
      command: process.execPath,
      args: [SCRIPT],
      cwd,
      env: {
        ...PROCESS_ENV,
        HOME: cwd,
        GEMINI_HOME: geminiHome,
        FAKE_ACP_LOG: acpLog,
        FAKE_ACP_COMMANDS: JSON.stringify(commands),
      },
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: null,
      writer: { record: () => undefined, release: () => undefined },
      dialogTimeoutMs: 2000,
      readyTimeoutMs: 5000,
      exitGraceMs: 300,
      onStatus: () => undefined,
      onExit: () => undefined,
    },
    "custom-acp",
  );

  agy.start();
  acp.start();
  try {
    await Promise.all([agy.whenReady?.(), acp.whenReady()]);
    await expect
      .poll(() => agy.state.commands)
      .toEqual([{ name: "plan", description: "Plan task", argumentHint: "<topic>" }]);
    expect(agy.state.skills).toEqual([
      { name: "review", description: "Review changes", scope: "user" },
    ]);

    await expect
      .poll(() => acp.state.commands)
      .toEqual([{ name: "plan", description: "Plan task", argumentHint: "<topic>" }]);
    expect(acp.state.skills).toBeUndefined();

    const agyReceipt = agy.send("please $review this", "prompt");
    const acpReceipt = acp.send("please $review this", "prompt");
    expect(await agyReceipt.outcome).toBeNull();
    expect(await acpReceipt.outcome).toBeNull();

    // Canonical timeline text stays unchanged for both drivers.
    expect(agyTimeline.item(agyReceipt.id)).toMatchObject({
      kind: "user-message",
      text: "please $review this",
    });
    expect(acpTimeline.item(acpReceipt.id)).toMatchObject({
      kind: "user-message",
      text: "please $review this",
    });

    const agyRequests = (await readFile(agyLog, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { method: string; params: { prompt?: Array<{ text?: string }> } },
      );
    const acpRequests = (await readFile(acpLog, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { method: string; params: { prompt?: Array<{ text?: string }> } },
      );

    expect(agyRequests.find((r) => r.method === "session/prompt")?.params.prompt?.[0]?.text).toBe(
      "please /review this",
    );
    expect(acpRequests.find((r) => r.method === "session/prompt")?.params.prompt?.[0]?.text).toBe(
      "please $review this",
    );
  } finally {
    await Promise.all([agy.stop(), acp.stop()]);
  }
});

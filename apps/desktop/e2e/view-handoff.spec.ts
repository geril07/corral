import { expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addProject, createRepo, createTask, openedWindow, screenText } from "./app-helpers.ts";
import { isAlive, readLaunches, readPiJournal, readPiOverlap, test } from "./fixtures.ts";

/** The value after `--session-id`, whatever else the launch carried. */
function sessionIdOf(argv: readonly string[]): string | undefined {
  const index = argv.indexOf("--session-id");
  return index < 0 ? undefined : argv[index + 1];
}

/** The `[tasks]` default agent, so the composer starts this task's agent as pi. */
function writeConfig(stateDir: string, text: string) {
  const directory = path.join(stateDir, "config");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "config.toml"), text);
}

/**
 * B4: `prefix v` hands one agent session between its two views, on one agent session id, with the
 * conversation surviving. The task starts in chat, then the run is chat → terminal → chat →
 * terminal, so both directions are exercised and the prompt is handed over only by the first chat
 * frontend.
 */
test("prefix v hands a session between chat and terminal on one agent session id", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, '[tasks]\nagent = "pi"\nview = "chat"\n');
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);

  // A task whose primary agent is pi, started in chat with the prompt as its RPC command.
  await createTask(window, "Change the note");
  const piTab = window.getByRole("tablist", { name: "Sessions" }).getByRole("tab", { name: /^pi/ });
  await expect(piTab).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => screenText(window)).not.toContain("fake pi ready");

  const piLaunches = () => readLaunches(stateDir).filter((launch) => launch.agent === "pi");
  await expect.poll(() => piLaunches().length).toBe(1);
  const chatStart = piLaunches()[0]!;
  // pi takes `--session-id` both ways, so the id it was started with is the conversation's id.
  const agentSessionId = sessionIdOf(chatStart.argv);
  if (agentSessionId === undefined) throw new Error("the fake pi ran without --session-id");
  expect(chatStart.argv).toEqual(["--mode", "rpc", "--session-id", agentSessionId]);
  expect(chatStart.env.CORRAL_SESSION_ID).toEqual(expect.any(String));
  const sessionId = chatStart.env.CORRAL_SESSION_ID;

  const transcript = window.getByRole("log", { name: "Chat transcript" });
  await expect(transcript.getByRole("article", { name: "Your message" })).toHaveText(
    "Change the note",
  );
  await expect(transcript.getByText("Here is the answer.")).toBeVisible();
  // The agent is waiting on its own confirm dialog: what a switch would cancel.
  const request = window.getByRole("region", { name: "Agent request" });
  await expect(request).toContainText("Apply the edit?");
  await expect(request).toContainText("notes.txt will change.");

  // chat → terminal while blocked: confirm first, then the chat frontend stops before the TUI.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyV");
  const confirm = window.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(confirm).toContainText("The agent is waiting for your answer.");
  await window.keyboard.press("Tab");
  await window.keyboard.press("Enter");
  await expect(confirm).toBeHidden();
  await expect.poll(() => screenText(window)).toContain("fake pi ready");
  await expect.poll(() => piLaunches().length).toBe(2);
  const terminalStart = piLaunches()[1]!;
  expect(terminalStart.argv).toEqual(["--session-id", agentSessionId]);
  expect(terminalStart.env.CORRAL_SESSION_ID).toEqual(sessionId);
  await expect.poll(() => isAlive(chatStart.pid)).toBe(false);

  // terminal → chat: the RPC child opens the same pi session and rebuilds its history.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyV");
  await expect(transcript).toBeVisible();
  await expect.poll(() => screenText(window)).not.toContain("fake pi ready");
  await expect.poll(() => piLaunches().length).toBe(3);
  const rpcAgain = piLaunches()[2]!;
  expect(rpcAgain.argv).toEqual(["--mode", "rpc", "--session-id", agentSessionId]);
  expect(rpcAgain.env.CORRAL_SESSION_ID).toEqual(sessionId);
  await expect(transcript.getByRole("article", { name: "Your message" })).toHaveText(
    "Change the note",
  );
  await expect(transcript.getByText("Here is the answer.")).toBeVisible();
  await expect.poll(() => isAlive(terminalStart.pid)).toBe(false);

  // Every handoff resumed the same id without resending the prompt.
  expect(new Set(piLaunches().map((launch) => launch.env.CORRAL_SESSION_ID))).toEqual(
    new Set([sessionId]),
  );
  expect(new Set(piLaunches().map((launch) => sessionIdOf(launch.argv)))).toEqual(
    new Set([agentSessionId]),
  );
  expect(
    piLaunches()
      .slice(1)
      .map((launch) => launch.argv),
  ).toEqual([
    ["--session-id", agentSessionId],
    ["--mode", "rpc", "--session-id", agentSessionId],
  ]);
  const journal = readPiJournal(stateDir, agentSessionId);
  expect(journal.filter((message) => message.role === "user")).toHaveLength(1);
  // The boundary, not just the aftermath: no frontend ever found its predecessor alive.
  expect(readPiOverlap(stateDir, agentSessionId)).toBeUndefined();
  // The session kept its name and its place: one tab, still called `pi`, still selected.
  await expect(piTab).toHaveAttribute("aria-selected", "true");
});

import { expect, test } from "vite-plus/test";
import type { LaunchSelection } from "../sessions/index.ts";
import type { TaskComposerDraft } from "../tasks/index.ts";
import { recordOf } from "./json-record.ts";
import {
  draftForProject,
  draftHasContent,
  newTaskDraft,
  parseDrafts,
  remainingDiscardedDraft,
  serializeDrafts,
  updateDraftComposer,
  type TaskDraft,
} from "./task-drafts.ts";
import { draftSurface } from "../tasks/index.ts";

const AGENT: LaunchSelection = {
  kind: "pi",
  profile: { id: "gateway", name: "Gateway", revision: "rev-1", model: "stub-1", provider: "acme" },
  model: "stub-2",
};

function draft(projectId: string | null, composer: Partial<TaskComposerDraft> = {}): TaskDraft {
  const created = newTaskDraft(projectId, AGENT);
  return { ...created, composer: { ...created.composer, ...composer } };
}

test("a draft round-trips its prompt, project and composer choices", () => {
  const original = draft("project-a", {
    prompt: "Fix the flaky login test",
    workspaceKey: "new-worktree",
    baseBranch: "feature/x",
  });

  const parsed = parseDrafts(serializeDrafts([original]));

  expect(parsed).toHaveLength(1);
  expect(parsed?.[0]?.id).toBe(original.id);
  expect(parsed?.[0]?.composer).toEqual(original.composer);
});

test("a terminal draft round-trips its surface and optional names", () => {
  const original = draft("project-a", {
    surface: "terminal",
    title: "Release notes",
    branchName: "feature/notes",
    worktreeDirectory: "notes-work",
  });

  const parsed = parseDrafts(serializeDrafts([original]));

  expect(parsed?.[0]?.composer).toEqual(original.composer);
});

test("a draft pinned to a configured ACP agent round-trips its id and label", () => {
  const original = draft("project-a", {
    prompt: "Use the local agent",
    agent: {
      kind: "acp",
      profile: null,
      acpAgent: { id: "my-acp", label: "My ACP Agent" },
      model: "",
    },
  });

  const parsed = parseDrafts(serializeDrafts([original]));

  expect(parsed?.[0]?.composer.agent).toEqual({
    kind: "acp",
    profile: null,
    acpAgent: { id: "my-acp", label: "My ACP Agent" },
    model: "",
  });
});

test("a chat draft carries an OpenCode model and named variant through a reload", () => {
  const model = { provider: "openai", id: "deepseek-v4.1-flash" };
  const original = draft("project-a", {
    prompt: "Use the selected OpenCode turn",
    agent: {
      kind: "opencode",
      profile: null,
      model: "",
      expectedModel: model,
      thinking: { model, variant: { kind: "named", name: "high" }, remembered: true },
    },
  });

  const parsed = parseDrafts(serializeDrafts([original]));

  expect(parsed?.[0]?.composer.agent).toEqual(original.composer.agent);
  expect(parsed?.[0]?.composer.agent?.expectedModel).toEqual(model);
  expect(parsed?.[0]?.composer.agent?.thinking?.variant).toEqual({
    kind: "named",
    name: "high",
  });
});

test("an explicit Default and a custom variant named Default stay distinct through a reload", () => {
  const model = { provider: "openai", id: "gpt-5" };
  const explicit = draft("project-a", {
    prompt: "Explicit default",
    agent: {
      kind: "opencode",
      profile: null,
      model: "",
      expectedModel: model,
      thinking: { model, variant: { kind: "default" } },
    },
  });
  const custom = draft("project-b", {
    prompt: "Custom default",
    agent: {
      kind: "opencode",
      profile: null,
      model: "",
      expectedModel: model,
      thinking: { model, variant: { kind: "named", name: "Default" } },
    },
  });

  const parsed = parseDrafts(serializeDrafts([explicit, custom]));

  expect(parsed?.[0]?.composer.agent?.thinking?.variant).toEqual({ kind: "default" });
  expect(parsed?.[1]?.composer.agent?.thinking?.variant).toEqual({
    kind: "named",
    name: "Default",
  });
});

test("high to explicit Default survives a reload, and an untouched choice stays untouched", () => {
  const model = { provider: "openai", id: "deepseek-v4.1-flash" };
  const high = draft("project-a", {
    prompt: "High then default",
    agent: {
      kind: "opencode",
      profile: null,
      model: "",
      expectedModel: model,
      thinking: { model, variant: { kind: "named", name: "high" } },
    },
  });
  const reloadedHigh = parseDrafts(serializeDrafts([high]))?.[0];
  expect(reloadedHigh?.composer.agent?.thinking?.variant).toEqual({
    kind: "named",
    name: "high",
  });

  const reset: TaskDraft = {
    ...reloadedHigh!,
    composer: {
      ...reloadedHigh!.composer,
      agent: {
        ...reloadedHigh!.composer.agent!,
        thinking: { model, variant: { kind: "default" } },
      },
    },
  };
  expect(parseDrafts(serializeDrafts([reset]))?.[0]?.composer.agent?.thinking?.variant).toEqual({
    kind: "default",
  });

  const untouched = draft("project-b", {
    prompt: "No reasoning choice",
    agent: { kind: "opencode", profile: null, model: "", expectedModel: model },
  });
  expect(parseDrafts(serializeDrafts([untouched]))?.[0]?.composer.agent?.thinking).toBeUndefined();
});

test("a malformed reasoning or model choice drops the pinned launch, not the text", () => {
  const parsed = parseDrafts(
    JSON.stringify({
      version: 1,
      drafts: [
        {
          id: "bad-thinking",
          composer: {
            projectId: "project-a",
            prompt: "Keep the words",
            agent: {
              kind: "opencode",
              profile: null,
              model: "",
              expectedModel: { provider: null, id: "m" },
              thinking: { model: { provider: null, id: "m" }, variant: { kind: "nope" } },
            },
          },
        },
      ],
    }),
  );

  expect(parsed?.[0]?.composer.prompt).toBe("Keep the words");
  expect(parsed?.[0]?.composer.agent).toBeUndefined();
});

test("a chat draft with text stays chat when its project now defaults to terminal", () => {
  const chat = draft("project-a", { prompt: "Already typed" });
  const blank = draft("project-b", { surface: "terminal" });

  expect(draftSurface(chat.composer, "terminal")).toBe("chat");
  expect(draftSurface(blank.composer, "chat")).toBe("terminal");
  expect(draftSurface(draft("project-c").composer, "terminal")).toBe("terminal");
});

test("a draft with nothing typed is not written", () => {
  const typed = draft("project-a", { prompt: "Keep this" });
  const empty = draft("project-b");

  expect(draftHasContent(empty)).toBe(false);
  const parsed = parseDrafts(serializeDrafts([empty, typed]));

  expect(parsed?.map((entry) => entry.composer.prompt)).toEqual(["Keep this"]);
  // A record written by hand with an empty draft is not resumed either.
  expect(
    parseDrafts(
      JSON.stringify({
        version: 1,
        drafts: [{ id: "empty", composer: { projectId: "project-a", prompt: "  " } }],
      }),
    ),
  ).toEqual([]);
});

test("a record this version cannot read is ignored", () => {
  expect(parseDrafts(null)).toBeUndefined();
  expect(parseDrafts("{not json")).toBeUndefined();
  expect(parseDrafts(JSON.stringify({ version: 2, drafts: [] }))).toBeUndefined();
  expect(parseDrafts(JSON.stringify({ version: 1 }))).toBeUndefined();
});

test("a malformed draft is dropped without losing the rest of the record", () => {
  const good = draft("project-a", { prompt: "Still here" });
  const record = recordOf(JSON.parse(serializeDrafts([good])));
  const drafts = record?.["drafts"];
  if (!Array.isArray(drafts)) throw new Error("the serialized record has no drafts");
  drafts.push(
    { id: "bad-prompt", composer: { projectId: "project-b", prompt: 42 } },
    { id: "bad-agent", composer: { projectId: "project-c", prompt: "x", agent: { kind: "nope" } } },
    { id: "", composer: { projectId: null, prompt: "no id" } },
  );

  const parsed = parseDrafts(JSON.stringify(record));

  // A malformed agent keeps the typed text without a pinned launch; a malformed prompt or id does
  // not describe a draft at all.
  expect(parsed?.map((entry) => entry.composer.prompt)).toEqual(["Still here", "x"]);
  expect(parsed?.[1]?.composer.agent).toBeUndefined();
});

test("New task finds the project's one draft", () => {
  const alpha = draft("project-a", { prompt: "Alpha" });
  const beta = draft("project-b", { prompt: "Beta" });
  const scratch = draft(null, { prompt: "Scratch" });
  const drafts = [alpha, beta, scratch];

  expect(draftForProject(drafts, "project-a")).toBe(alpha);
  expect(draftForProject(drafts, "project-b")).toBe(beta);
  expect(draftForProject(drafts, null)).toBe(scratch);
});

test("a draft moved to a project whose draft is empty takes that project", () => {
  const alpha = draft("project-a", { prompt: "Alpha" });
  const empty = draft("project-c");
  const beta = draft("project-b", { prompt: "Beta" });

  const update = updateDraftComposer([alpha, empty, beta], beta.id, {
    ...beta.composer,
    projectId: "project-c",
  });

  // One draft per project: the empty draft is dropped and the moved one keeps its text.
  expect(update.openId).toBeUndefined();
  expect(update.drafts.map((entry) => entry.composer.projectId)).toEqual([
    "project-a",
    "project-c",
  ]);
  expect(draftForProject(update.drafts, "project-c")?.composer.prompt).toBe("Beta");
});

test("a draft moved onto a project whose draft has text keeps both and opens that draft", () => {
  const alpha = draft("project-a", { prompt: "Alpha" });
  const beta = draft("project-b", { prompt: "Beta" });

  const update = updateDraftComposer([alpha, beta], beta.id, {
    ...beta.composer,
    projectId: "project-a",
  });

  // Nothing is dropped: a project has one draft and the one with text is the one you get.
  expect(update.drafts).toEqual([alpha, beta]);
  expect(update.openId).toBe(alpha.id);
  expect(draftForProject(update.drafts, "project-b")?.composer.prompt).toBe("Beta");
});

test("a draft moved to No project replaces the older empty No project draft", () => {
  const emptyScratch = draft(null);
  const beta = draft("project-b", { prompt: "Beta" });

  const update = updateDraftComposer([emptyScratch, beta], beta.id, {
    ...beta.composer,
    projectId: null,
  });

  expect(update.drafts.map((entry) => entry.composer.projectId)).toEqual([null]);
  expect(draftForProject(update.drafts, null)?.composer.prompt).toBe("Beta");
});

test("a draft moved to a No project draft with text keeps both", () => {
  const scratch = draft(null, { prompt: "Scratch" });
  const beta = draft("project-b", { prompt: "Beta" });

  const update = updateDraftComposer([scratch, beta], beta.id, {
    ...beta.composer,
    projectId: null,
  });

  expect(update.drafts).toEqual([scratch, beta]);
  expect(update.openId).toBe(scratch.id);
});

test("updating a draft that is gone leaves the list as it was", () => {
  const alpha = draft("project-a", { prompt: "Alpha" });
  const beta = draft("project-b", { prompt: "Beta" });
  const drafts = [alpha, beta];

  const update = updateDraftComposer(drafts, "missing", {
    ...beta.composer,
    projectId: "project-a",
  });

  expect(update.drafts).toBe(drafts);
  expect(update.openId).toBeUndefined();
});

test("a record with two drafts for one project resumes the first", () => {
  const parsed = parseDrafts(
    JSON.stringify({
      version: 1,
      drafts: [
        { id: "first", composer: { projectId: "project-a", prompt: "First" } },
        { id: "second", composer: { projectId: "project-a", prompt: "Second" } },
        { id: "scratch", composer: { projectId: null, prompt: "Scratch" } },
        { id: "other", composer: { projectId: "project-b", prompt: "Other" } },
      ],
    }),
  );

  expect(parsed?.map((entry) => entry.id)).toEqual(["first", "scratch", "other"]);
});

test("an unrelated create in the same project leaves the whole Undo snapshot", () => {
  const discarded = draft("project-a", { prompt: "Discarded text" });

  const remaining = remainingDiscardedDraft(discarded, {
    projectId: "project-a",
    prompt: "Another task",
    workspace: { type: "main-worktree" },
  });

  expect(remaining).toBe(discarded);
  expect(remaining?.composer.prompt).toBe("Discarded text");
});

test("a create that sends the prompt spends it, so no Undo is left", () => {
  const discarded = draft("project-a", { prompt: "Sent once" });

  expect(
    remainingDiscardedDraft(discarded, {
      projectId: "project-a",
      prompt: "Sent once",
      workspace: { type: "main-worktree" },
    }),
  ).toBeUndefined();
});

test("a Terminal create keeps a Chat prompt it never sent", () => {
  const discarded = draft("project-a", {
    prompt: "Still unsent",
    surface: "terminal",
    title: "Terminal task",
  });

  const remaining = remainingDiscardedDraft(discarded, {
    projectId: "project-a",
    title: "Terminal task",
    agent: { kind: "pi", model: "stub", view: "terminal" },
    workspace: { type: "main-worktree" },
  });

  // The title was consumed, so what is left is the unsent prompt, shown as Chat rather than
  // restored into a Terminal form that cannot display it.
  expect(remaining?.composer).toMatchObject({
    prompt: "Still unsent",
    surface: "chat",
    title: undefined,
  });
});

test("a Terminal create spends the draft's own title and branch", () => {
  const discarded = draft("project-a", {
    surface: "terminal",
    title: "Terminal task",
    branchName: "feat/terminal",
    worktreeDirectory: "terminal-work",
  });

  expect(
    remainingDiscardedDraft(discarded, {
      projectId: "project-a",
      title: "Terminal task",
      agent: { kind: "pi", model: "stub", view: "terminal" },
      workspace: {
        type: "new-branch",
        branch: "feat/terminal",
        directory: "terminal-work",
      },
    }),
  ).toBeUndefined();
});

test("a create in another project never touches the Undo snapshot", () => {
  const discarded = draft("project-a", { prompt: "Project A" });

  expect(
    remainingDiscardedDraft(discarded, {
      projectId: "project-b",
      prompt: "Project A",
      workspace: { type: "main-worktree" },
    }),
  ).toBe(discarded);
});

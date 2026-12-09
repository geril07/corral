import { EMPTY_CONFIG_REVISION, ConfigState } from "@corral/protocol/config";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { useServer, within } from "../../test/server-fixture.ts";

const server = useServer();
const settingsFile = () => join(server.configDir, "settings.json");

async function initialState() {
  const api = await server.rpc();
  const stream = await api.config.watch();
  const iterator = stream[Symbol.asyncIterator]();
  const state = ConfigState.parse((await within(iterator.next(), "the initial config")).value);
  return { api, iterator, state };
}

test("a save writes sparse pretty JSON atomically and pushes the new revision", async () => {
  const { api, iterator, state } = await initialState();
  expect(state.revision).toBe(EMPTY_CONFIG_REVISION);
  expect(state.exists).toBe(false);

  const saved = await api.config.update({
    expectedRevision: state.revision,
    patch: {
      tasks: { workspace: "new-worktree", branchPrefix: "" },
      projects: { "/repo": { workspace: "new-worktree" } },
      keys: { bindings: { "close-tab": { unbind: true } } },
    },
  });

  const text = await readFile(settingsFile(), "utf8");
  expect(text.endsWith("\n")).toBe(true);
  expect(JSON.parse(text)).toEqual({
    tasks: { workspace: "new-worktree" },
    projects: { "/repo": { workspace: "new-worktree" } },
    keys: { bindings: { "close-tab": null } },
  });
  expect((await stat(settingsFile())).mode & 0o777).toBe(0o600);
  expect(saved.revision).toBe(createHash("sha256").update(text).digest("hex"));

  const pushed = ConfigState.parse((await within(iterator.next(), "the saved state")).value);
  expect(pushed).toEqual(saved);
  await iterator.return?.();
});

test("a stale revision is refused with CONFIG_CHANGED and leaves the file untouched", async () => {
  const { api, iterator, state } = await initialState();
  const first = await api.config.update({
    expectedRevision: state.revision,
    patch: { tasks: { branchPrefix: "first/" } },
  });
  const before = await readFile(settingsFile(), "utf8");

  await expect(
    api.config.update({
      expectedRevision: state.revision,
      patch: { tasks: { branchPrefix: "second/" } },
    }),
  ).rejects.toMatchObject({ code: "CONFIG_CHANGED" });
  expect(await readFile(settingsFile(), "utf8")).toBe(before);
  expect(first.revision).not.toBe(state.revision);
  await iterator.return?.();
});

test("concurrent saves are serialized: the second sees the first revision and is refused", async () => {
  const { api, iterator, state } = await initialState();

  const results = await Promise.allSettled([
    api.config.update({
      expectedRevision: state.revision,
      patch: { tasks: { branchPrefix: "one/" } },
    }),
    api.config.update({
      expectedRevision: state.revision,
      patch: { tasks: { branchPrefix: "two/" } },
    }),
  ]);

  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const refused = results.find((result) => result.status === "rejected")!;
  expect(refused).toMatchObject({ status: "rejected", reason: { code: "CONFIG_CHANGED" } });
  expect(JSON.parse(await readFile(settingsFile(), "utf8")).tasks.branchPrefix).toBe("one/");
  await iterator.return?.();
});

test("a corrupt file is refused with CONFIG_INVALID, not overwritten", async () => {
  const { api } = await initialState();
  await mkdir(server.configDir, { recursive: true });
  await writeFile(settingsFile(), '{"tasks": ');
  const corrupt = await readFile(settingsFile(), "utf8");

  await expect(
    api.config.update({
      expectedRevision: createHash("sha256").update(corrupt).digest("hex"),
      patch: { tasks: { branchPrefix: "safe/" } },
    }),
  ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  expect(await readFile(settingsFile(), "utf8")).toBe(corrupt);
});

test("a patch that introduces an error is refused with structured problems", async () => {
  const { api } = await initialState();

  await expect(
    api.config.update({
      expectedRevision: EMPTY_CONFIG_REVISION,
      patch: {
        profiles: {
          p: { name: "P", agent: "claude", env: [{ targetName: "TOKEN", value: "inline" }] },
        },
      },
    }),
  ).rejects.toMatchObject({
    code: "CONFIG_VALIDATION_FAILED",
    data: {
      problems: [
        {
          severity: "error",
          path: "profiles.p.env",
          message: "literal env values are not allowed in settings.json; use secretRef or fromEnv",
        },
      ],
    },
  });
  expect(await readFile(settingsFile(), "utf8").catch(() => null)).toBeNull();
});

test("an external edit hot-reloads a new revision that a later save accepts", async () => {
  const { api, iterator, state } = await initialState();
  await mkdir(server.configDir, { recursive: true });
  const edited = `${JSON.stringify({ tasks: { branchPrefix: "edited/" } }, null, 2)}\n`;
  await writeFile(settingsFile(), edited);

  const pushed = ConfigState.parse((await within(iterator.next(), "the external edit")).value);
  expect(pushed.revision).toBe(createHash("sha256").update(edited).digest("hex"));
  expect(pushed.revision).not.toBe(state.revision);

  const saved = await api.config.update({
    expectedRevision: pushed.revision,
    patch: { naming: { timeoutSeconds: 2 } },
  });
  expect(saved.revision).not.toBe(pushed.revision);
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({
    tasks: { branchPrefix: "edited/" },
    naming: { timeoutSeconds: 2 },
  });
  await iterator.return?.();
});

test("a save that creates the config directory re-arms the watcher for a later in-place edit", async () => {
  const { api, iterator, state } = await initialState();
  expect(state.exists).toBe(false);

  const saved = await api.config.update({
    expectedRevision: state.revision,
    patch: { tasks: { branchPrefix: "saved/" } },
  });
  const pushed = ConfigState.parse((await within(iterator.next(), "the saved state")).value);
  expect(pushed).toEqual(saved);

  // The config directory did not exist when the server armed its watch; the save created it.
  const edited = { ...JSON.parse(await readFile(settingsFile(), "utf8")) };
  edited.tasks = { ...edited.tasks, branchPrefix: "edited/" };
  const text = `${JSON.stringify(edited, null, 2)}\n`;
  await writeFile(settingsFile(), text);

  const external = ConfigState.parse((await within(iterator.next(), "the in-place edit")).value);
  expect(external.revision).toBe(createHash("sha256").update(text).digest("hex"));
  expect(external.revision).not.toBe(saved.revision);
  await iterator.return?.();
});

test("saving a secret or deleting it bumps the referencing profile's revision", async () => {
  const { api, iterator, state } = await initialState();
  const configured = await api.config.update({
    expectedRevision: state.revision,
    patch: {
      profiles: {
        work: {
          name: "Work",
          agent: "claude",
          env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", secretRef: "work-token" }],
        },
      },
    },
  });
  const before = configured.profiles[0]!.revision;
  await within(iterator.next(), "the configured profile");

  await api.secrets.set({ name: "work-token", value: "first-value" });
  const afterSet = ConfigState.parse((await within(iterator.next(), "the saved secret")).value);
  expect(afterSet.profiles[0]?.revision).not.toBe(before);

  await api.secrets.delete({ name: "work-token" });
  const afterDelete = ConfigState.parse(
    (await within(iterator.next(), "the deleted secret")).value,
  );
  expect(afterDelete.profiles[0]?.revision).not.toBe(afterSet.profiles[0]?.revision);
  await iterator.return?.();
});

test("an unknown top-level section is preserved verbatim through a save", async () => {
  const { api } = await initialState();
  await mkdir(server.configDir, { recursive: true });
  const original = `${JSON.stringify(
    { "x-custom": { nested: ["a", 1, true] }, tasks: { branchPrefix: "keep/" } },
    null,
    2,
  )}\n`;
  await writeFile(settingsFile(), original);
  // The watcher reads the file asynchronously; use the current on-disk bytes' revision.
  const revision = createHash("sha256").update(original).digest("hex");

  await api.config.update({ expectedRevision: revision, patch: { naming: { timeoutSeconds: 3 } } });

  const written = JSON.parse(await readFile(settingsFile(), "utf8"));
  expect(written["x-custom"]).toEqual({ nested: ["a", 1, true] });
  expect(written["tasks"]).toEqual({ branchPrefix: "keep/" });
  expect(written["naming"]).toEqual({ timeoutSeconds: 3 });
});

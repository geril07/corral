import { writeFiles } from "../../test/git-repo.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { expect, test } from "vite-plus/test";

const server = useServer({ fileSearch: { maxEntries: 3 } });

test("files.search reports a capped index as truncated over RPC", async () => {
  const { project, repo } = await addProject(server, "truncated-search");
  writeFiles(repo, {
    "src/one.ts": "1\n",
    "src/two.ts": "2\n",
    "src/three.ts": "3\n",
  });
  const api = await server.rpc();

  const result = await api.files.search({
    scope: { projectId: project.id },
    query: "",
    limit: 50,
  });
  expect(result.entries).toHaveLength(3);
  expect(result.truncated).toBe(true);

  const limited = await api.files.search({
    scope: { projectId: project.id },
    query: "src",
    limit: 1,
  });
  expect(limited.entries).toHaveLength(1);
  expect(limited.truncated).toBe(true);
});

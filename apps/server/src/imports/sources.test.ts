import { expect, test } from "vite-plus/test";
import { storeIdentity } from "./sources.ts";

const base = {
  kind: "claude" as const,
  acpAgentId: null,
  command: "claude",
  args: [] as string[],
  env: { CLAUDE_CONFIG_DIR: "/stores/work" },
};

test("equal native ids in separate stores have separate identities", () => {
  const work = storeIdentity(base);
  const personal = storeIdentity({
    ...base,
    env: { CLAUDE_CONFIG_DIR: "/stores/personal" },
  });
  expect(work).not.toBe(personal);
});

test("two profiles pointing at the same store share one identity", () => {
  expect(storeIdentity(base)).toBe(storeIdentity({ ...base }));
});

test("ACP identity includes the configured command and its environment", () => {
  const first = storeIdentity({
    kind: "acp",
    acpAgentId: "work",
    command: "/usr/bin/agent",
    args: ["acp"],
    env: { HOME: "/home/work" },
  });
  const second = storeIdentity({
    kind: "acp",
    acpAgentId: "work",
    command: "/usr/bin/agent",
    args: ["acp"],
    env: { HOME: "/home/personal" },
  });
  expect(first).not.toBe(second);
});

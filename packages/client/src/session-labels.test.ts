import type { Session } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { sessionLabels } from "./session-labels.ts";

const pi = (id: string): Session => ({
  id,
  taskId: "t1",
  launchCwd: "/tmp/t1",
  kind: "pi",
  agentSessionId: null,
  state: "running",
  status: null,
  label: null,
  launch: null,
  acpAgentId: null,
  launchError: null,
  createdAt: 0,
});

const claude = (id: string): Session => ({ ...pi(id), kind: "claude", agentSessionId: id });

test("an unnamed session is called Chat, not its agent kind", () => {
  expect(sessionLabels([pi("1"), claude("2")])).toEqual(
    new Map([
      ["1", "Chat"],
      ["2", "Chat"],
    ]),
  );
});

test("a name the user gave a session stands in for Chat", () => {
  expect(sessionLabels([{ ...pi("1"), label: "build" }, claude("2"), pi("3")])).toEqual(
    new Map([
      ["1", "build"],
      ["2", "Chat"],
      ["3", "Chat"],
    ]),
  );
});

test("taking a name away or leaving it blank brings Chat back", () => {
  expect(sessionLabels([{ ...pi("1"), label: null }, pi("2")])).toEqual(
    new Map([
      ["1", "Chat"],
      ["2", "Chat"],
    ]),
  );
  expect(sessionLabels([{ ...pi("1"), label: "   " }, pi("2")])).toEqual(
    new Map([
      ["1", "Chat"],
      ["2", "Chat"],
    ]),
  );
});

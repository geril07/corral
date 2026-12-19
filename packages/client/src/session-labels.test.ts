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

const acp = (id: string): Session => ({ ...pi(id), kind: "acp", acpAgentId: "my-acp" });

test("a session is named by its kind", () => {
  expect(sessionLabels([pi("1"), claude("2")])).toEqual(
    new Map([
      ["1", "pi"],
      ["2", "claude"],
    ]),
  );
});

test("a configured ACP agent is named by its label, never by the raw kind", () => {
  const labels = new Map([["my-acp", "My ACP Agent"]]);

  expect(sessionLabels([acp("1")], labels)).toEqual(new Map([["1", "My ACP Agent"]]));
  // A config entry that is gone has no name to show; the kind is the honest fallback.
  expect(sessionLabels([acp("2")])).toEqual(new Map([["2", "acp"]]));
  expect(sessionLabels([{ ...acp("3"), label: "Mine" }], labels)).toEqual(new Map([["3", "Mine"]]));
});

test("copies of one kind share the bare kind instead of carrying an index", () => {
  expect(sessionLabels([pi("1"), claude("2"), pi("3"), pi("4")])).toEqual(
    new Map([
      ["1", "pi"],
      ["2", "claude"],
      ["3", "pi"],
      ["4", "pi"],
    ]),
  );
});

test("a name the user gave a session stands in for its kind", () => {
  expect(sessionLabels([{ ...pi("1"), label: "build" }, claude("2"), pi("3")])).toEqual(
    new Map([
      ["1", "build"],
      ["2", "claude"],
      ["3", "pi"],
    ]),
  );
});

test("taking a name away or leaving it blank brings the kind back", () => {
  expect(sessionLabels([{ ...pi("1"), label: null }, pi("2")])).toEqual(
    new Map([
      ["1", "pi"],
      ["2", "pi"],
    ]),
  );
  expect(sessionLabels([{ ...pi("1"), label: "   " }, pi("2")])).toEqual(
    new Map([
      ["1", "pi"],
      ["2", "pi"],
    ]),
  );
});

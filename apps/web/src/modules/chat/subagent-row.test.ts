import type { ChatSubagentDescriptor } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import {
  plainSubagentPreview,
  subagentGroupTiming,
  summarizeSubagentStatuses,
} from "./subagent-row.tsx";

const member = (
  status: ChatSubagentDescriptor["status"],
  startedAt: number | null,
  endedAt: number | null,
): Pick<ChatSubagentDescriptor, "status" | "startedAt" | "endedAt"> => ({
  status,
  startedAt,
  endedAt,
});

test("a group's clock spans the first start to the last end, never the sum of parallel runs", () => {
  expect(
    subagentGroupTiming([
      member("completed", 1_000, 2_000),
      member("completed", 1_500, 3_000),
      member("completed", 2_000, 2_500),
    ]),
  ).toEqual({ startedAt: 1_000, endedAt: 3_000, live: false });
});

test("a group still waits while any member is running or waiting, so its clock keeps going", () => {
  for (const status of ["running", "waiting"] as const) {
    expect(
      subagentGroupTiming([member("completed", 1_000, 2_000), member(status, 1_500, null)]),
    ).toEqual({ startedAt: 1_000, endedAt: null, live: true });
  }
});

test("an unknown start stays unknown instead of borrowing the parent's duration", () => {
  expect(subagentGroupTiming([member("completed", null, 2_000)])).toEqual({
    startedAt: null,
    endedAt: 2_000,
    live: false,
  });
});

test("the breakdown reads a member's state in the reference's words", () => {
  expect(summarizeSubagentStatuses(["running", "waiting"])).toBe("1 working · 1 waiting");
  expect(summarizeSubagentStatuses(["completed", "completed"])).toBe("2 done");
  expect(summarizeSubagentStatuses(["failed", "completed", "canceled", "running"])).toBe(
    "1 working · 1 done · 1 failed · 1 canceled",
  );
});

test("a preview is one plain line: no Markdown and no newlines", () => {
  expect(plainSubagentPreview("**Done:** the parser fix")).toBe("Done: the parser fix");
  expect(plainSubagentPreview("## Result\n\n- one\n- two")).toBe("Result one two");
  expect(plainSubagentPreview("[the log](https://example.com/log)")).toBe("the log");
  expect(plainSubagentPreview("   \n ")).toBeNull();
  expect(plainSubagentPreview(null)).toBeNull();
});

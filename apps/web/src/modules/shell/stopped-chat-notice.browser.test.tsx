import type { Session } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { StoppedChatNotice } from "./task-session-surface.tsx";

const session = (launchError: string | null): Session => ({
  id: "s1",
  taskId: "t1",
  launchCwd: "/tmp/workspace",
  kind: "pi",
  view: "chat",
  agentSessionId: null,
  terminalId: null,
  state: "stopped",
  status: null,
  label: null,
  launch: null,
  launchError,
  pendingFirstTurn: {
    text: "",
    attachmentIds: ["file-1"],
    target: {
      kind: "pi",
      profileId: null,
      profileRevision: null,
      model: null,
      level: null,
    },
    error: "the executable was missing",
  },
  createdAt: 0,
});

test("a stopped conversation draws no notice: its next message starts it", async () => {
  const { container } = await render(
    <StoppedChatNotice
      session={{ ...session(null), launchError: null, pendingFirstTurn: null }}
      onRestart={() => undefined}
      onRetryFirstTurn={() => undefined}
    />,
  );
  expect(container.innerHTML).toBe("");
});

test("a kept first turn shows its persisted reason after the in-memory error is gone", async () => {
  const onRetry = vi.fn<() => void>();
  await render(
    <StoppedChatNotice
      session={session(null)}
      onRestart={() => undefined}
      onRetryFirstTurn={onRetry}
    />,
  );

  await expect.element(page.getByRole("alert")).toMatchTextContent("the executable was missing");
  await expect.element(page.getByRole("status")).toMatchTextContent("failed");
  await page.getByRole("button", { name: "Retry first message" }).click();
  expect(onRetry).toHaveBeenCalledOnce();
});

test("a kept first turn offers target editing and calls it before retrying", async () => {
  const onChange = vi.fn<() => void>();
  await render(
    <StoppedChatNotice
      session={session("live failure")}
      onRestart={() => undefined}
      onRetryFirstTurn={() => undefined}
      onChangeFirstTurnTarget={onChange}
    />,
  );

  await expect.element(page.getByRole("alert")).toMatchTextContent("live failure");
  await userEvent.click(page.getByRole("button", { name: "Change target" }));
  expect(onChange).toHaveBeenCalledOnce();
});

import { expect, test } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { AgentIcon } from "./agent-icon.tsx";

const KINDS = ["codex", "claude", "pi", "opencode", "antigravity", "acp"] as const;

test("every agent kind draws art rather than a neutral glyph", async () => {
  const screen = await render(
    <div>
      {KINDS.map((kind) => (
        <AgentIcon key={kind} kind={kind} />
      ))}
    </div>,
  );

  const marks = [...document.querySelectorAll("svg")];
  expect(marks).toHaveLength(KINDS.length);
  for (const mark of marks) {
    expect(mark.querySelectorAll("path, image").length).toBeGreaterThan(0);
  }
  await screen.unmount();
});

test("a mark uses its own light and dark shades", async () => {
  const screen = await render(<AgentIcon kind="opencode" />);
  const mark = document.querySelector("svg");
  const [detail, frame] = mark?.querySelectorAll("path") ?? [];
  if (mark === null || detail === undefined || frame === undefined)
    throw new Error("the OpenCode mark did not render");
  expect(getComputedStyle(frame).fill).toBe("rgb(33, 30, 30)");
  expect(getComputedStyle(detail).fill).toBe("rgb(207, 206, 205)");

  document.documentElement.classList.add("dark");
  try {
    expect(getComputedStyle(frame).fill).toBe("rgb(241, 236, 236)");
    expect(getComputedStyle(detail).fill).toBe("rgb(75, 70, 70)");
  } finally {
    document.documentElement.classList.remove("dark");
  }
  await screen.unmount();
});

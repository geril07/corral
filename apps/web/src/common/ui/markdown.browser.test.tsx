import { expect, test, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { Markdown } from "./streamdown.tsx";

test("Markdown headings stay semantic and follow the interface scale", async () => {
  const rendered = await render(
    <Markdown text={"# Title\n\n## Section\n\nBody"} streaming={false} />,
  );
  const heading = rendered.getByRole("heading", { level: 1 }).element();
  const section = rendered.getByRole("heading", { level: 2 }).element();
  const base = Number.parseFloat(getComputedStyle(heading).fontSize);
  const sectionBase = Number.parseFloat(getComputedStyle(section).fontSize);

  const previous = document.documentElement.style.fontSize;
  document.documentElement.style.fontSize = "200%";
  try {
    // The chat ramp is rem, so an interface-scale change reaches headings as it reaches prose.
    expect(Number.parseFloat(getComputedStyle(heading).fontSize)).toBeCloseTo(base * 2, 1);
    expect(Number.parseFloat(getComputedStyle(section).fontSize)).toBeCloseTo(sectionBase * 2, 1);
  } finally {
    document.documentElement.style.fontSize = previous;
  }
});

test("a long code fence scrolls inside its own surface instead of widening the lane", async () => {
  const line = "const value = " + JSON.stringify("x".repeat(400)) + ";";
  const rendered = await render(
    <div data-testid="lane" className="w-64">
      <Markdown text={"```text\n" + line + "\n```"} streaming={false} />
    </div>,
  );
  const body = rendered.container.querySelector<HTMLElement>('[data-streamdown="code-block-body"]');
  const lane = rendered.container.querySelector<HTMLElement>('[data-testid="lane"]');
  if (body === null || lane === null) throw new Error("the code block has not rendered yet");

  await vi.waitFor(() => expect(body.scrollWidth).toBeGreaterThan(body.clientWidth));
  expect(body.getBoundingClientRect().width).toBeLessThanOrEqual(lane.clientWidth);
});

import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { useRef } from "react";
import { SelectionAction } from "./selection-action.tsx";

const PARAGRAPH =
  "A long paragraph that wraps over several lines, so the selection has more than one client " +
  "rectangle to choose from. ";

function Harness() {
  const scope = useRef<HTMLDivElement>(null);
  return (
    <div className="mx-auto mt-8 w-80">
      <div ref={scope}>
        <p data-selection-action>{PARAGRAPH.repeat(6)}</p>
      </div>
      <SelectionAction
        scope={scope}
        label="Quote"
        ariaLabel="Quote selection"
        onSelect={() => {}}
      />
    </div>
  );
}

test("the quote pill follows the selection's moving end, not the last line of the range", async () => {
  await render(<Harness />);
  const paragraph = page.getByText(/A long paragraph/).element();
  const text = paragraph.firstChild;
  if (!(text instanceof Text)) throw new Error("the paragraph has no text node");
  const end = Math.floor(text.length / 2);
  const selection = window.getSelection();
  if (selection === null) throw new Error("the window has no selection");

  // A drag upward: the base is the far end, the focus — where the pointer stopped — is the start.
  selection.removeAllRanges();
  selection.setBaseAndExtent(text, end, text, 0);
  document.dispatchEvent(new Event("selectionchange"));

  const quote = page.getByRole("button", { name: "Quote selection" });
  await expect.element(quote).toBeVisible();

  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, end);
  const rects = range.getClientRects();
  const first = rects.item(0);
  const last = rects.item(rects.length - 1);
  if (first === null || last === null) throw new Error("the selection has no line boxes");
  const pill = quote.element().getBoundingClientRect();
  // The focus line is the first one; the pill sits under it, not under the line the drag began on.
  expect(Math.abs(pill.top - (first.bottom + 8))).toBeLessThan(6);
  expect(pill.top).toBeLessThan(last.top);
});

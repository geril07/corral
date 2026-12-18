import { useRef, useState } from "react";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { readPromptValue } from "../../../test/prompt-value.ts";
import { PromptEditor, type PromptEditorHandle } from "./prompt-editor.tsx";

function ControlledEditor({
  initial = "",
  skills,
  onEnter,
  onEscape,
  onComposing,
  onFiles,
  handleRef,
}: {
  initial?: string;
  skills?: ReadonlySet<string>;
  onEnter?: (chord: boolean) => void;
  onEscape?: () => void;
  onComposing?: (active: boolean) => void;
  onFiles?: (files: FileList) => void;
  handleRef?: React.RefObject<PromptEditorHandle | null>;
}) {
  const [value, setValue] = useState(initial);
  const localRef = useRef<PromptEditorHandle>(null);
  const ref = handleRef ?? localRef;
  return (
    <div>
      <PromptEditor
        ref={ref}
        aria-label="Prompt"
        placeholder="Ask anything…"
        value={value}
        skills={skills}
        onChange={setValue}
        onEnter={onEnter}
        onEscape={onEscape}
        onComposing={onComposing}
        onFiles={onFiles}
      />
      <output data-testid="value">{value}</output>
    </div>
  );
}

test("keeps Markdown syntax literal with no headings, rules, code blocks, or marks", async () => {
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor handleRef={handle} />);
  const editor = page.getByRole("textbox", { name: "Prompt" });
  editor.element().focus();

  await userEvent.keyboard("# heading{Shift>}{Enter}{/Shift}---{Shift>}{Enter}{/Shift}");
  await userEvent.keyboard("```ts{Shift>}{Enter}{/Shift}**bold**");

  const el = editor.element();
  expect(el.querySelector("h1, h2, h3, hr, pre, code, strong, em, blockquote, ul, ol")).toBeNull();
  await expect
    .poll(() => page.getByTestId("value").element().textContent)
    .toBe("# heading\n---\n```ts\n**bold**");
  expect(handle.current?.getValue()).toBe("# heading\n---\n```ts\n**bold**");
});

test("auto-tokenizes typed file links and delimited skills without prematurely chipping prefixes", async () => {
  const skills = new Set(["review", "review-pr"]);
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor skills={skills} handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  el.focus();

  await userEvent.keyboard("$review-pr ");
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="skill"]').length).toBe(1);
  expect(el.querySelector('[data-prompt-chip="skill"]')?.textContent).toBe("$review-pr");
  expect(handle.current?.getValue()).toBe("$review-pr ");

  await userEvent.keyboard("[[index.ts](src/index.ts)");
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="file"]').length).toBe(1);
  expect(el.querySelector('[data-prompt-chip="file"]')?.textContent).toBe("index.ts");
  expect(handle.current?.getValue()).toBe("$review-pr [index.ts](src/index.ts)");
});

test("copies canonical text including inline chip syntax", async () => {
  const skills = new Set(["review"]);
  const initial = "Check [app.ts](src/app.ts) with $review";
  await render(<ControlledEditor initial={initial} skills={skills} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  el.focus();
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");

  const clipboardData = new DataTransfer();
  const copyEvent = new ClipboardEvent("copy", {
    clipboardData,
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(copyEvent);
  expect(clipboardData.getData("text/plain")).toBe(initial);
});

test("renders file and active skill chips atomically while keeping unknown skills and money literal", async () => {
  const skills = new Set(["review"]);
  const handle = { current: null as PromptEditorHandle | null };
  const initial = "See [app.ts](src/app.ts) with $review, $unknown, $5, $10k.";
  await render(<ControlledEditor initial={initial} skills={skills} handleRef={handle} />);

  const editor = page.getByRole("textbox", { name: "Prompt" }).element();
  const chips = editor.querySelectorAll("[data-prompt-chip]");
  expect(chips).toHaveLength(2);
  expect(chips[0]?.getAttribute("data-prompt-chip")).toBe("file");
  expect(chips[0]?.textContent).toBe("app.ts");
  expect(chips[1]?.getAttribute("data-prompt-chip")).toBe("skill");
  expect(chips[1]?.textContent).toBe("$review");
  expect(handle.current?.getValue()).toBe(initial);
});

test("deletes an inline chip atomically with a single Backspace and supports Undo/Redo", async () => {
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor initial="Open [app.ts](src/app.ts)" handleRef={handle} />);
  const editor = page.getByRole("textbox", { name: "Prompt" }).element();
  await expect.poll(() => editor.querySelectorAll('[data-prompt-chip="file"]').length).toBe(1);

  handle.current?.focusAtEnd();
  await userEvent.keyboard("{Backspace}");
  await expect.poll(() => handle.current?.getValue()).toBe("Open ");
  expect(editor.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(0);

  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.poll(() => handle.current?.getValue()).toBe("Open [app.ts](src/app.ts)");
  expect(editor.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(1);

  await userEvent.keyboard("{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}");
  await expect.poll(() => handle.current?.getValue()).toBe("Open ");
});

test("submits on Enter, inserts newline on Shift+Enter, handles Escape, and guards IME commits", async () => {
  const onEnter = vi.fn<(chord: boolean) => void>();
  const onEscape = vi.fn<() => void>();
  const onComposing = vi.fn<(active: boolean) => void>();
  const handle = { current: null as PromptEditorHandle | null };

  await render(
    <ControlledEditor
      onEnter={onEnter}
      onEscape={onEscape}
      onComposing={onComposing}
      handleRef={handle}
    />,
  );
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  el.focus();
  await userEvent.keyboard("hello");

  // Chrome/Firefox ordering: Enter fires while composing.
  el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  el.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  expect(onEnter).not.toHaveBeenCalled();
  expect(onComposing).toHaveBeenNthCalledWith(1, true);
  expect(onComposing).toHaveBeenNthCalledWith(2, false);

  // Safari ordering: compositionend fires before the confirming Enter.
  el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  el.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: false,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(onEnter).not.toHaveBeenCalled();

  await userEvent.keyboard("{Shift>}{Enter}{/Shift}world");
  expect(onEnter).not.toHaveBeenCalled();
  await expect.poll(() => handle.current?.getValue()).toBe("hello\nworld");

  await userEvent.keyboard("{Enter}");
  expect(onEnter).toHaveBeenCalledTimes(1);
  expect(onEnter).toHaveBeenLastCalledWith(false);

  await userEvent.keyboard("{Escape}");
  expect(onEscape).toHaveBeenCalledTimes(1);
});

test("forwards pasted files to onFiles and strips rich HTML on paste", async () => {
  const onFiles = vi.fn<(files: FileList) => void>();
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor onFiles={onFiles} handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  el.focus();

  const fileData = new DataTransfer();
  fileData.items.add(new File(["png"], "shot.png", { type: "image/png" }));
  el.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: fileData, bubbles: true, cancelable: true }),
  );
  expect(onFiles).toHaveBeenCalledTimes(1);
  expect(onFiles.mock.calls[0]?.[0]?.[0]?.name).toBe("shot.png");

  const htmlData = new DataTransfer();
  htmlData.setData("text/html", "<h1>Heading</h1><strong>Bold</strong>");
  htmlData.setData("text/plain", "# Heading **Bold**");
  el.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: htmlData, bubbles: true, cancelable: true }),
  );
  expect(el.querySelector("h1, strong")).toBeNull();
  await expect.poll(() => handle.current?.getValue()).toBe("# Heading **Bold**");
});

test("replaceRange replaces a canonical slice and preserves inline chips", async () => {
  const skills = new Set(["review"]);
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor initial="Fix @app" skills={skills} handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();

  handle.current?.replaceRange(4, 8, "[app.ts](src/app.ts) ");
  await expect.poll(() => handle.current?.getValue()).toBe("Fix [app.ts](src/app.ts) ");
  expect(el.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(1);
});

test("chips $review before Shift+Enter when moving to the next line", async () => {
  const skills = new Set(["review"]);
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor skills={skills} handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  el.focus();

  await userEvent.keyboard("$review");
  expect(el.querySelectorAll('[data-prompt-chip="skill"]')).toHaveLength(0);

  await userEvent.keyboard("{Shift>}{Enter}{/Shift}next");
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="skill"]').length).toBe(1);
  expect(el.querySelector('[data-prompt-chip="skill"]')?.textContent).toBe("$review");
  expect(handle.current?.getValue()).toBe("$review\nnext");
});

test("does not chip tokens typed immediately after an existing chip with no space", async () => {
  const skills = new Set(["review"]);
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor initial="[a.ts](src/a.ts)" skills={skills} handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="file"]').length).toBe(1);

  handle.current?.focusAtEnd();
  await userEvent.keyboard("$review ");
  await expect.poll(() => handle.current?.getValue()).toBe("[a.ts](src/a.ts)$review ");
  expect(el.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(1);
  expect(el.querySelectorAll('[data-prompt-chip="skill"]')).toHaveLength(0);

  await userEvent.keyboard("[[b.ts](src/b.ts)");
  await expect
    .poll(() => handle.current?.getValue())
    .toBe("[a.ts](src/a.ts)$review [b.ts](src/b.ts)");
  expect(el.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(2);

  handle.current?.focusAtEnd();
  await userEvent.keyboard("[[c.ts](src/c.ts)");
  await expect
    .poll(() => handle.current?.getValue())
    .toBe("[a.ts](src/a.ts)$review [b.ts](src/b.ts)[c.ts](src/c.ts)");
  expect(el.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(2);
});

test("reconciles skill chips when skills changes after mount while preserving caret", async () => {
  const onChange = vi.fn<(next: string) => void>();
  const handle = { current: null as PromptEditorHandle | null };
  const screen = await render(
    <PromptEditor
      ref={handle}
      aria-label="Prompt"
      value="Run $review next"
      onChange={onChange}
      skills={undefined}
    />,
  );
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  expect(el.querySelectorAll('[data-prompt-chip="skill"]')).toHaveLength(0);

  handle.current?.focusAt(16);
  expect(handle.current?.getSelection()).toEqual({ start: 16, end: 16 });

  await screen.rerender(
    <PromptEditor
      ref={handle}
      aria-label="Prompt"
      value="Run $review next"
      onChange={onChange}
      skills={new Set(["review"])}
    />,
  );
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="skill"]').length).toBe(1);
  expect(handle.current?.getSelection()).toEqual({ start: 16, end: 16 });
  expect(onChange).not.toHaveBeenCalled();

  await screen.rerender(
    <PromptEditor
      ref={handle}
      aria-label="Prompt"
      value="Run $review next"
      onChange={onChange}
      skills={new Set()}
    />,
  );
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="skill"]').length).toBe(0);
  expect(handle.current?.getValue()).toBe("Run $review next");
  expect(handle.current?.getSelection()).toEqual({ start: 16, end: 16 });
  expect(onChange).not.toHaveBeenCalled();
});

test("readPromptValue returns canonical markdown syntax for rendered chips", async () => {
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor initial="Open [app.ts](src/app.ts)" handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="file"]').length).toBe(1);
  expect(readPromptValue(el)).toBe("Open [app.ts](src/app.ts)");
  expect(el.querySelector('[data-prompt-chip="file"]')?.getAttribute("data-source")).toBe(
    "[app.ts](src/app.ts)",
  );
});

test("chips newly committed tokens on IME compositionend", async () => {
  const handle = { current: null as PromptEditorHandle | null };
  await render(<ControlledEditor handleRef={handle} />);
  const el = page.getByRole("textbox", { name: "Prompt" }).element();
  el.focus();

  el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await userEvent.keyboard("[[app.ts](src/app.ts)");
  expect(el.querySelectorAll('[data-prompt-chip="file"]')).toHaveLength(0);

  el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await expect.poll(() => el.querySelectorAll('[data-prompt-chip="file"]').length).toBe(1);
  expect(handle.current?.getValue()).toBe("[app.ts](src/app.ts)");
});

import { expect } from "vite-plus/test";
import type { Locator } from "vite-plus/test/browser";

function readNodeText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (!(node instanceof HTMLElement)) return "";
  if (node.tagName === "BR") {
    return node.classList.contains("ProseMirror-trailingBreak") ? "" : "\n";
  }
  const source = node.getAttribute("data-source");
  if (source !== null) return source;
  let result = "";
  for (const child of node.childNodes) {
    result += readNodeText(child);
  }
  return result;
}

/** Reads text from either a native input/textarea or a PromptEditor contenteditable surface. */
export function readPromptValue(element: Element): string {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
    return element.value;
  }
  const paragraphs = Array.from(element.children).filter((child) => child.tagName === "P");
  if (paragraphs.length === 0) return readNodeText(element);
  return paragraphs.map((paragraph) => readNodeText(paragraph)).join("\n");
}

export async function expectPromptValue(locator: Locator, expected: string): Promise<void> {
  await expect.poll(() => readPromptValue(locator.element())).toBe(expected);
}

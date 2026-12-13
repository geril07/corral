import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import { useEffect } from "react";

export interface SearchJump {
  readonly itemId: string;
  readonly seq: number;
  readonly query?: string | undefined;
  readonly nonce: number;
}

export function useSearchWindow(
  store: ChatStore,
  { loaded, loadingOlder }: ChatStoreSnapshot,
  hit: SearchJump | undefined,
) {
  useEffect(() => {
    if (!hit || !loaded || loadingOlder) return;
    if (!store.getSnapshot().items.some((item) => item.id === hit.itemId))
      void store.loadWindow(hit.seq);
  }, [hit, store, loaded, loadingOlder]);
}

// CSS highlights can paint text but cannot draw an outline. Position the outline relative to
// the virtual row, so it travels with the fragment without listening to scroll events.
function outline(range: Range) {
  const row = range.startContainer.parentElement?.closest<HTMLElement>("[data-row-key]");
  if (!row) return undefined;
  const rect = range.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  row.style.setProperty("--hit-left", `${rect.left - box.left}px`);
  row.style.setProperty("--hit-top", `${rect.top - box.top}px`);
  row.style.setProperty("--hit-width", `${rect.width}px`);
  row.style.setProperty("--hit-height", `${rect.height}px`);
  row.classList.add("chat-match-outline");
  return row;
}

/** Native ranges leave both the stream renderer and the reader's selection intact. */
export function markSearch(
  root: HTMLElement,
  hit: { itemId: string; query?: string | undefined; focus?: boolean | undefined },
) {
  const selector = `[data-item-id="${CSS.escape(hit.itemId)}"]`;
  const query = hit.query;
  // The server joins quoted FTS tokens with AND. Prefer a contiguous phrase when possible.
  const words = query?.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const phrase = query?.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp([phrase, ...words].join("|"), "giu");
  let located = false;
  let outlined: HTMLElement | undefined;
  const refresh = () => {
    const selected = root.querySelector<HTMLElement>(selector);
    if (hit.focus && selected && !located) {
      const target = selected.querySelector<HTMLElement>('[tabindex="-1"]') ?? selected;
      target.focus();
      target.scrollIntoView({ block: "nearest" });
      located = true;
    }
    if (!query) return;
    outlined?.classList.remove("chat-match-outline");
    const matches = new Highlight();
    const current = new Highlight();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of (node.textContent ?? "").matchAll(pattern)) {
        const range = new Range();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        if (selected?.contains(node) && !current.size) {
          current.add(range);
          outlined = outline(range);
          if (!located) {
            const rect = range.getBoundingClientRect();
            const box = root.getBoundingClientRect();
            if (rect.height) {
              root.scrollTop += rect.top - box.top - box.height / 2;
              located = true;
            }
          }
        } else matches.add(range);
      }
    }
    CSS.highlights.set("chat-match", matches);
    CSS.highlights.set("chat-current", current);
  };
  const observer = new MutationObserver(refresh);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  const resize = new ResizeObserver(refresh);
  resize.observe(root);
  refresh();
  return () => {
    observer.disconnect();
    resize.disconnect();
    outlined?.classList.remove("chat-match-outline");
    if (query) {
      CSS.highlights.delete("chat-match");
      CSS.highlights.delete("chat-current");
    }
  };
}

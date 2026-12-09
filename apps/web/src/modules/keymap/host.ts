import type { KeymapHostKind } from "@corral/client/resolve-keymap";
import { isDesktopHost } from "../connection/index.ts";

/**
 * Which keymap host this page is. Electron disables its native menu, so it keeps nothing for
 * itself; a coarse, hover-less pointer is a touch device with no desktop keyboard. A hybrid touch
 * laptop reports a fine pointer and stays `"browser"`, because its desktop browser still reserves
 * chords such as `ctrl+w`.
 */
export function detectKeymapHost(): KeymapHostKind {
  if (isDesktopHost()) return "desktop";
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: none) and (pointer: coarse)").matches
  )
    return "touch";
  return "browser";
}

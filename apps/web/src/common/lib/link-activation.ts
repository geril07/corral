export type LinkActivation = "default" | "alternate" | "editor";

/** The platform's `mod` key: Command on macOS, Control elsewhere. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || navigator.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Whether a pointer or keyboard event carries the platform's `mod` key. */
export function isModKey(event: { readonly metaKey: boolean; readonly ctrlKey: boolean }): boolean {
  return isMacPlatform() ? event.metaKey : event.ctrlKey;
}

/** A shortcut chord with the platform's `mod` key: `⌘+Enter` on macOS, `Ctrl+Enter` elsewhere. */
export function formatModShortcut(key: string): string {
  return `${isMacPlatform() ? "⌘" : "Ctrl"}+${key}`;
}

/**
 * Scheme X's click contract: Mod+Click opens the editor, Mod+Shift+Click the alternate group.
 * A plain click is the configured default; Alt, plain Shift and the non-platform mod stay
 * ordinary browser input and return `undefined` so the caller does not activate.
 */
export function activationFromMouse(event: {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}): LinkActivation | undefined {
  if (event.altKey) return undefined;
  const mac = isMacPlatform();
  if (mac ? event.ctrlKey : event.metaKey) return undefined;
  const mod = mac ? event.metaKey : event.ctrlKey;
  if (event.shiftKey && !mod) return undefined;
  if (!mod) return "default";
  return event.shiftKey ? "alternate" : "editor";
}

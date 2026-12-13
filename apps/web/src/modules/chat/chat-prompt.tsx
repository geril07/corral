import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import type { Ref } from "react";
import { Textarea } from "../../common/ui/index.ts";

export function ChatPrompt({
  sessionId,
  composerRef,
  draft,
  onChange,
  onFiles,
  onComposing,
  onEnter,
  onEscape,
}: {
  sessionId: string;
  composerRef: Ref<HTMLTextAreaElement>;
  draft: string;
  onChange: (text: string) => void;
  onComposing?: (active: boolean) => void;
  onFiles?: ((files: FileList) => void) | undefined;
  onEnter: (chord: boolean) => void;
  onEscape?: (() => void) | undefined;
}) {
  const guard = useEnterGuard();
  return (
    <Textarea
      data-session-id={sessionId}
      frame="composer"
      ref={composerRef}
      layout="chat"
      aria-label="Message"
      placeholder="Ask anything…"
      rows={2}
      spellCheck={false}
      value={draft}
      onChange={(event) => onChange(event.target.value)}
      onPaste={(event) => {
        if (onFiles === undefined) return;
        const files = event.clipboardData.files;
        if (files.length === 0) return;
        event.preventDefault();
        onFiles(files);
      }}
      onCompositionStart={() => {
        onComposing?.(true);
        guard.start();
      }}
      onCompositionEnd={() => {
        onComposing?.(false);
        guard.end();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && onEscape !== undefined) {
          event.preventDefault();
          onEscape();
          return;
        }
        if (event.key !== "Enter") {
          guard.noteKey(event.key);
          return;
        }
        // An IME commit is not a send, in either platform ordering.
        if (guard.isComposition(event)) {
          guard.consume();
          event.preventDefault();
          return;
        }
        // Shift+Enter stays a newline; the textarea's own default does that.
        if (event.shiftKey) return;
        event.preventDefault();
        onEnter(event.metaKey || event.ctrlKey);
      }}
    />
  );
}

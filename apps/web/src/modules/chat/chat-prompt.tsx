import type { Ref } from "react";
import { PromptEditor, type PromptEditorHandle } from "../../common/ui/index.ts";

export function ChatPrompt({
  sessionId,
  composerRef,
  draft,
  skills,
  onChange,
  onFiles,
  onComposing,
  onEnter,
  onEscape,
}: {
  sessionId: string;
  composerRef: Ref<PromptEditorHandle>;
  draft: string;
  skills?: ReadonlySet<string> | undefined;
  onChange: (text: string) => void;
  onComposing?: (active: boolean) => void;
  onFiles?: ((files: FileList) => void) | undefined;
  onEnter: (chord: boolean) => void;
  onEscape?: (() => void) | undefined;
}) {
  return (
    <PromptEditor
      ref={composerRef}
      data-session-id={sessionId}
      layout="chat"
      aria-label="Message"
      placeholder="Ask anything…"
      spellCheck={false}
      value={draft}
      skills={skills}
      onChange={onChange}
      onFiles={onFiles}
      onComposing={onComposing}
      onEnter={onEnter}
      onEscape={onEscape}
    />
  );
}

import type { Ref } from "react";
import {
  PromptEditor,
  type PromptEditorHandle,
  type PromptEditorSelection,
} from "../../common/ui/index.ts";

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
  onSelectionChange,
  onKeyDown,
  ariaControls,
  ariaActiveDescendant,
  ariaExpanded,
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
  onSelectionChange?: ((selection: PromptEditorSelection, value: string) => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent) => boolean | void) | undefined;
  ariaControls?: string | undefined;
  ariaActiveDescendant?: string | undefined;
  ariaExpanded?: boolean | undefined;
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
      onSelectionChange={onSelectionChange}
      onKeyDown={onKeyDown}
      aria-controls={ariaControls}
      aria-activedescendant={ariaActiveDescendant}
      aria-expanded={ariaExpanded}
    />
  );
}

import type { Ref } from "react";
import {
  PromptEditor,
  type ContextChipResolver,
  type PromptEditorChangeMeta,
  type PromptEditorHandle,
  type PromptEditorSelection,
} from "../../common/ui/index.ts";

export function ChatPrompt({
  sessionId,
  composerRef,
  draft,
  skills,
  includeContextReferences,
  renderContextChip,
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
  includeContextReferences?: boolean | undefined;
  renderContextChip?: ContextChipResolver | undefined;
  onChange: (text: string, meta?: PromptEditorChangeMeta) => void;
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
      includeContextReferences={includeContextReferences}
      renderContextChip={renderContextChip}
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

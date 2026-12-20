import { Extension, Node, type Editor, type JSONContent } from "@tiptap/core";
import { Document } from "@tiptap/extension-document";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import type { Fragment as ProseMirrorFragment, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Slice } from "@tiptap/pm/model";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from "@tiptap/react";
import {
  createContext,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  collectComposerInlineTokens,
  tokenizeComposerText,
  type CollectComposerInlineTokensOptions,
} from "../composer-inline-tokens.ts";
import { useEnterGuard } from "../hooks/use-enter-guard.ts";
import { cn } from "../lib/cn.ts";
import { ContextChip, ContextChipLabel, type ContextChipState } from "./context-chip.tsx";
import { FileTypeIcon } from "./file-type-icon.tsx";
import { Hint } from "./hint.tsx";
import { Icon, type IconName } from "./icon.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

export interface PromptEditorSelection {
  readonly start: number;
  readonly end: number;
}

export interface ContextChipInfo {
  readonly kind: string;
  readonly contextId: string;
  readonly label: string;
  readonly image: boolean;
}

export interface ContextChipPresentation {
  readonly state?: ContextChipState | undefined;
  readonly icon?: IconName | undefined;
  readonly label?: string | undefined;
  readonly suffix?: string | undefined;
  readonly tooltip?: string | undefined;
  readonly accessibleLabel?: string | undefined;
  readonly onActivate?: (() => void) | undefined;
  readonly popover?: ((close: () => void) => ReactNode) | undefined;
}

export type ContextChipResolver = (info: ContextChipInfo) => ContextChipPresentation | undefined;

export interface PromptEditorChangeMeta {
  readonly fromHistory: boolean;
}

const ContextChipResolverContext = createContext<ContextChipResolver | undefined>(undefined);

export interface PromptEditorHandle {
  focus: () => void;
  focusAt: (start: number, end?: number) => void;
  focusAtEnd: () => void;
  getValue: () => string;
  getSelection: () => PromptEditorSelection;
  setSelection: (start: number, end?: number) => void;
  replaceRange: (start: number, end: number, replacement: string) => void;
  getElement: () => HTMLElement | null;
}

export type PromptEditorLayout = "chat" | "prompt";

export interface PromptEditorProps {
  ref?: Ref<PromptEditorHandle> | undefined;
  value: string;
  onChange: (value: string, meta?: PromptEditorChangeMeta) => void;
  onSelectionChange?: ((selection: PromptEditorSelection, value: string) => void) | undefined;
  onEnter?: ((chord: boolean) => void) | undefined;
  onEscape?: (() => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent) => boolean | void) | undefined;
  onComposing?: ((active: boolean) => void) | undefined;
  onFiles?: ((files: FileList) => void) | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  autoFocus?: boolean | undefined;
  spellCheck?: boolean | undefined;
  layout?: PromptEditorLayout | undefined;
  skills?: ReadonlySet<string> | undefined;
  includeContextReferences?: boolean | undefined;
  renderContextChip?: ContextChipResolver | undefined;
  "aria-label"?: string | undefined;
  "aria-controls"?: string | undefined;
  "aria-activedescendant"?: string | undefined;
  "aria-expanded"?: boolean | undefined;
  "data-session-id"?: string | undefined;
}

function isChipNode(node: ProseMirrorNode): boolean {
  return (
    node.type.name === "composerFile" ||
    node.type.name === "composerSkill" ||
    node.type.name === "composerContext"
  );
}

function inlineNodeTextLength(node: ProseMirrorNode): number {
  if (node.isText) return node.text?.length ?? 0;
  if (node.type.name === "hardBreak") return 1;
  if (isChipNode(node)) return String(node.attrs.source ?? "").length;
  return 0;
}

function serializeInlineNode(node: ProseMirrorNode): string {
  if (node.isText) return node.text ?? "";
  if (node.type.name === "hardBreak") return "\n";
  if (isChipNode(node)) return String(node.attrs.source ?? "");
  return "";
}

function serializeFragment(fragment: ProseMirrorFragment): string {
  const parts: string[] = [];
  fragment.forEach((node) => {
    if (node.isBlock) {
      let line = "";
      node.forEach((child) => {
        line += serializeInlineNode(child);
      });
      parts.push(line);
    } else {
      parts.push(serializeInlineNode(node));
    }
  });
  return parts.join("\n");
}

function serializePromptDoc(doc: ProseMirrorNode): string {
  return serializeFragment(doc.content);
}

/** Converts a ProseMirror document position to a canonical string offset. */
function offsetFromDocPos(doc: ProseMirrorNode, targetPos: number): number {
  let offset = 0;
  let reached = false;
  for (let i = 0; i < doc.childCount; i += 1) {
    const block = doc.child(i);
    if (i > 0) offset += 1;
    let pmPos = 0;
    let blockStart = 0;
    for (let j = 0; j < i; j += 1) {
      blockStart += doc.child(j).nodeSize;
    }
    pmPos = blockStart + 1;
    if (targetPos <= blockStart) return offset;
    if (targetPos <= pmPos) return offset;
    for (let k = 0; k < block.childCount; k += 1) {
      const child = block.child(k);
      const childEnd = pmPos + child.nodeSize;
      const len = inlineNodeTextLength(child);
      if (targetPos <= pmPos) {
        reached = true;
        break;
      }
      if (targetPos < childEnd) {
        if (child.isText) {
          offset += targetPos - pmPos;
        } else {
          offset += len;
        }
        reached = true;
        break;
      }
      offset += len;
      pmPos = childEnd;
    }
    if (reached) return offset;
    const blockEnd = blockStart + block.nodeSize;
    if (targetPos <= blockEnd) return offset;
  }
  return offset;
}

/** Converts a canonical string offset to a valid ProseMirror document position. */
function docPosFromOffset(doc: ProseMirrorNode, targetOffset: number): number {
  const clamped = Math.max(0, Math.floor(Number.isFinite(targetOffset) ? targetOffset : 0));
  let offset = 0;
  let pmBlockStart = 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    const block = doc.child(i);
    if (i > 0) {
      if (clamped <= offset) return pmBlockStart - 1;
      offset += 1;
    }
    let pmPos = pmBlockStart + 1;
    if (clamped <= offset) return pmPos;
    for (let k = 0; k < block.childCount; k += 1) {
      const child = block.child(k);
      const len = inlineNodeTextLength(child);
      const nextOffset = offset + len;
      if (clamped <= nextOffset) {
        if (child.isText) return pmPos + (clamped - offset);
        return clamped === offset ? pmPos : pmPos + child.nodeSize;
      }
      offset = nextOffset;
      pmPos += child.nodeSize;
    }
    if (clamped <= offset) return pmPos;
    pmBlockStart += block.nodeSize;
  }
  return Math.max(1, doc.content.size - 1);
}

function buildLineNodes(line: string, options: CollectComposerInlineTokensOptions): JSONContent[] {
  const segments = tokenizeComposerText(line, options);
  const nodes: JSONContent[] = [];
  for (const segment of segments) {
    if (segment.type === "text") {
      if (segment.text.length > 0) nodes.push({ type: "text", text: segment.text });
      continue;
    }
    if (segment.type === "file") {
      nodes.push({
        type: "composerFile",
        attrs: { path: segment.path, label: segment.label, source: segment.source },
      });
      continue;
    }
    if (segment.type === "skill") {
      nodes.push({
        type: "composerSkill",
        attrs: { name: segment.name, source: segment.source },
      });
      continue;
    }
    nodes.push({
      type: "composerContext",
      attrs: {
        kind: segment.kind,
        contextId: segment.contextId,
        label: segment.label,
        image: segment.image,
        source: segment.source,
        state: "default",
      },
    });
  }
  return nodes;
}

function buildPromptDocContent(
  text: string,
  options: CollectComposerInlineTokensOptions,
): JSONContent {
  const lines = text.split("\n");
  return {
    type: "doc",
    content: lines.map((line) => {
      const inline = buildLineNodes(line, options);
      return inline.length > 0 ? { type: "paragraph", content: inline } : { type: "paragraph" };
    }),
  };
}

function ComposerFileNodeView({ node }: NodeViewProps) {
  const path = String(node.attrs.path ?? "");
  const label = String(node.attrs.label ?? path);
  const source = String(node.attrs.source ?? "");
  return (
    <NodeViewWrapper
      as="span"
      className="visual-prompt-chip-wrapper"
      data-prompt-chip="file"
      data-source={source}
    >
      <ContextChip kind="file" contentEditable={false} spellCheck={false} title={path}>
        <FileTypeIcon path={path} size="inline" />
        <ContextChipLabel>{label}</ContextChipLabel>
      </ContextChip>
    </NodeViewWrapper>
  );
}

function ComposerSkillNodeView({ node }: NodeViewProps) {
  const source = String(node.attrs.source ?? "");
  return (
    <NodeViewWrapper
      as="span"
      className="visual-prompt-chip-wrapper"
      data-prompt-chip="skill"
      data-source={source}
    >
      <ContextChip kind="skill" contentEditable={false} spellCheck={false}>
        <ContextChipLabel>{source}</ContextChipLabel>
      </ContextChip>
    </NodeViewWrapper>
  );
}

function ComposerContextNodeView({ node }: NodeViewProps) {
  const resolver = useContext(ContextChipResolverContext);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const kind = String(node.attrs.kind ?? "context");
  const contextId = String(node.attrs.contextId ?? "");
  const label = String(node.attrs.label ?? "");
  const source = String(node.attrs.source ?? "");
  const image = node.attrs.image === true;
  const rawState: unknown = node.attrs.state;
  const fallbackState: ContextChipState =
    rawState === "unresolved" || rawState === "invalid" ? rawState : "default";
  const presentation = resolver?.({ kind, contextId, label, image });
  const state: ContextChipState = presentation?.state ?? fallbackState;
  const displayLabel = presentation?.label ?? label;
  const suffix = presentation?.suffix;
  const icon =
    presentation?.icon !== undefined ? (
      <Icon name={presentation.icon} size="inline" />
    ) : state === "unresolved" ? (
      <Icon name="unresolved" size="inline" />
    ) : state === "invalid" ? (
      <Icon name="retry" size="inline" />
    ) : image ? (
      <FileTypeIcon path={displayLabel || "image.png"} size="inline" />
    ) : kind === "file" ? (
      <FileTypeIcon path={displayLabel} size="inline" />
    ) : (
      <Icon name="attach" size="inline" />
    );
  const hasPopover = presentation?.popover !== undefined;
  const chip = (
    <ContextChip
      kind="context"
      state={state}
      contentEditable={false}
      spellCheck={false}
      render={hasPopover ? <button type="button" /> : undefined}
      aria-label={presentation?.accessibleLabel}
      onActivate={hasPopover ? undefined : presentation?.onActivate}
      onMouseDown={
        hasPopover || presentation?.onActivate !== undefined
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
            }
          : undefined
      }
    >
      {icon}
      <ContextChipLabel>
        {displayLabel}
        {suffix !== undefined && suffix !== "" ? (
          <span className="visual-context-chip-suffix">{suffix}</span>
        ) : null}
      </ContextChipLabel>
    </ContextChip>
  );
  return (
    <NodeViewWrapper
      as="span"
      className="visual-prompt-chip-wrapper"
      data-prompt-chip="context"
      data-context-id={contextId}
      data-context-kind={kind}
      data-source={source}
    >
      {hasPopover ? (
        <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
          <PopoverTrigger render={chip} />
          <PopoverContent align="start" side="top" className="w-80">
            {presentation.popover(() => setPopoverOpen(false))}
          </PopoverContent>
        </Popover>
      ) : presentation?.tooltip !== undefined && presentation.tooltip !== "" ? (
        <Hint content={presentation.tooltip}>{chip}</Hint>
      ) : (
        chip
      )}
    </NodeViewWrapper>
  );
}

const ComposerFileNode = Node.create({
  name: "composerFile",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      path: { default: "" },
      label: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [
      {
        tag: "span[data-composer-file]",
        getAttrs: (element) => {
          if (!(element instanceof HTMLElement)) return false;
          return {
            path: element.dataset.path ?? "",
            label: element.dataset.label ?? "",
            source: element.dataset.source ?? "",
          };
        },
      },
    ];
  },
  renderHTML({ node }) {
    return [
      "span",
      {
        "data-composer-file": "",
        "data-path": String(node.attrs.path ?? ""),
        "data-label": String(node.attrs.label ?? ""),
        "data-source": String(node.attrs.source ?? ""),
      },
      String(node.attrs.label ?? ""),
    ];
  },
  renderText({ node }) {
    return String(node.attrs.source ?? "");
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerFileNodeView);
  },
});

const ComposerSkillNode = Node.create({
  name: "composerSkill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      name: { default: "" },
      source: { default: "" },
    };
  },
  parseHTML() {
    return [
      {
        tag: "span[data-composer-skill]",
        getAttrs: (element) => {
          if (!(element instanceof HTMLElement)) return false;
          return {
            name: element.dataset.name ?? "",
            source: element.dataset.source ?? "",
          };
        },
      },
    ];
  },
  renderHTML({ node }) {
    return [
      "span",
      {
        "data-composer-skill": "",
        "data-name": String(node.attrs.name ?? ""),
        "data-source": String(node.attrs.source ?? ""),
      },
      String(node.attrs.source ?? ""),
    ];
  },
  renderText({ node }) {
    return String(node.attrs.source ?? "");
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerSkillNodeView);
  },
});

const ComposerContextNode = Node.create({
  name: "composerContext",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "context" },
      contextId: { default: "" },
      label: { default: "" },
      image: { default: false },
      source: { default: "" },
      state: { default: "default" },
    };
  },
  parseHTML() {
    return [
      {
        tag: "span[data-composer-context]",
        getAttrs: (element) => {
          if (!(element instanceof HTMLElement)) return false;
          return {
            kind: element.dataset.kind ?? "context",
            contextId: element.dataset.contextId ?? "",
            label: element.dataset.label ?? "",
            image: element.dataset.image === "true",
            source: element.dataset.source ?? "",
            state: element.dataset.state ?? "default",
          };
        },
      },
    ];
  },
  renderHTML({ node }) {
    return [
      "span",
      {
        "data-composer-context": "",
        "data-kind": String(node.attrs.kind ?? "context"),
        "data-context-id": String(node.attrs.contextId ?? ""),
        "data-label": String(node.attrs.label ?? ""),
        "data-image": node.attrs.image === true ? "true" : "false",
        "data-source": String(node.attrs.source ?? ""),
        "data-state": String(node.attrs.state ?? "default"),
      },
      String(node.attrs.label ?? ""),
    ];
  },
  renderText({ node }) {
    return String(node.attrs.source ?? "");
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerContextNodeView);
  },
});

const TOKENIZE_META = "promptEditorSkipTokenize";
const AUTO_TOKENIZE_KEY = new PluginKey("promptEditorAutoTokenize");

interface LineSpan {
  readonly pmFrom: number;
  readonly pmTo: number;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly isChip: boolean;
}

function findTextRange(
  spans: readonly LineSpan[],
  tokenStart: number,
  tokenEnd: number,
): { from: number; to: number } | null {
  let from: number | undefined;
  let to: number | undefined;
  for (const span of spans) {
    if (span.lineEnd <= tokenStart) continue;
    if (span.lineStart >= tokenEnd) break;
    if (span.isChip) return null;
    if (from === undefined) {
      from = span.pmFrom + (tokenStart - span.lineStart);
    }
    if (tokenEnd <= span.lineEnd) {
      to = span.pmFrom + (tokenEnd - span.lineStart);
      break;
    }
  }
  return from !== undefined && to !== undefined && from < to ? { from, to } : null;
}

function findTextTokenReplacements(
  doc: ProseMirrorNode,
  options: CollectComposerInlineTokensOptions,
  activeCaretPos?: number,
): Array<{ from: number; to: number; node: ProseMirrorNode }> {
  const schema = doc.type.schema;
  const replacements: Array<{ from: number; to: number; node: ProseMirrorNode }> = [];
  const baseOptions: CollectComposerInlineTokensOptions = {
    skills: options.skills,
    includeContextReferences: options.includeContextReferences,
    excludeTrailingSkill: false,
  };

  doc.forEach((block, blockOffset) => {
    if (!block.isBlock) return;
    let pos = blockOffset + 1;
    let linePmStart = pos;
    let lineText = "";
    let spans: LineSpan[] = [];

    const flushLine = (linePmEnd: number) => {
      if (spans.length === 0 || lineText.length === 0) {
        lineText = "";
        spans = [];
        return;
      }
      let caretLineOffset: number | undefined;
      if (
        activeCaretPos !== undefined &&
        activeCaretPos >= linePmStart &&
        activeCaretPos <= linePmEnd
      ) {
        for (const span of spans) {
          if (activeCaretPos <= span.pmFrom) {
            caretLineOffset = span.lineStart;
            break;
          }
          if (activeCaretPos < span.pmTo) {
            caretLineOffset = span.isChip
              ? span.lineEnd
              : span.lineStart + (activeCaretPos - span.pmFrom);
            break;
          }
        }
        if (caretLineOffset === undefined) {
          caretLineOffset = lineText.length;
        }
      }

      const tokens = collectComposerInlineTokens(lineText, baseOptions);
      for (const token of tokens) {
        if (
          token.type === "skill" &&
          caretLineOffset !== undefined &&
          (caretLineOffset === token.end ||
            (caretLineOffset === token.end + 1 && lineText[token.end] === ":"))
        ) {
          continue;
        }
        const range = findTextRange(spans, token.start, token.end);
        if (range === null) continue;
        if (token.type === "file") {
          const type = schema.nodes.composerFile;
          if (type === undefined) continue;
          replacements.push({
            from: range.from,
            to: range.to,
            node: type.create({ path: token.path, label: token.label, source: token.source }),
          });
        } else if (token.type === "skill") {
          const type = schema.nodes.composerSkill;
          if (type === undefined) continue;
          replacements.push({
            from: range.from,
            to: range.to,
            node: type.create({ name: token.name, source: token.source }),
          });
        } else {
          const type = schema.nodes.composerContext;
          if (type === undefined) continue;
          replacements.push({
            from: range.from,
            to: range.to,
            node: type.create({
              kind: token.kind,
              contextId: token.contextId,
              label: token.label,
              image: token.image,
              source: token.source,
              state: "default",
            }),
          });
        }
      }

      lineText = "";
      spans = [];
    };

    block.forEach((child) => {
      if (child.type.name === "hardBreak") {
        flushLine(pos);
        pos += child.nodeSize;
        linePmStart = pos;
        return;
      }
      const serialized = serializeInlineNode(child);
      const lineStart = lineText.length;
      lineText += serialized;
      spans.push({
        pmFrom: pos,
        pmTo: pos + child.nodeSize,
        lineStart,
        lineEnd: lineText.length,
        isChip: isChipNode(child),
      });
      pos += child.nodeSize;
    });
    flushLine(pos);
  });

  return replacements;
}

function tokenOptionsKey(
  skills: ReadonlySet<string> | undefined,
  includeContextReferences: boolean,
): string {
  const skillList = skills === undefined ? "" : Array.from(skills).sort().join("\0");
  return `${includeContextReferences ? "1" : "0"}:${skillList}`;
}

function buildReconciledDoc(
  doc: ProseMirrorNode,
  options: CollectComposerInlineTokensOptions,
): ProseMirrorNode {
  const paragraphs: JSONContent[] = [];
  doc.forEach((block) => {
    const inline: JSONContent[] = [];
    let lineText = "";
    const flushLine = () => {
      if (lineText.length > 0) {
        inline.push(...buildLineNodes(lineText, options));
        lineText = "";
      }
    };
    block.forEach((child) => {
      if (child.type.name === "hardBreak") {
        flushLine();
        inline.push({ type: "hardBreak" });
      } else {
        lineText += serializeInlineNode(child);
      }
    });
    flushLine();
    paragraphs.push(
      inline.length > 0 ? { type: "paragraph", content: inline } : { type: "paragraph" },
    );
  });
  return doc.type.schema.nodeFromJSON({ type: "doc", content: paragraphs });
}

function applyTextTokenReplacements(
  view: EditorView,
  options: CollectComposerInlineTokensOptions,
): boolean {
  const replacements = findTextTokenReplacements(view.state.doc, options);
  if (replacements.length === 0) return false;
  const { from, to } = view.state.selection;
  const startOffset = offsetFromDocPos(view.state.doc, from);
  const endOffset = offsetFromDocPos(view.state.doc, to);
  const tr = view.state.tr.setMeta(TOKENIZE_META, true).setMeta("addToHistory", false);
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const entry = replacements[i];
    if (entry === undefined) continue;
    tr.replaceWith(entry.from, entry.to, entry.node);
  }
  if (!tr.docChanged) return false;
  const nextFrom = docPosFromOffset(tr.doc, startOffset);
  const nextTo = docPosFromOffset(tr.doc, endOffset);
  tr.setSelection(
    TextSelection.create(tr.doc, Math.min(nextFrom, nextTo), Math.max(nextFrom, nextTo)),
  );
  view.dispatch(tr);
  return true;
}

function reconcilePromptDoc(
  view: EditorView,
  options: CollectComposerInlineTokensOptions,
): boolean {
  const nextDoc = buildReconciledDoc(view.state.doc, options);
  if (nextDoc.eq(view.state.doc)) return false;
  const { from, to } = view.state.selection;
  const startOffset = offsetFromDocPos(view.state.doc, from);
  const endOffset = offsetFromDocPos(view.state.doc, to);
  const tr = view.state.tr
    .replaceWith(0, view.state.doc.content.size, nextDoc.content)
    .setMeta(TOKENIZE_META, true)
    .setMeta("addToHistory", false);
  const nextFrom = docPosFromOffset(tr.doc, startOffset);
  const nextTo = docPosFromOffset(tr.doc, endOffset);
  tr.setSelection(
    TextSelection.create(tr.doc, Math.min(nextFrom, nextTo), Math.max(nextFrom, nextTo)),
  );
  view.dispatch(tr);
  return true;
}

interface PlainTextStorage {
  tokenOptions: CollectComposerInlineTokensOptions;
  composing: boolean;
  onChange: (value: string, meta?: PromptEditorChangeMeta) => void;
  onSelectionChange: ((selection: PromptEditorSelection, value: string) => void) | undefined;
  onEnter: ((chord: boolean) => void) | undefined;
  onEscape: (() => void) | undefined;
  onKeyDown: ((event: KeyboardEvent) => boolean | void) | undefined;
  onComposing: ((active: boolean) => void) | undefined;
  onFiles: ((files: FileList) => void) | undefined;
  guard: ReturnType<typeof useEnterGuard> | undefined;
}

declare module "@tiptap/core" {
  interface Storage {
    plainTextBehavior: PlainTextStorage;
  }
}

function syncPlainTextStorage(editor: Editor, patch: Omit<PlainTextStorage, "composing">): void {
  Object.assign(editor.storage.plainTextBehavior, patch);
}

const PlainTextBehaviorExtension = Extension.create<Record<string, never>, PlainTextStorage>({
  name: "plainTextBehavior",
  // Higher than Tiptap's default keymap (100) so Enter submits instead of splitting blocks.
  priority: 1000,
  addStorage() {
    return {
      tokenOptions: {},
      composing: false,
      onChange: () => {},
      onSelectionChange: undefined,
      onEnter: undefined,
      onEscape: undefined,
      onKeyDown: undefined,
      onComposing: undefined,
      onFiles: undefined,
      guard: undefined,
    };
  },
  addProseMirrorPlugins() {
    return [makePlainTextBehaviorPlugin(this.storage)];
  },
});

function makePlainTextBehaviorPlugin(storage: PlainTextStorage) {
  const insertPlainText = (view: EditorView, text: string) => {
    const normalized = text.replace(/\r\n?/g, "\n");
    const docJson = buildPromptDocContent(normalized, storage.tokenOptions);
    const docNode = view.state.schema.nodeFromJSON(docJson);
    const slice = new Slice(docNode.content, 1, 1);
    const tr = view.state.tr.replaceSelection(slice).setMeta(TOKENIZE_META, true).scrollIntoView();
    view.dispatch(tr);
  };

  return new Plugin({
    key: AUTO_TOKENIZE_KEY,
    props: {
      clipboardTextSerializer(slice) {
        return serializeFragment(slice.content);
      },
      handleDOMEvents: {
        compositionstart() {
          storage.composing = true;
          storage.onComposing?.(true);
          storage.guard?.start();
          return false;
        },
        compositionend(view) {
          storage.composing = false;
          storage.onComposing?.(false);
          storage.guard?.end();
          // Defer past ProseMirror's leaveComposition microtask flush so both pending DOM
          // mutations and already-parsed composition text are scanned without clobbering either.
          queueMicrotask(() => {
            queueMicrotask(() => {
              if (view.isDestroyed || storage.composing) return;
              applyTextTokenReplacements(view, storage.tokenOptions);
            });
          });
          return false;
        },
        // Run before ProseMirror's keydown wrapper, which suppresses props.handleKeyDown during
        // composition and would skip guard.consume() for Chrome/Firefox IME-confirming Enter.
        keydown(_view, event) {
          if (!(event instanceof KeyboardEvent)) return false;
          if (storage.onKeyDown?.(event) === true) {
            return true;
          }
          if (event.key === "Escape") {
            if (storage.onEscape !== undefined) {
              event.preventDefault();
              storage.onEscape();
            }
            // Return true so ProseMirror skips captureKeyDown, which unconditionally
            // calls preventDefault() on Escape (keyCode 27) and breaks form/dialog listeners.
            return true;
          }
          if (event.key !== "Enter") {
            storage.guard?.noteKey(event.key);
            return false;
          }
          const isComposing =
            storage.guard?.isComposition({
              key: event.key,
              nativeEvent: { isComposing: event.isComposing },
            }) ?? event.isComposing;
          if (isComposing) {
            storage.guard?.consume();
            event.preventDefault();
            return true;
          }
          if (event.shiftKey) {
            // Plain-text newline: let HardBreak insert a break so serialization stays line-based.
            return false;
          }
          if (storage.onEnter !== undefined) {
            event.preventDefault();
            storage.onEnter(event.metaKey || event.ctrlKey);
            return true;
          }
          return false;
        },
      },
      handlePaste(view, event) {
        const files = event.clipboardData?.files;
        if (files !== undefined && files.length > 0 && storage.onFiles !== undefined) {
          event.preventDefault();
          storage.onFiles(files);
          return true;
        }
        const plainText = event.clipboardData?.getData("text/plain");
        if (plainText !== undefined && plainText.length > 0) {
          event.preventDefault();
          insertPlainText(view, plainText);
          return true;
        }
        return false;
      },
      handleDrop(_view, event) {
        const files = event.dataTransfer?.files;
        if (files !== undefined && files.length > 0 && storage.onFiles !== undefined) {
          event.preventDefault();
          storage.onFiles(files);
          return true;
        }
        return false;
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      if (storage.composing) return null;
      const shouldScan = transactions.some(
        (tr) => tr.docChanged && !isHistoryTransaction(tr) && tr.getMeta(TOKENIZE_META) !== true,
      );
      if (!shouldScan) return null;
      const activeCaretPos = newState.selection.empty ? newState.selection.from : undefined;
      const replacements = findTextTokenReplacements(
        newState.doc,
        storage.tokenOptions,
        activeCaretPos,
      );
      if (replacements.length === 0) return null;
      // Merged with the triggering edit so one Undo reverts both and Redo restores the chip.
      const tr = newState.tr.setMeta(TOKENIZE_META, true);
      for (let i = replacements.length - 1; i >= 0; i -= 1) {
        const entry = replacements[i];
        if (entry === undefined) continue;
        tr.replaceWith(entry.from, entry.to, entry.node);
      }
      return tr.docChanged ? tr : null;
    },
  });
}

/**
 * Plain-text composer editor built on minimal Tiptap v3 nodes with atomic inline chips.
 * Explicitly excludes Markdown blocks, marks, and input rules so syntax like `# heading`,
 * `---`, triple backticks, and `**bold**` remains literal plain text.
 */
export function PromptEditor({
  ref,
  value,
  onChange,
  onSelectionChange,
  onEnter,
  onEscape,
  onKeyDown,
  onComposing,
  onFiles,
  placeholder,
  disabled = false,
  autoFocus = false,
  spellCheck = false,
  layout = "chat",
  skills,
  includeContextReferences = false,
  renderContextChip,
  "aria-label": ariaLabel,
  "aria-controls": ariaControls,
  "aria-activedescendant": ariaActiveDescendant,
  "aria-expanded": ariaExpanded,
  "data-session-id": sessionId,
}: PromptEditorProps) {
  const guard = useEnterGuard();
  const lastEmittedRef = useRef(value);
  const tokenKey = tokenOptionsKey(skills, includeContextReferences);
  const prevTokenKeyRef = useRef(tokenKey);
  const [initialContent] = useState(() =>
    buildPromptDocContent(value, { skills, includeContextReferences }),
  );
  const editor = useEditor({
    extensions: [
      PlainTextBehaviorExtension,
      Document,
      Paragraph,
      Text,
      HardBreak,
      UndoRedo,
      ComposerFileNode,
      ComposerSkillNode,
      ComposerContextNode,
      Placeholder.configure({
        placeholder: placeholder ?? "",
      }),
    ],
    content: initialContent,
    editable: !disabled,
    autofocus: autoFocus ? "end" : false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        ...(ariaLabel === undefined ? {} : { "aria-label": ariaLabel }),
        ...(ariaControls === undefined ? {} : { "aria-controls": ariaControls }),
        ...(ariaActiveDescendant === undefined
          ? {}
          : { "aria-activedescendant": ariaActiveDescendant }),
        ...(ariaExpanded === undefined ? {} : { "aria-expanded": String(ariaExpanded) }),
        ...(placeholder === undefined ? {} : { "aria-placeholder": placeholder }),
        ...(sessionId === undefined ? {} : { "data-session-id": sessionId }),
        ...(disabled ? { "aria-disabled": "true" } : {}),
        "data-slot": "prompt-editor",
        "data-layout": layout,
        spellcheck: String(spellCheck),
        class: cn(
          "visual-prompt-editor",
          layout === "prompt" ? "visual-prompt-editor-prompt" : "visual-prompt-editor-chat",
        ),
      },
    },
    onUpdate({ editor: activeEditor, transaction }) {
      const nextValue = serializePromptDoc(activeEditor.state.doc);
      if (nextValue === lastEmittedRef.current) return;
      lastEmittedRef.current = nextValue;
      activeEditor.storage.plainTextBehavior.onChange(nextValue, {
        fromHistory: isHistoryTransaction(transaction),
      });
    },
    onSelectionUpdate({ editor: activeEditor }) {
      const listener = activeEditor.storage.plainTextBehavior.onSelectionChange;
      if (listener === undefined) return;
      const { from, to } = activeEditor.state.selection;
      const doc = activeEditor.state.doc;
      listener(
        { start: offsetFromDocPos(doc, from), end: offsetFromDocPos(doc, to) },
        serializePromptDoc(doc),
      );
    },
  });

  useLayoutEffect(() => {
    if (editor === null) return;
    syncPlainTextStorage(editor, {
      tokenOptions: { skills, includeContextReferences },
      onChange,
      onSelectionChange,
      onEnter,
      onEscape,
      onKeyDown,
      onComposing,
      onFiles,
      guard,
    });
  }, [
    editor,
    skills,
    includeContextReferences,
    onChange,
    onSelectionChange,
    onEnter,
    onEscape,
    onKeyDown,
    onComposing,
    onFiles,
    guard,
  ]);

  useEffect(() => {
    if (editor === null) return;
    editor.setEditable(!disabled, false);
    const el = editor.view.dom;
    if (disabled) el.setAttribute("aria-disabled", "true");
    else el.removeAttribute("aria-disabled");
  }, [editor, disabled]);

  useEffect(() => {
    if (editor === null) return;
    const el = editor.view.dom;
    for (const [name, attributeValue] of [
      ["aria-controls", ariaControls],
      ["aria-activedescendant", ariaActiveDescendant],
      ["aria-expanded", ariaExpanded === undefined ? undefined : String(ariaExpanded)],
    ] as const) {
      if (attributeValue === undefined) el.removeAttribute(name);
      else el.setAttribute(name, attributeValue);
    }
  }, [editor, ariaControls, ariaActiveDescendant, ariaExpanded]);

  useEffect(() => {
    if (editor === null) return;
    if (value === lastEmittedRef.current) return;
    const current = serializePromptDoc(editor.state.doc);
    if (value === current) {
      lastEmittedRef.current = value;
      return;
    }
    lastEmittedRef.current = value;
    const nextDoc = editor.state.schema.nodeFromJSON(
      buildPromptDocContent(value, editor.storage.plainTextBehavior.tokenOptions),
    );
    const tr = editor.state.tr
      .replaceWith(0, editor.state.doc.content.size, nextDoc.content)
      .setMeta(TOKENIZE_META, true)
      .setMeta("addToHistory", false);
    const endPos = Math.max(1, tr.doc.content.size - 1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(endPos), -1));
    editor.view.dispatch(tr);
  }, [editor, value]);

  useEffect(() => {
    if (editor === null) return;
    if (tokenKey === prevTokenKeyRef.current) return;
    prevTokenKeyRef.current = tokenKey;
    if (editor.storage.plainTextBehavior.composing) return;
    reconcilePromptDoc(editor.view, { skills, includeContextReferences });
  }, [editor, tokenKey, skills, includeContextReferences]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        editor?.view.focus();
      },
      focusAt: (start: number, end = start) => {
        if (editor === null) return;
        const from = docPosFromOffset(editor.state.doc, start);
        const to = docPosFromOffset(editor.state.doc, end);
        const tr = editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, Math.min(from, to), Math.max(from, to)),
        );
        editor.view.dispatch(tr);
        editor.view.focus();
      },
      focusAtEnd: () => {
        if (editor === null) return;
        const endPos = Math.max(1, editor.state.doc.content.size - 1);
        const tr = editor.state.tr.setSelection(
          TextSelection.near(editor.state.doc.resolve(endPos), -1),
        );
        editor.view.dispatch(tr);
        editor.view.focus();
      },
      getValue: () => (editor === null ? value : serializePromptDoc(editor.state.doc)),
      getSelection: () => {
        if (editor === null) return { start: 0, end: 0 };
        const { from, to } = editor.state.selection;
        return {
          start: offsetFromDocPos(editor.state.doc, from),
          end: offsetFromDocPos(editor.state.doc, to),
        };
      },
      setSelection: (start: number, end = start) => {
        if (editor === null) return;
        const from = docPosFromOffset(editor.state.doc, start);
        const to = docPosFromOffset(editor.state.doc, end);
        editor.view.dispatch(
          editor.state.tr.setSelection(
            TextSelection.create(editor.state.doc, Math.min(from, to), Math.max(from, to)),
          ),
        );
      },
      replaceRange: (start: number, end: number, replacement: string) => {
        if (editor === null) return;
        const doc = editor.state.doc;
        const from = docPosFromOffset(doc, start);
        const to = docPosFromOffset(doc, end);
        const normalized = replacement.replace(/\r\n?/g, "\n");
        const replacementDoc = editor.state.schema.nodeFromJSON(
          buildPromptDocContent(normalized, editor.storage.plainTextBehavior.tokenOptions),
        );
        const slice = new Slice(replacementDoc.content, 1, 1);
        // Close the prior group first so inserting a chip is its own undo step, and close again
        // after so an immediate Backspace never merges with the insertion and wipes both on Undo.
        editor.view.dispatch(closeHistory(editor.state.tr));
        const tr = editor.state.tr
          .replaceRange(Math.min(from, to), Math.max(from, to), slice)
          .setMeta(TOKENIZE_META, true)
          .scrollIntoView();
        editor.view.dispatch(tr);
        editor.view.dispatch(closeHistory(editor.state.tr));
      },
      getElement: () => (editor === null ? null : editor.view.dom),
    }),
    [editor, value],
  );

  return (
    <ContextChipResolverContext value={renderContextChip}>
      <EditorContent editor={editor} />
    </ContextChipResolverContext>
  );
}

import type { CorralClient } from "@corral/client/corral-client";
import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import type { FileSearchEntry, FileSearchScope } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { searchCommands, searchSkills } from "./composer-command-search.ts";
import { serializeComposerFileLink } from "./composer-inline-tokens.ts";
import {
  detectComposerTrigger,
  isTriggerAtPromptStart,
  type ComposerTrigger,
  type ComposerTriggerKind,
} from "./composer-trigger.ts";
import { useServerFeatures } from "./hooks/use-server-features.ts";
import {
  ComposerAutocomplete,
  FileTypeIcon,
  Icon,
  composerAutocompleteOptionId,
  type ComposerAutocompleteAnchor,
  type ComposerAutocompleteMenuItem,
  type PromptEditorHandle,
  type PromptEditorSelection,
} from "./ui/index.ts";

export const FILE_SEARCH_FEATURE = "files.search.v1";
export const FILE_AUTOCOMPLETE_DEBOUNCE_MS = 120;

const FILE_SEARCH_LIMIT = 50;

export interface ComposerAutocompleteSource {
  /** Optional predicate to gate the trigger against the full prompt text and position. */
  isActive?(text: string, trigger: ComposerTrigger): boolean;
  /** Optional synchronous matcher for local in-memory catalogs (no debounce flash). */
  match?(query: string): readonly ComposerAutocompleteMenuItem[];
  search?(query: string, signal: AbortSignal): Promise<readonly ComposerAutocompleteMenuItem[]>;
  accept(
    item: ComposerAutocompleteMenuItem,
    trigger: ComposerTrigger,
    editor: PromptEditorHandle,
  ): void;
}

export type ComposerAutocompleteSources = Partial<
  Record<ComposerTriggerKind, ComposerAutocompleteSource>
>;

interface ActiveCompletion {
  readonly trigger: ComposerTrigger;
  readonly entries: readonly ComposerAutocompleteMenuItem[];
  readonly activeIndex: number;
  readonly anchor: ComposerAutocompleteAnchor;
}

export interface ComposerAutocompleteController {
  readonly menu: ReactNode;
  readonly open: boolean;
  readonly listId: string;
  readonly activeDescendantId: string | undefined;
  readonly onSelectionChange: (selection: PromptEditorSelection, text: string) => void;
  readonly onComposing: (active: boolean) => void;
  readonly onKeyDown: (event: KeyboardEvent) => boolean | void;
}

function sameTrigger(left: ComposerTrigger, right: ComposerTrigger): boolean {
  return (
    left.kind === right.kind &&
    left.query === right.query &&
    left.rangeStart === right.rangeStart &&
    left.rangeEnd === right.rangeEnd
  );
}

function createAnchor(element: HTMLElement): ComposerAutocompleteAnchor {
  return {
    contextElement: element,
    getBoundingClientRect: () => {
      const selection = window.getSelection();
      if (selection !== null && selection.rangeCount > 0 && selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        if (element.contains(range.startContainer)) {
          const rect = range.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0) return rect;
        }
      }
      return element.getBoundingClientRect();
    },
  };
}

function listLabelForTrigger(kind: ComposerTriggerKind): string {
  if (kind === "slash-command") return "Commands";
  if (kind === "skill") return "Skills";
  return "Files";
}

function commandMenuItem(command: AgentCommandItem): ComposerAutocompleteMenuItem {
  const hint = command.argumentHint?.trim();
  const description = command.description?.trim();
  return {
    key: command.name,
    label: `/${command.name}`,
    ...(hint === undefined || hint === "" ? {} : { hint }),
    ...(description === undefined || description === "" ? {} : { description }),
  };
}

function skillMenuItem(skill: AgentSkillItem): ComposerAutocompleteMenuItem {
  const displayName = skill.displayName?.trim();
  const distinctDisplay =
    displayName !== undefined &&
    displayName !== "" &&
    displayName !== skill.name &&
    displayName !== `$${skill.name}`
      ? displayName
      : undefined;
  const description = skill.description?.trim();
  return {
    key: skill.name,
    label: `$${skill.name}`,
    ...(distinctDisplay === undefined ? {} : { hint: distinctDisplay }),
    ...(description === undefined || description === "" ? {} : { description }),
    ...(skill.scope === undefined ? {} : { meta: skill.scope }),
    leading: <Icon name="skill" size="chrome" />,
  };
}

function fileMenuItem(entry: FileSearchEntry): ComposerAutocompleteMenuItem {
  const separator = entry.path.lastIndexOf("/");
  const description = separator > 0 ? entry.path.slice(0, separator) : undefined;
  return {
    key: entry.path,
    label: entry.name,
    ...(description === undefined ? {} : { description }),
    leading: <FileTypeIcon path={entry.path} />,
  };
}

export function useComposerAutocomplete({
  editorRef,
  sources,
  enabled = true,
  resetKey = "",
}: {
  editorRef: RefObject<PromptEditorHandle | null>;
  sources: ComposerAutocompleteSources;
  enabled?: boolean | undefined;
  resetKey?: string | undefined;
}): ComposerAutocompleteController {
  const listId = useId();
  const [active, setActive] = useState<ActiveCompletion | null>(null);
  const activeRef = useRef<ActiveCompletion | null>(null);
  const sourcesRef = useRef(sources);
  const enabledRef = useRef(enabled);
  const composingRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const requestRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const dismissedRef = useRef<{
    readonly text: string;
    readonly rangeStart: number;
    readonly rangeEnd: number;
  } | null>(null);

  useLayoutEffect(() => {
    sourcesRef.current = sources;
    enabledRef.current = enabled;
  }, [sources, enabled]);

  const setActiveCompletion = useCallback((next: ActiveCompletion | null) => {
    activeRef.current = next;
    setActive(next);
  }, []);

  const cancelPending = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestRef.current += 1;
  }, []);

  const close = useCallback(() => {
    cancelPending();
    if (activeRef.current !== null) setActiveCompletion(null);
  }, [cancelPending, setActiveCompletion]);

  const startSearch = useCallback(
    (
      source: ComposerAutocompleteSource,
      trigger: ComposerTrigger,
      anchor: ComposerAutocompleteAnchor,
    ) => {
      cancelPending();
      const previous = activeRef.current;
      const retained = previous !== null && previous.trigger.kind === trigger.kind;
      setActiveCompletion({
        trigger,
        entries: retained ? previous.entries : [],
        activeIndex: 0,
        anchor,
      });
      const requestId = ++requestRef.current;
      const controller = new AbortController();
      controllerRef.current = controller;
      if (source.search === undefined) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        void source.search?.(trigger.query, controller.signal).then(
          (entries) => {
            if (controller.signal.aborted || requestId !== requestRef.current) return;
            const current = activeRef.current;
            if (current === null || !sameTrigger(current.trigger, trigger)) return;
            if (entries.length === 0) {
              setActiveCompletion(null);
              return;
            }
            setActiveCompletion({ ...current, entries, activeIndex: 0 });
          },
          () => {
            if (controller.signal.aborted || requestId !== requestRef.current) return;
            if (activeRef.current !== null) setActiveCompletion(null);
          },
        );
      }, FILE_AUTOCOMPLETE_DEBOUNCE_MS);
    },
    [cancelPending, setActiveCompletion],
  );

  const evaluate = useCallback(
    (
      selection: PromptEditorSelection,
      text: string,
      options?: { readonly refreshLocal?: boolean },
    ) => {
      if (composingRef.current) return;
      if (!enabledRef.current) {
        if (activeRef.current !== null) close();
        return;
      }
      if (selection.start !== selection.end) {
        if (activeRef.current !== null) close();
        return;
      }
      const trigger = detectComposerTrigger(text, selection.start);
      const source = trigger === null ? undefined : sourcesRef.current[trigger.kind];
      if (
        trigger === null ||
        source === undefined ||
        (source.isActive !== undefined && !source.isActive(text, trigger))
      ) {
        dismissedRef.current = null;
        if (activeRef.current !== null) close();
        return;
      }
      const dismissed = dismissedRef.current;
      if (dismissed !== null) {
        if (
          dismissed.text === text &&
          dismissed.rangeStart === trigger.rangeStart &&
          dismissed.rangeEnd === trigger.rangeEnd
        ) {
          return;
        }
        dismissedRef.current = null;
      }
      const current = activeRef.current;
      const same = current !== null && sameTrigger(current.trigger, trigger);
      if (source.match !== undefined) {
        if (same && options?.refreshLocal !== true) return;
        cancelPending();
        const entries = source.match(trigger.query);
        if (entries.length === 0) {
          if (current !== null) setActiveCompletion(null);
          return;
        }
        const element = editorRef.current?.getElement() ?? null;
        if (element === null) return;
        setActiveCompletion({
          trigger,
          entries,
          activeIndex: same ? Math.min(current.activeIndex, entries.length - 1) : 0,
          anchor: same ? current.anchor : createAnchor(element),
        });
        return;
      }
      if (same) return;
      const element = editorRef.current?.getElement() ?? null;
      if (element === null) return;
      startSearch(source, trigger, createAnchor(element));
    },
    [cancelPending, close, editorRef, setActiveCompletion, startSearch],
  );

  const dismiss = useCallback(
    (current: ActiveCompletion) => {
      const text = editorRef.current?.getValue() ?? "";
      dismissedRef.current = {
        text,
        rangeStart: current.trigger.rangeStart,
        rangeEnd: current.trigger.rangeEnd,
      };
      close();
    },
    [close, editorRef],
  );

  const onSelectionChange = useCallback(
    (selection: PromptEditorSelection, text: string) => {
      evaluate(selection, text);
    },
    [evaluate],
  );

  const onComposing = useCallback(
    (composing: boolean) => {
      composingRef.current = composing;
      if (composing) {
        close();
        return;
      }
      // Let ProseMirror flush the composition's DOM and transaction before reading the caret.
      window.setTimeout(() => {
        if (composingRef.current) return;
        const editor = editorRef.current;
        if (editor === null) return;
        evaluate(editor.getSelection(), editor.getValue());
      }, 0);
    },
    [close, editorRef, evaluate],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.isComposing || composingRef.current) return undefined;
      const current = activeRef.current;
      if (current === null) return undefined;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss(current);
        return true;
      }
      if (current.entries.length === 0) {
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        return undefined;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return undefined;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const count = current.entries.length;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setActiveCompletion({
          ...current,
          activeIndex: (current.activeIndex + delta + count) % count,
        });
        return true;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        const entry = current.entries[current.activeIndex] ?? current.entries[0];
        if (entry === undefined) return undefined;
        event.preventDefault();
        event.stopPropagation();
        const source = sourcesRef.current[current.trigger.kind];
        const editor = editorRef.current;
        const trigger = current.trigger;
        close();
        if (source !== undefined && editor !== null) source.accept(entry, trigger, editor);
        return true;
      }
      return undefined;
    },
    [close, dismiss, editorRef, setActiveCompletion],
  );

  const lastResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    close();
    dismissedRef.current = null;
  }, [close, resetKey]);

  useEffect(() => {
    if (!enabled) {
      close();
      return;
    }
    const current = activeRef.current;
    if (current !== null && sources[current.trigger.kind] === undefined) {
      close();
      return;
    }
    const editor = editorRef.current;
    if (editor === null) return;
    const element = editor.getElement();
    if (current === null && (element === null || document.activeElement !== element)) return;
    evaluate(editor.getSelection(), editor.getValue(), { refreshLocal: true });
  }, [close, editorRef, enabled, evaluate, sources]);

  const menuOpen = active !== null && active.entries.length > 0;
  const menu =
    active !== null && active.entries.length > 0 ? (
      <ComposerAutocomplete
        listId={listId}
        open
        anchor={active.anchor}
        items={active.entries}
        activeIndex={active.activeIndex}
        listLabel={listLabelForTrigger(active.trigger.kind)}
        onActiveIndexChange={(index) => {
          const current = activeRef.current;
          if (current === null || current.activeIndex === index) return;
          setActiveCompletion({ ...current, activeIndex: index });
        }}
        onSelect={(item) => {
          const current = activeRef.current;
          if (current === null) return;
          const source = sourcesRef.current[current.trigger.kind];
          const editor = editorRef.current;
          const trigger = current.trigger;
          close();
          if (source !== undefined && editor !== null) source.accept(item, trigger, editor);
        }}
        onDismiss={() => {
          const current = activeRef.current;
          if (current !== null) dismiss(current);
        }}
      />
    ) : null;

  return {
    menu,
    open: menuOpen,
    listId,
    activeDescendantId:
      menuOpen && active !== null
        ? composerAutocompleteOptionId(listId, active.activeIndex)
        : undefined,
    onSelectionChange,
    onComposing,
    onKeyDown,
  };
}

export function useFileAutocomplete({
  client,
  scope,
  editorRef,
}: {
  client: CorralClient | undefined;
  scope: FileSearchScope | null;
  editorRef: RefObject<PromptEditorHandle | null>;
}): ComposerAutocompleteController {
  return useComposerCatalogAutocomplete({
    client,
    fileScope: scope,
    editorRef,
  });
}

export function useComposerCatalogAutocomplete({
  client,
  fileScope,
  editorRef,
  commands,
  skills,
  slashCommandsEnabled = false,
  skillsEnabled = false,
  catalogResetKey = "",
}: {
  client: CorralClient | undefined;
  fileScope: FileSearchScope | null;
  editorRef: RefObject<PromptEditorHandle | null>;
  commands?: readonly AgentCommandItem[] | undefined;
  skills?: readonly AgentSkillItem[] | undefined;
  slashCommandsEnabled?: boolean | undefined;
  skillsEnabled?: boolean | undefined;
  catalogResetKey?: string | undefined;
}): ComposerAutocompleteController {
  const features = useServerFeatures(client);
  const filesEnabled =
    client !== undefined && fileScope !== null && features?.includes(FILE_SEARCH_FEATURE) === true;
  const hasSlashCommands = slashCommandsEnabled && commands !== undefined && commands.length > 0;
  const hasSkills = skillsEnabled && skills !== undefined && skills.length > 0;
  const enabled = filesEnabled || hasSlashCommands || hasSkills;
  const fileResetKey =
    fileScope === null
      ? "none"
      : "taskId" in fileScope
        ? `task:${fileScope.taskId}:${fileScope.workspaceRevision}`
        : "sessionId" in fileScope
          ? `session:${fileScope.sessionId}`
          : `project:${fileScope.projectId}`;
  const resetKey = `${fileResetKey}|${catalogResetKey}`;
  const sources = useMemo<ComposerAutocompleteSources>(() => {
    const next: ComposerAutocompleteSources = {};
    if (filesEnabled && client !== undefined && fileScope !== null) {
      next.path = {
        async search(query, signal) {
          const result = await client.connection.api.files.search(
            { scope: fileScope, query, limit: FILE_SEARCH_LIMIT },
            { signal },
          );
          return result.entries.map(fileMenuItem);
        },
        accept(item, trigger, editor) {
          const replacement = `${serializeComposerFileLink(item.key)} `;
          editor.replaceRange(trigger.rangeStart, trigger.rangeEnd, replacement);
          editor.focusAt(trigger.rangeStart + replacement.length);
        },
      };
    }
    if (hasSlashCommands && commands !== undefined) {
      next["slash-command"] = {
        isActive: (text, trigger) => isTriggerAtPromptStart(text, trigger.rangeStart),
        match: (query) => searchCommands(commands, query).map(commandMenuItem),
        accept(item, trigger, editor) {
          const replacement = `/${item.key} `;
          editor.replaceRange(trigger.rangeStart, trigger.rangeEnd, replacement);
          editor.focusAt(trigger.rangeStart + replacement.length);
        },
      };
    }
    if (hasSkills && skills !== undefined) {
      next.skill = {
        match: (query) => searchSkills(skills, query).map(skillMenuItem),
        accept(item, trigger, editor) {
          const replacement = `$${item.key} `;
          editor.replaceRange(trigger.rangeStart, trigger.rangeEnd, replacement);
          editor.focusAt(trigger.rangeStart + replacement.length);
        },
      };
    }
    return next;
  }, [client, commands, fileScope, filesEnabled, hasSkills, hasSlashCommands, skills]);
  return useComposerAutocomplete({ editorRef, sources, enabled, resetKey });
}

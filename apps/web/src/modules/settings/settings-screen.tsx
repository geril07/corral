import type { ModelContext } from "@corral/protocol/models";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Icon,
  IconButton,
  Input,
  Kbd,
  TaskDialog,
  useTaskDialogClose,
} from "../../common/ui/index.ts";
import { useConfig } from "../keymap/index.ts";
import { AppearanceSection } from "./appearance-section.tsx";
import { AgentSettingsSection } from "./agent-settings-section.tsx";
import { DevicesSection } from "./devices-section.tsx";
import { KeyboardSection } from "./keyboard-section.tsx";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, type SettingsSectionId } from "./settings-sections.ts";
import { searchSettings, settingsSearchItems, type SettingsSearchItem } from "./settings-search.ts";
import { SettingsSection } from "./settings-primitives.tsx";
import { useSettingsActivity } from "./settings-activity.tsx";

const panelId = (id: SettingsSectionId) => `settings-panel-${id}`;

// Attached only to the highlighted result, so it runs whenever the highlight lands on a row.
function revealResult(row: HTMLLIElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}

function SettingsCloseButton() {
  const close = useTaskDialogClose();
  return (
    <IconButton label="Close settings" icon="close" size="icon-sm" onClick={() => close?.()} />
  );
}

export function SettingsScreen({
  onClose,
  context = {},
}: {
  onClose: () => void;
  /** The workspace the model catalogs are discovered in; server home when absent. */
  context?: ModelContext | undefined;
}) {
  const { profiles } = useConfig();
  const registerSettings = useSettingsActivity()?.register;
  useLayoutEffect(() => registerSettings?.(), [registerSettings]);
  const [current, setCurrent] = useState<SettingsSectionId>("appearance");
  const [query, setQuery] = useState("");
  const [activeResult, setActiveResult] = useState(0);
  const [reveal, setReveal] = useState<{ id: string; nonce: number }>();
  const searchField = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<SettingsSectionId, number>());
  const highlighted = useRef<HTMLElement | null>(null);
  const highlightTimer = useRef<number | undefined>(undefined);
  const revealNonce = useRef(0);

  const searchItems = useMemo(() => settingsSearchItems({ profiles }), [profiles]);
  const results = useMemo(() => searchSettings(query, searchItems), [query, searchItems]);
  const activeIndex = Math.min(activeResult, Math.max(0, results.length - 1));
  const active = results[activeIndex];

  const visit = (id: SettingsSectionId) => {
    if (id === current) return;
    positions.current.set(current, content.current?.scrollTop ?? 0);
    setCurrent(id);
  };
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = positions.current.get(current) ?? 0;
  }, [current, content, positions]);
  // The reveal runs after React has switched the hidden panel.
  useLayoutEffect(() => {
    if (reveal === undefined) return;
    const target = document.getElementById(reveal.id);
    if (target === null) return;
    target.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true });
    if (content.current) positions.current.set(current, content.current.scrollTop);
    highlighted.current?.removeAttribute("data-highlight");
    highlighted.current = target;
    target.setAttribute("data-highlight", "true");
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => {
      target.removeAttribute("data-highlight");
      if (highlighted.current === target) highlighted.current = null;
    }, 1300);
  }, [reveal, current, content, positions]);
  useLayoutEffect(
    () => () => {
      window.clearTimeout(highlightTimer.current);
      highlighted.current?.removeAttribute("data-highlight");
    },
    [],
  );

  // `/` focuses the search field unless the keyboard is in a text field or a nested popup.
  useLayoutEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
          return;
        const dialog = searchField.current?.closest('[data-slot="dialog-content"]');
        if (target !== document.body && dialog && !dialog.contains(target)) return;
      }
      event.preventDefault();
      searchField.current?.focus();
      searchField.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const changeQuery = (next: string) => {
    setQuery(next);
    setActiveResult(0);
  };
  const selectResult = (item: SettingsSearchItem) => {
    positions.current.set(current, content.current?.scrollTop ?? 0);
    if (item.section !== current) setCurrent(item.section);
    changeQuery("");
    revealNonce.current += 1;
    setReveal({ id: item.targetId ?? item.id, nonce: revealNonce.current });
  };
  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && query !== "") {
      event.preventDefault();
      event.stopPropagation();
      changeQuery("");
      return;
    }
    if (query === "" || results.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveResult((index) => (Math.min(index, results.length - 1) + 1) % results.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveResult(
        (index) => (Math.min(index, results.length - 1) - 1 + results.length) % results.length,
      );
    } else if (event.key === "Enter" && active !== undefined) {
      event.preventDefault();
      selectResult(active);
    }
  };

  const initialFocus = () => document.getElementById(`settings-nav-${current}`);

  return (
    <TaskDialog
      title="Settings"
      layout="settings"
      onClose={onClose}
      showCloseButton={false}
      initialFocus={initialFocus}
      closeLabel="Close settings"
    >
      <div className="flex flex-auto min-h-0 min-w-0">
        <nav
          aria-label="Settings categories"
          className="settings-nav hidden md:flex flex-col min-h-0 p-chrome-row border-e border-border"
        >
          <div className="settings-search flex flex-none items-center gap-chrome-row h-chrome-bar mb-chrome-row px-chrome-row border-0 rounded-field bg-transparent text-faint hover:bg-hover">
            <Icon name="find" />
            <Input
              ref={searchField}
              frame="bare"
              type="text"
              aria-label="Search settings"
              placeholder="Search"
              value={query}
              role="combobox"
              aria-expanded={query !== ""}
              aria-controls="settings-results"
              aria-activedescendant={
                active === undefined ? undefined : `settings-result-${active.id}`
              }
              onChange={(event) => changeQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
            />
            {query === "" ? (
              <span className="flex-none" aria-hidden="true">
                <Kbd>/</Kbd>
              </span>
            ) : (
              <IconButton
                label="Clear settings search"
                icon="close"
                size="icon-xs"
                onClick={() => changeQuery("")}
              />
            )}
          </div>
          <div className="settings-nav-scroll flex flex-auto flex-col min-h-0 overflow-y-auto overscroll-contain">
            {query !== "" ? (
              results.length === 0 ? (
                <div className="p-chrome-row text-faint text-body leading-4" role="status">
                  No settings found
                </div>
              ) : (
                <ul
                  id="settings-results"
                  role="listbox"
                  aria-label="Settings results"
                  className="flex flex-col gap-chrome-half m-0 p-0 list-none"
                >
                  {results.map((item, index) => (
                    <li
                      key={item.id}
                      id={`settings-result-${item.id}`}
                      ref={index === activeIndex ? revealResult : undefined}
                      role="option"
                      aria-selected={index === activeIndex}
                      className="settings-result flex min-w-0"
                    >
                      <Button
                        variant="ghost"
                        layout="result"
                        tabIndex={-1}
                        data-highlighted={index === activeIndex ? true : undefined}
                        onMouseMove={() => setActiveResult(index)}
                        onClick={() => selectResult(item)}
                      >
                        <span className="flex min-w-0 flex-col gap-px">
                          <span className="overflow-hidden text-foreground text-body leading-4 font-book text-ellipsis whitespace-nowrap">
                            {item.title}
                          </span>
                          <span className="overflow-hidden text-faint text-caption leading-4 text-ellipsis whitespace-nowrap">
                            {SETTINGS_SECTIONS[item.section].title}
                          </span>
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <div className="flex flex-col gap-chrome-section">
                {SETTINGS_GROUPS.map((group) => (
                  <div
                    key={group.heading}
                    role="group"
                    aria-label={group.heading}
                    className="flex flex-col gap-chrome"
                  >
                    <h3 className="m-0 px-chrome-row text-faint text-xs leading-4 font-label">
                      {group.heading}
                    </h3>
                    {group.sections.map((id) => {
                      const section = SETTINGS_SECTIONS[id];
                      return (
                        <div key={id} className="flex min-w-0">
                          <Button
                            id={`settings-nav-${id}`}
                            data-settings-nav-item
                            variant="ghost"
                            layout="category"
                            aria-current={current === id ? "page" : undefined}
                            aria-controls={panelId(id)}
                            onClick={() => visit(id)}
                          >
                            <Icon name={section.icon} />
                            <span className="min-w-0 truncate">{section.title}</span>
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </nav>
        <div className="flex flex-auto flex-col min-w-0 min-h-0">
          <div className="settings-header flex flex-none items-center justify-between gap-chrome-row px-chrome-section border-b border-border">
            <div className="flex items-center gap-2 text-body">
              <span className="text-muted-foreground">Settings</span>
              <span className="text-faint" aria-hidden="true">
                /
              </span>
              <span className="text-foreground font-label">{SETTINGS_SECTIONS[current].title}</span>
            </div>
            <SettingsCloseButton />
          </div>
          <div
            ref={content}
            className="settings-content flex flex-auto flex-col min-w-0 min-h-0 overflow-y-auto overscroll-contain"
          >
            <div
              data-section={current}
              className="settings-page flex w-full grow shrink-0 flex-col gap-chrome-section mx-auto"
            >
              <SettingsSection id="appearance" current={current}>
                <AppearanceSection />
              </SettingsSection>
              <SettingsSection id="keyboard" current={current}>
                <KeyboardSection />
              </SettingsSection>
              <SettingsSection id="devices" current={current}>
                <DevicesSection active={current === "devices"} />
              </SettingsSection>
              <AgentSettingsSection current={current} context={context} />
            </div>
          </div>
        </div>
      </div>
    </TaskDialog>
  );
}

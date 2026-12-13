import type { ChatAnswer, ChatItem, ChatUserRequest } from "@corral/protocol/chat";
import type { ChatRespondOutput } from "@corral/protocol/rpc";
import { describeError } from "@corral/client/rpc-errors";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Input,
  StatusGlyph,
  Textarea,
  DropdownMenu,
  DropdownIconButton,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../../common/ui/index.ts";
import { ChatFocusContext } from "./chat-focus.ts";

export function RequestOutcome({ item }: { item: ChatUserRequest }) {
  if (item.status === "pending") return null;
  const answer =
    typeof item.answer === "boolean"
      ? item.answer
        ? (item.options[0]?.label ?? "Yes")
        : (item.options[1]?.label ?? "No")
      : (item.options.find((option) => option.value === item.answer)?.label ?? item.answer ?? "");
  const outcome =
    item.status === "expired"
      ? "Expired"
      : item.status === "dismissed"
        ? "Dismissed"
        : `Answered: ${answer}`;
  return (
    <div className="text-xs text-muted-foreground wrap-anywhere whitespace-pre-wrap">
      <span>
        {item.title} {item.target}
      </span>{" "}
      ·{" "}
      {item.status === "answered" && (answer.length > 200 || answer.includes("\n")) ? (
        <details>
          <summary>Answered</summary>
          {answer}
        </details>
      ) : (
        <span>{outcome}</span>
      )}
    </div>
  );
}

export type Respond = (id: string, value: ChatAnswer) => Promise<ChatRespondOutput>;

export function useRequestDock(
  items: readonly ChatItem[],
  respond: Respond,
  refresh: (() => void) | undefined,
  sending: boolean,
  focusComposer: () => void,
) {
  const [selected, select] = useState<string>();
  const [resolved, setResolved] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState<string>();
  const [responding, setResponding] = useState(false);
  const lock = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const focusAllowed = useContext(ChatFocusContext);
  const timer = useRef<number | undefined>(undefined);
  const [typing, setTyping] = useState(false);
  const [composing, setComposing] = useState(false);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const typed = () => {
    setTyping(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setTyping(false), 1500);
  };
  const pending = useMemo(
    () =>
      items
        .filter(
          (item): item is ChatUserRequest =>
            item.kind === "user-request" &&
            item.status === "pending" &&
            !resolved.includes(item.id),
        )
        .toReversed(),
    [items, resolved],
  );
  const index = Math.max(
    0,
    pending.findIndex((item) => item.id === selected),
  );
  const current = pending[index];
  // Pin the first displayed id even when a newer request is appended during a pointer press.
  if (current?.id !== selected) select(current?.id);
  const navigate = (id: string | undefined) => {
    setTyping(false);
    select(id);
  };
  const finish = (ids: string[]) => {
    setResolved((previous) => [...previous, ...ids]);
    setDrafts((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.includes(id))),
    );
    if (focusAllowed?.current !== false && pending.every((item) => ids.includes(item.id)))
      focusComposer();
  };
  const answer = async (value: ChatAnswer) => {
    if (!current || sending || lock.current) return;
    lock.current = true;
    setResponding(true);
    setNotice(undefined);
    try {
      const result = await respond(current.id, value);
      finish([current.id]);
      if (result.status !== "answered" && result.status !== "dismissed") {
        const outcome =
          result.status === "already-resolved"
            ? (result.currentStatus ?? "already resolved")
            : result.status.replace("-", " ");
        setNotice(`${current.title}: ${outcome}`);
        refresh?.();
      }
    } catch (error) {
      refresh?.();
      throw error;
    } finally {
      lock.current = false;
      setResponding(false);
    }
  };
  const busy = sending || responding;
  return {
    typed,
    setComposing,
    responding,
    finish,
    setNotice,
    pending,
    current,
    content: (
      <>
        {notice && (
          <div role="status" className="px-3 py-2 text-sm wrap-anywhere">
            {notice}
          </div>
        )}
        {current && (
          <div className="chat-request-panel overflow-y-auto p-3">
            {pending.length > 1 && (
              <div className="flex items-center gap-2 text-xs">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || index === 0}
                  onClick={() => navigate(pending[index - 1]?.id)}
                >
                  Previous
                </Button>
                <span>
                  {index + 1} of {pending.length}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || index === pending.length - 1}
                  onClick={() => navigate(pending[index + 1]?.id)}
                >
                  Next
                </Button>
              </div>
            )}
            <RequestForm
              key={current.id}
              item={current}
              busy={busy}
              onRespond={answer}
              text={drafts[current.id] ?? current.prefill ?? ""}
              setText={(text) => setDrafts((old) => ({ ...old, [current.id]: text }))}
              holdFocus={typing || composing}
            />
          </div>
        )}
      </>
    ),
  };
}

function RequestForm({
  item,
  onRespond,
  busy,
  text,
  setText,
  holdFocus,
}: {
  item: ChatUserRequest;
  onRespond: (value: ChatAnswer) => Promise<void>;
  busy: boolean;
  text: string;
  setText: (text: string) => void;
  holdFocus: boolean;
}) {
  const [active, setActive] = useState(0);
  const [failure, setFailure] = useState<string>();
  const guard = useEnterGuard();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const fieldRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const dismissRef = useRef<HTMLButtonElement | null>(null);
  const focusAllowed = useContext(ChatFocusContext);
  const choice = item.request === "confirm" || item.request === "select";
  const extra =
    item.request === "select" && item.category === "permission" && item.options.length > 2
      ? item.options.filter((option) => option.role === "session" || option.role === "secondary")
      : [];
  const overflow = extra.length === item.options.length ? [] : extra;
  const options = item.options.filter((option) => !overflow.includes(option));
  const choices =
    item.request === "confirm"
      ? [
          { value: true, label: item.options[0]?.label ?? "Yes", description: undefined },
          { value: false, label: item.options[1]?.label ?? "No", description: undefined },
        ]
      : options;
  const count = choices.length;
  const focused = useRef(false);
  useEffect(() => {
    if (
      focused.current ||
      holdFocus ||
      busy ||
      focusAllowed?.current === false ||
      document.activeElement?.getAttribute("role") === "tab"
    )
      return;
    const control = choice
      ? count === 0
        ? dismissRef.current
        : optionRefs.current[active]
      : fieldRef.current;
    control?.focus();
    focused.current = true;
  }, [holdFocus, busy, focusAllowed, active, choice, count]);
  const answer = async (value: ChatAnswer) => {
    setFailure(undefined);
    try {
      await onRespond(value);
    } catch (error) {
      focused.current = false;
      setFailure(describeError(error));
    }
  };
  return (
    <section
      aria-label="Agent request"
      onFocus={() => {
        focused.current = true;
      }}
      className="flex flex-col gap-2 wrap-anywhere"
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          !(event.target instanceof Node && event.currentTarget.contains(event.target))
        )
          return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void answer(null);
          return;
        }
        if (!choice || !count || event.target !== optionRefs.current[active]) return;
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : ["ArrowRight", "ArrowDown"].includes(event.key)
                ? (active + 1) % count
                : ["ArrowUp", "ArrowLeft"].includes(event.key)
                  ? (active + count - 1) % count
                  : undefined;
        if (next !== undefined) {
          event.preventDefault();
          setActive(next);
          optionRefs.current[next]?.focus();
        }
      }}
    >
      <div className="flex items-start gap-2">
        <StatusGlyph state="blocked" size="row" />
        <div className="min-w-0 text-sm whitespace-pre-wrap">
          <h3 className="m-0 font-semibold">{item.title}</h3>
          {item.target && <div>{item.target}</div>}
          {item.body && <div>{item.body}</div>}
          {item.scope && <div>{item.scope}</div>}
        </div>
      </div>
      {choice && count === 0 ? (
        <div>
          No options.{" "}
          <Button
            ref={dismissRef}
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void answer(null)}
          >
            Dismiss
          </Button>
        </div>
      ) : choice ? (
        <div className="flex flex-wrap items-center gap-1">
          <div role="radiogroup" aria-label={item.title} className="flex min-w-0 flex-wrap gap-1">
            {choices.map((option, index) => (
              <Button
                key={String(option.value)}
                ref={(node) => {
                  optionRefs.current[index] = node;
                }}
                role="radio"
                aria-checked={index === active}
                tabIndex={index === active ? 0 : -1}
                layout="choice"
                variant={index === active ? "secondary" : "ghost"}
                size="sm"
                disabled={busy}
                onClick={() => {
                  setActive(index);
                  void answer(option.value);
                }}
              >
                {option.label}
                {option.description && (
                  <span className="text-xs text-muted-foreground">{option.description}</span>
                )}
              </Button>
            ))}
          </div>
          {overflow.length > 0 && (
            <DropdownMenu>
              <DropdownIconButton icon="more" label="More options" disabled={busy} />
              <DropdownMenuContent>
                {overflow.map((option) => (
                  <DropdownMenuItem key={option.value} onClick={() => void answer(option.value)}>
                    <span className="whitespace-normal wrap-anywhere">
                      {option.label} {option.description}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      ) : item.request === "input" ? (
        <div className="flex flex-col gap-2">
          <Input
            ref={(node) => {
              fieldRef.current = node;
            }}
            aria-label={item.title}
            placeholder={item.placeholder ?? ""}
            value={text}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
            onCompositionStart={guard.start}
            onCompositionEnd={guard.end}
            onKeyDown={(event) => {
              if (event.key !== "Enter") {
                guard.noteKey(event.key);
                return;
              }
              if (guard.isComposition(event)) {
                guard.consume();
                event.preventDefault();
                return;
              }
              event.preventDefault();
              if (text.trim() !== "") void answer(text);
            }}
          />
          <div>
            <Button
              size="sm"
              disabled={busy || text.trim() === ""}
              onClick={() => void answer(text)}
            >
              Answer
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <Textarea
            ref={(node) => {
              fieldRef.current = node;
            }}
            layout="chat"
            aria-label={item.title}
            placeholder={item.placeholder ?? ""}
            rows={4}
            value={text}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
            onCompositionStart={guard.start}
            onCompositionEnd={guard.end}
            onKeyDown={(event) => {
              if (event.key !== "Enter") {
                guard.noteKey(event.key);
                return;
              }
              if (guard.isComposition(event)) {
                guard.consume();
                if (event.metaKey || event.ctrlKey) event.preventDefault();
                return;
              }
              if (!(event.metaKey || event.ctrlKey)) return;
              event.preventDefault();
              if (text.trim() !== "") void answer(text);
            }}
          />
          <div>
            <Button
              size="sm"
              disabled={busy || text.trim() === ""}
              onClick={() => void answer(text)}
            >
              Answer
            </Button>
          </div>
        </div>
      )}

      {failure !== undefined && (
        <p className="m-0 text-sm text-destructive" role="alert">
          {failure}
        </p>
      )}
    </section>
  );
}

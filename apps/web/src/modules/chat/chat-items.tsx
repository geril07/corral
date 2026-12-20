import type {
  ChatAssistantMessage,
  ChatAttachmentRef,
  ChatError,
  ChatModelRef,
  ChatNotice,
  ChatProviderSwitch,
  ChatReasoning,
  ChatStartupPhase,
  ChatToolCall,
  ChatUserMessage,
} from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/rpc";
import {
  collectComposerContextReferences,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { useChatFeedback } from "./chat-feedback.tsx";
import { tokenizeComposerText } from "../../common/composer-inline-tokens.ts";
import { useNow } from "../../common/hooks/use-now.ts";
import {
  AgentIcon,
  Button,
  ContextChip,
  ContextChipLabel,
  DiffView,
  DisclosureIcon,
  FileTypeIcon,
  Hint,
  HintGroup,
  Icon,
  IconButton,
  Markdown,
  FileView,
  MediaLightbox,
  ReviewCommentChip,
  TextShimmer,
  buttonVariants,
  useTruncatedText,
  type IconName,
} from "../../common/ui/index.ts";
import { formatTurnDuration } from "./chat-duration.ts";
import { formatMessageTime, formatMessageTimeTooltip } from "./chat-timestamp.ts";
import {
  AttachmentFileChip,
  AttachmentPreview,
  formatBytes,
  isImageAttachment,
  useAttachmentPreviewUrl,
} from "./chat-attachments.tsx";
import { RequestOutcome } from "./chat-request.tsx";
import { SubagentGroupCard, SubagentResultRow, type OpenSubagentById } from "./subagent-row.tsx";
import {
  compactionNoticeState,
  toolAction,
  toolTarget,
  toolReadPath,
  toolArguments,
  toolCommand,
  toolLabel,
  toolWrite,
  type ChatRow,
  type ChatToolAction,
} from "./chat-rows.ts";
import { linkCandidatesInText } from "./local-links.ts";
import {
  FileLinkLabelsProvider,
  ResolvedFileLink,
  useLocalLinks,
  useMarkdownLinks,
} from "./local-links.tsx";

/** How long a copied message shows the check, as T3's copy state does (~1.2 s, no toast). */
const COPIED_MS = 1200;

/**
 * The glyph of each action, from T3's `toolGroupSummaryIconName` in
 * `TimelineWorkEntryRow.logic.ts`.
 */
const ACTION_ICON: Readonly<Record<ChatToolAction, IconName>> = {
  read: "read",
  search: "find",
  edit: "edit",
  run: "terminal",
  other: "diagnostics",
};

/**
 * One activity row: the icon slot, the label and the disclosure. The row sizes to its content so
 * the disclosure sits beside the label (OpenCode's `BasicTool` trigger), inside T3's icon slot and
 * row height (`WorkLog.tsx`). A row without an icon is a turn-level row — the fold's `Worked`.
 */
function ActivityRow({
  icon,
  iconNode,
  label,
  labelRef,
  expanded,
  failed = false,
  numeric = false,
  ariaLabel,
  hint,
  onClick,
}: {
  icon?: IconName | undefined;
  iconNode?: ReactNode | undefined;
  label: ReactNode;
  /** Measures the label, so a row can tell whether its text was cut off (see `ToolCallItem`). */
  labelRef?: Ref<HTMLSpanElement> | undefined;
  expanded?: boolean | undefined;
  failed?: boolean;
  /** A label that carries a duration: the digits keep one width while the clock ticks. */
  numeric?: boolean;
  ariaLabel?: string | undefined;
  /** What the row's truncated words could not carry; the kit tooltip shows it on hover and focus. */
  hint?: string | undefined;
  onClick?: (() => void) | undefined;
}) {
  const leadingIcon = iconNode ?? (icon !== undefined ? <Icon name={icon} /> : null);
  const content = (
    <>
      {leadingIcon !== null && (
        <span
          className={[
            "flex w-6 shrink-0 items-center justify-center",
            failed ? "text-destructive" : "text-muted-foreground",
          ].join(" ")}
        >
          {leadingIcon}
        </span>
      )}
      <span
        ref={labelRef}
        className={[
          "min-w-0 truncate text-left text-muted-foreground",
          numeric ? "flex tabular-nums" : "",
        ].join(" ")}
      >
        {label}
      </span>
      {expanded !== undefined && (
        <span
          className={[
            "flex w-3 shrink-0 items-center",
            expanded
              ? "opacity-100"
              : "opacity-0 group-hover/activity:opacity-100 group-focus-visible/activity:opacity-100",
          ].join(" ")}
        >
          <DisclosureIcon open={expanded} />
        </span>
      )}
    </>
  );
  if (onClick === undefined) {
    // The same recipe as the button below, so a row that cannot be clicked is not a second skin:
    // one kit change reaches both.
    return (
      <div
        className={buttonVariants({
          variant: "activity",
          layout: "activity",
          size: "activity",
        })}
      >
        {content}
      </div>
    );
  }
  const button = (
    <Button
      variant="activity"
      layout="activity"
      size="activity"
      aria-label={ariaLabel}
      aria-expanded={expanded}
      onClick={onClick}
    >
      {content}
    </Button>
  );
  return (
    <Hint
      content={
        hint === undefined ? undefined : (
          <span className="font-mono whitespace-pre-wrap wrap-anywhere">{hint}</span>
        )
      }
    >
      {button}
    </Hint>
  );
}

/** A shallower pinned header paints over the ones it holds: turn fold, then call. */
const STACK_Z = ["z-30", "z-20"] as const;

function stackZ(depth: number): string {
  return STACK_Z[depth] ?? "z-10";
}

/**
 * Where a pinned header sits and how deep it is in the stack. A nested header pins below its
 * parent, and the outermost paints over the ones it holds: an outgoing call's header must slide
 * under the turn's header, not over it.
 */
const StickyStackContext = createContext<{ top: number; depth: number }>({ top: 0, depth: 0 });

/**
 * A row whose header pins to the top of the transcript while its own body scrolls past, so a long
 * call or a run of calls keeps its name in view; OpenCode pins a tool group's trigger the same way
 * (`message-part.css`, `[data-component="collapsed-tool-group"]`). An open group pushes the rows
 * inside it below its own header, as OpenCode's `--sticky-accordion-top` stack does. Only an open
 * section pins: a closed row is one line with nothing to scroll under it.
 */
function StickySection({
  open,
  header,
  children,
}: {
  open: boolean;
  header: ReactNode;
  children: ReactNode;
}) {
  const stack = useContext(StickyStackContext);
  const headerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const node = headerRef.current;
    if (node === null) return undefined;
    const measure = () => setHeight(node.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // The offset is measured rather than named as a length token: the row's height comes from its
  // type and padding, and a copy of those values would drift on the next recipe change.
  useLayoutEffect(() => {
    const node = headerRef.current;
    if (node === null || !open) return undefined;
    node.style.top = `${stack.top}px`;
    return () => {
      node.style.top = "";
    };
  }, [open, stack.top]);
  const nested = useMemo(
    () => ({ top: stack.top + height, depth: stack.depth + 1 }),
    [stack.top, stack.depth, height],
  );
  return (
    <div className="flex flex-col">
      <div ref={headerRef} className={open ? `sticky bg-canvas ${stackZ(stack.depth)}` : undefined}>
        {header}
      </div>
      <StickyStackContext.Provider value={nested}>{children}</StickyStackContext.Provider>
    </div>
  );
}

function MessageTime({ at, model }: { at: number | undefined; model: ChatModelRef | undefined }) {
  if (at === undefined) {
    return model === undefined ? null : (
      <Hint content={modelLabel(model)}>
        <span
          role="img"
          tabIndex={0}
          aria-label={modelLabel(model)}
          className="flex h-6 items-center"
        >
          <Icon name="models" />
        </span>
      </Hint>
    );
  }
  return (
    <Hint
      content={
        <span className="flex flex-col gap-0.5 text-left">
          <span>{formatMessageTimeTooltip(at)}</span>
          {model !== undefined && (
            <span className="text-muted-foreground">{modelLabel(model)}</span>
          )}
        </span>
      }
    >
      {/* The clock is a control box as tall as the icon buttons beside it, so every tooltip in the
          row opens from the same edge instead of sitting lower under a shorter trigger. */}
      <time
        dateTime={new Date(at).toISOString()}
        tabIndex={0}
        className="flex h-6 min-w-0 items-center truncate"
      >
        {formatMessageTime(at)}
      </time>
    </Hint>
  );
}

/**
 * `Copy message`, from T3's `MessageCopyButton`: raw text, the glyph becomes a check, no toast on
 * success. A message without text offers no copy at all, so nothing can copy an empty line.
 */
function CopyMessageButton({ text }: { text: string }) {
  const report = useChatFeedback();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <IconButton
      label="Copy message"
      icon={copied ? "status-done" : "copy"}
      size="icon-xs"
      variant="ghost"
      layout="message"
      onClick={() => {
        void Promise.resolve()
          .then(() => navigator.clipboard.writeText(text))
          .then(
            () => setCopied(true),
            (error: unknown) => report("copy message", error),
          );
      }}
    />
  );
}

export function MessageActions({
  at,
  model,
  text,
  time = "start",
  extra,
  className = "",
}: {
  /** The recorded instant, absent when the server did not record one for this message. */
  at?: number | undefined;
  /** The answer's own provider/model, offered in the clock's tooltip. */
  model?: ChatModelRef | undefined;
  /** The message's own text; absent or blank means no Copy. */
  text?: string | undefined;
  /** Where the clock sits: the user's convention or the answer's. */
  time?: "start" | "end";
  /** More message actions, in the order they follow Copy. */
  extra?: ReactNode;
  className?: string;
}) {
  const copyable = text !== undefined && text.trim() !== "";
  const actions = extra !== undefined && extra !== null && extra !== false;
  if (at === undefined && model === undefined && !copyable && !actions) return null;
  return (
    <HintGroup>
      <div
        className={[
          "chat-message-actions pointer-events-none flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground opacity-0 tabular-nums",
          "group-hover/message:pointer-events-auto group-hover/message:opacity-100",
          "focus-within:pointer-events-auto focus-within:opacity-100",
          className,
        ].join(" ")}
      >
        {time === "start" && (at !== undefined || model !== undefined) && (
          <MessageTime at={at} model={model} />
        )}
        {copyable && <CopyMessageButton text={text} />}
        {extra}
        {time === "end" && <MessageTime at={at} model={model} />}
      </div>
    </HintGroup>
  );
}

const LEADING_HANDOFF_WRAPPER = /^\s*<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/;

export function visibleUserText(text: string): string {
  const stripped = text.replace(LEADING_HANDOFF_WRAPPER, "");
  return stripped.length > 0 ? stripped : text;
}

/** The folded body's bound, in rem, and the multiplier that makes opening it worth a control. */
const FOLDED_BODY_REM = 11;
const FOLD_RATIO = 2;

/**
 * T3's `useTallEnoughToFold`: a prompt folds only when opening it would at least double what is on
 * screen, so a message a line over the bound does not hide behind a control that reveals nothing.
 * The observer measures the unclipped body, so the folded state cannot feed back into its height.
 */
function useTallEnoughToFold(enabled: boolean) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [tall, setTall] = useState(false);
  useLayoutEffect(() => {
    if (!enabled || element === null) return undefined;
    const measure = () => {
      const rootSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const rem = Number.isFinite(rootSize) && rootSize > 0 ? rootSize : 16;
      setTall(element.offsetHeight >= FOLDED_BODY_REM * FOLD_RATIO * rem);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, enabled]);
  return { observe: setElement, tall: enabled && tall };
}

export const EditBlockContext = createContext<{ reason: string } | undefined>(undefined);
export const ChatSkillsContext = createContext<ReadonlySet<string> | undefined>(undefined);

/**
 * Renders user message plain text with inline chips only for resolved workspace file links
 * (`[basename](relative/path)`) and active `$skill` mentions. All other text — including
 * Markdown syntax like `# heading`, `---`, fences, and `**bold**` — stays literal.
 */
function InlineImageAttachmentChip({
  attachment,
  label,
}: {
  attachment: ChatAttachmentRef;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const { src, failed, setFailed } = useAttachmentPreviewUrl(attachment, open);
  const name = attachment.filename ?? (label || "Attached image");
  const title = `${name}\n${formatBytes(attachment.byteSize)}`;
  return (
    <>
      <ContextChip
        kind="context"
        title={title}
        aria-label={`Preview ${name}`}
        aria-haspopup="dialog"
        onActivate={() => setOpen(true)}
      >
        <FileTypeIcon path={name} size="inline" />
        <ContextChipLabel>{name}</ContextChipLabel>
      </ContextChip>
      {open && src !== undefined && !failed && (
        <MediaLightbox
          media={{ kind: "image", src, name }}
          open
          onOpenChange={setOpen}
          onError={() => setFailed(true)}
        />
      )}
    </>
  );
}

function UserMessageContent({
  text,
  skills,
  attachmentsById,
  reviewCommentsById,
}: {
  text: string;
  skills?: ReadonlySet<string> | undefined;
  attachmentsById: ReadonlyMap<string, ChatAttachmentRef>;
  reviewCommentsById: ReadonlyMap<string, ReviewCommentRecord>;
}) {
  const links = useLocalLinks();
  const keyedSegments = useMemo(() => {
    const segments = tokenizeComposerText(text, {
      skills,
      includeContextReferences: true,
    });
    const result: Array<{ key: string; segment: (typeof segments)[number] }> = [];
    let cursor = 0;
    for (const segment of segments) {
      if (segment.type === "text") {
        result.push({ key: `text:${cursor}`, segment });
        cursor += segment.text.length;
      } else {
        result.push({ key: `${segment.type}:${segment.start}:${segment.end}`, segment });
        cursor = segment.end;
      }
    }
    return result;
  }, [text, skills]);
  if (keyedSegments.length === 0) return null;
  if (keyedSegments.every(({ segment }) => segment.type === "text")) return <>{text}</>;
  const filePaths = keyedSegments.flatMap(({ segment }) =>
    segment.type === "file" ? [segment.path] : [],
  );
  return (
    <FileLinkLabelsProvider paths={filePaths}>
      {keyedSegments.map(({ key, segment }) => {
        if (segment.type === "text") return <span key={key}>{segment.text}</span>;
        if (segment.type === "skill") {
          return (
            <ContextChip key={key} kind="skill">
              <ContextChipLabel>{segment.source}</ContextChipLabel>
            </ContextChip>
          );
        }
        if (segment.type === "context") {
          const attachment = attachmentsById.get(segment.contextId);
          if (attachment !== undefined && (segment.image || segment.kind === "image")) {
            return (
              <InlineImageAttachmentChip key={key} attachment={attachment} label={segment.label} />
            );
          }
          if (attachment !== undefined && segment.kind === "file") {
            const name = attachment.filename ?? (segment.label || "Attachment");
            return (
              <ContextChip
                key={key}
                kind="context"
                title={`${name}\n${formatBytes(attachment.byteSize)}`}
              >
                <FileTypeIcon path={name} size="inline" />
                <ContextChipLabel>{name}</ContextChipLabel>
              </ContextChip>
            );
          }
          if (segment.kind === "review-comment") {
            const record = reviewCommentsById.get(segment.contextId);
            if (record === undefined) {
              return (
                <ContextChip key={key} kind="context" state="unresolved">
                  <Icon name="unresolved" size="inline" />
                  <ContextChipLabel>{segment.label}</ContextChipLabel>
                </ContextChip>
              );
            }
            return (
              <ReviewCommentChip
                key={key}
                record={record}
                label={segment.label}
                onOpenFile={
                  links === undefined
                    ? undefined
                    : (target) =>
                        links.openFile(
                          {
                            path: target.path,
                            ...(target.startLine === undefined ? {} : { line: target.startLine }),
                            ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
                          },
                          false,
                        )
                }
              />
            );
          }
          if (segment.kind === "file" || segment.kind === "image") {
            return (
              <ContextChip key={key} kind="context" state="unresolved">
                <Icon name="unresolved" size="inline" />
                <ContextChipLabel>{segment.label}</ContextChipLabel>
              </ContextChip>
            );
          }
          return <span key={key}>{segment.source}</span>;
        }
        if (segment.type === "file") {
          const resolved = links?.known.get(segment.path);
          if (links !== undefined && resolved !== undefined) {
            if (resolved.kind === "directory") {
              return (
                <ContextChip key={key} kind="file" title={resolved.path}>
                  <Icon name="folder" size="inline" />
                  <ContextChipLabel>{segment.label}</ContextChipLabel>
                </ContextChip>
              );
            }
            return (
              <ResolvedFileLink
                key={key}
                file={resolved}
                target={{ path: resolved.path }}
                variant="chip"
              />
            );
          }
          if (links?.outside.has(segment.path) === true) {
            return (
              <span
                key={key}
                className="wrap-anywhere"
                title={`${segment.path} is outside this task's workspace`}
              >
                {segment.label}
                <span className="ml-1 text-xs text-muted-foreground" role="note">
                  outside the workspace
                </span>
              </span>
            );
          }
          return <span key={key}>{segment.source}</span>;
        }
      })}
    </FileLinkLabelsProvider>
  );
}

/**
 * The user's own words: not Markdown, line breaks kept, at most 80% of the column, and folded
 * after its first screenful with T3's `Show full message`. Copy always takes the whole text, even
 * from the folded state.
 */
export function UserMessageItem({
  item,
  skills: skillsProp,
  onRewind,
}: {
  item: ChatUserMessage;
  skills?: ReadonlySet<string> | undefined;
  onRewind?: ((item: ChatUserMessage) => void) | undefined;
}) {
  const block = useContext(EditBlockContext);
  const contextSkills = useContext(ChatSkillsContext);
  const skills = skillsProp ?? contextSkills;
  const displayText = visibleUserText(item.text);
  const attachments = useMemo(() => item.attachments ?? [], [item.attachments]);
  const attachmentsById = useMemo(
    () => new Map(attachments.map((attachment) => [attachment.id, attachment])),
    [attachments],
  );
  const reviewComments = useMemo(() => item.reviewComments ?? [], [item.reviewComments]);
  const reviewCommentsById = useMemo(
    () => new Map(reviewComments.map((comment) => [comment.id, comment])),
    [reviewComments],
  );
  const links = useLocalLinks();
  const unreferencedReviewComments = useMemo(() => {
    if (reviewComments.length === 0) return reviewComments;
    const inlineIds = new Set(
      collectComposerContextReferences(displayText)
        .filter((ref) => ref.kind === "review-comment")
        .map((ref) => ref.contextId),
    );
    return reviewComments.filter((comment) => !inlineIds.has(comment.id));
  }, [displayText, reviewComments]);
  const visibleStripAttachments = useMemo(() => {
    if (attachments.length === 0) return attachments;
    const inlineFileIds = new Set(
      collectComposerContextReferences(displayText)
        .filter((ref) => !ref.image && ref.kind === "file")
        .map((ref) => ref.contextId),
    );
    return attachments.filter(
      (attachment) => isImageAttachment(attachment) || !inlineFileIds.has(attachment.id),
    );
  }, [attachments, displayText]);
  const hasText = displayText.length > 0;
  const [expanded, setExpanded] = useState(false);
  const { observe, tall } = useTallEnoughToFold(hasText);
  const folded = tall && !expanded;
  return (
    <div className="group/message chat-user-message w-full py-1">
      <div className="chat-user-line">
        <article
          aria-label="Your message"
          className="chat-user-bubble flex min-w-0 flex-col gap-1.5 rounded-xl bg-layer-01 px-3 py-2 text-sm break-words whitespace-pre-wrap"
        >
          {item.steer && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Icon name="steer" size="row" />
              Steer
            </span>
          )}
          {visibleStripAttachments.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1.5">
              {visibleStripAttachments.map((attachment) =>
                isImageAttachment(attachment) ? (
                  <AttachmentPreview key={attachment.id} attachment={attachment} />
                ) : (
                  <AttachmentFileChip key={attachment.id} attachment={attachment} />
                ),
              )}
            </div>
          )}
          {unreferencedReviewComments.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1.5">
              {unreferencedReviewComments.map((record) => (
                <ReviewCommentChip
                  key={record.id}
                  record={record}
                  onOpenFile={
                    links === undefined
                      ? undefined
                      : (target) =>
                          links.openFile(
                            {
                              path: target.path,
                              ...(target.startLine === undefined ? {} : { line: target.startLine }),
                              ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
                            },
                            false,
                          )
                  }
                />
              ))}
            </div>
          )}
          {hasText && (
            <div className="flex min-w-0 flex-col items-end">
              {/* The clamp and the measured content are separate elements, so the fold's own
                    height cannot feed back into the measurement that decides to fold. */}
              <div
                className={folded ? "chat-user-body-fold w-full" : "w-full"}
                data-user-message-body
              >
                <div ref={observe} data-user-message-content>
                  <UserMessageContent
                    text={displayText}
                    skills={skills}
                    attachmentsById={attachmentsById}
                    reviewCommentsById={reviewCommentsById}
                  />
                </div>
              </div>
              {tall && (
                <div className="mt-1.5 flex justify-end">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((value) => !value)}
                  >
                    {expanded ? "Show less" : "Show full message"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </article>
        <MessageActions
          at={item.acceptedAt}
          text={displayText}
          className="chat-user-actions justify-end"
          extra={
            <>
              {onRewind !== undefined && (
                <IconButton
                  label="Edit from here"
                  disabledReason={block?.reason}
                  aria-description={block?.reason}
                  icon="pencil"
                  size="icon-xs"
                  variant="ghost"
                  layout="message"
                  onClick={() => onRewind(item)}
                />
              )}
            </>
          }
        />
      </div>
    </div>
  );
}

/**
 * The agent's message, rendered as streaming Markdown by the kit's Streamdown wrapper. A turn's
 * answer sits at the turn's own edge, where its `Worked` header is; the commentary inside the fold
 * stays in the work column, beside the rows it narrates. Only a finished answer takes the actions
 * row: while it streams there is no received time to show, and one under every intermediate block
 * would open a gap in the middle of a turn's work.
 */
export function AssistantMessageItem({
  item,
  answer,
  onFork,
}: {
  onFork?: TranscriptRowProps["onForkMessage"];
  item: ChatAssistantMessage;
  answer: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const links = useMarkdownLinks();
  const messagePaths = useMemo(() => linkCandidatesInText(item.text), [item.text]);
  return (
    <div
      className={[
        "group/message relative flex flex-col gap-2 pt-2",
        answer ? "chat-answer ps-0.5" : "ms-8 pb-1",
      ].join(" ")}
    >
      {/* A selection inside this message can be quoted into the composer (`SelectionAction`). */}
      <article className="min-w-0 w-full" aria-label="Agent message" data-selection-action>
        <FileLinkLabelsProvider paths={messagePaths}>
          <Markdown text={item.text} streaming={item.streaming} links={links} />
        </FileLinkLabelsProvider>
      </article>
      {answer && !item.streaming && (
        <MessageActions
          extra={
            onFork && (
              <IconButton
                label="Fork from this response"
                icon="branch"
                size="icon-xs"
                layout="message"
                disabled={busy}
                aria-busy={busy}
                onClick={() => {
                  setBusy(true);
                  void onFork(item).finally(() => setBusy(false));
                }}
              />
            )
          }
          at={item.receivedAt}
          model={item.model}
          text={item.text}
          className="justify-start"
        />
      )}
    </div>
  );
}

/** The answer's own provider/model key, as native metadata names it. */
function modelLabel(model: ChatModelRef): string {
  return model.provider === null ? model.id : `${model.provider}/${model.id}`;
}

const REASONING_LIVE_EDGE_PX = 4;

/**
 * The turn header already names the live action. Show the available text once,
 * either as the closed row's preview or beneath the expanded heading.
 */
export function ReasoningItem({
  item,
  expanded,
  onToggle,
  waiting,
}: {
  item: ChatReasoning;
  expanded: boolean;
  onToggle: () => void;
  /** The agent is blocked on the user, so a stream that is still open is not work in progress. */
  waiting: boolean;
}) {
  const live = item.streaming && !waiting;
  const links = useMarkdownLinks();
  const messagePaths = useMemo(() => linkCandidatesInText(item.text), [item.text]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atLiveEdgeRef = useRef(true);
  useLayoutEffect(() => {
    if (!expanded) {
      atLiveEdgeRef.current = true;
      return;
    }
    const scroller = scrollerRef.current;
    if (live && atLiveEdgeRef.current && scroller !== null) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [expanded, live, item.text]);
  const preview = item.text.replace(/\s+/gu, " ").trim();
  const label =
    !expanded && preview !== "" ? (
      preview
    ) : live ? (
      <TextShimmer text="Thinking" active />
    ) : (
      "Thought"
    );
  return (
    <div className="flex flex-col">
      <ActivityRow icon="thinking" label={label} expanded={expanded} onClick={onToggle} />
      {expanded && (
        <div
          ref={scrollerRef}
          data-reasoning-body
          onScroll={(event) => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            atLiveEdgeRef.current =
              scrollHeight - scrollTop - clientHeight <= REASONING_LIVE_EDGE_PX;
          }}
          className="ms-8 my-1 max-h-96 overflow-y-auto px-0.5 py-1 text-muted-foreground select-text"
        >
          <FileLinkLabelsProvider paths={messagePaths}>
            <Markdown text={item.text} streaming={live} links={links} />
          </FileLinkLabelsProvider>
        </div>
      )}
    </div>
  );
}

/**
 * One call: the action's glyph, its one-line label and its status, expandable in place. A failed
 * call keeps its action glyph in the error colour and says so in its accessible name, as T3 does
 * (`TimelineWorkGroupRows.tsx`).
 */
export function ToolCallItem({
  call,
  label,
  action,
  expanded,
  onToggle,
}: {
  call: ChatToolCall;
  /** The projection's words for this call, computed once where the row is built. */
  label: string;
  action: ChatToolAction;
  expanded: boolean;
  onToggle: () => void;
}) {
  const failed = call.status === "error";
  const running = call.status === "running";
  // A running command's label is only the program name, and a long one truncates; either way the
  // row cannot carry the command, so the body repeats it in full.
  const { observe: observeLabel, clipped } = useTruncatedText(label);
  const fullTarget = toolTarget(call);
  const abbreviated = clipped || running;
  const body = toolCallBodyParts(call, action, abbreviated);
  const expandable = Boolean(body.title || body.args || body.output || body.write || call.diff);
  return (
    <StickySection
      open={expandable && expanded}
      header={
        <ActivityRow
          icon={ACTION_ICON[action]}
          label={running ? <TextShimmer text={label} active /> : label}
          labelRef={observeLabel}
          expanded={expandable ? expanded : undefined}
          failed={failed}
          // A command's own words already say `Running …`; every other action needs the state in
          // its name, because a running read, search or edit would otherwise read as finished.
          ariaLabel={
            failed
              ? `${label}, tool call failed`
              : running && action !== "run"
                ? `${label}, running`
                : label
          }
          hint={clipped || running || fullTarget !== label ? fullTarget : undefined}
          onClick={expandable ? onToggle : undefined}
        />
      }
    >
      {expandable && expanded && <ToolCallBody body={body} item={call} />}
    </StickySection>
  );
}

const CARD_TEXT_CLASS = "m-0 max-h-64 overflow-auto p-2 font-mono text-body whitespace-pre-wrap";

/**
 * One expanded body, drawn as a card: a header bar that names its subject — the command, the file —
 * and the result under it. OpenCode reads a tool the same way (`ConsoleOutput` repeats the command,
 * `FileTool` heads a change with its path), so a run, a diff, a whole-file write and a plain result
 * are one kind of block instead of four inventions.
 */
function ToolCard({
  title,
  failed,
  children,
}: {
  /** What the body is about; a body the row's label already names has none. */
  title?: string | undefined;
  failed: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={[
        "overflow-hidden rounded-md border",
        failed ? "border-destructive/50 bg-destructive/5" : "border-border bg-muted/40",
      ].join(" ")}
    >
      {title !== undefined && (
        <p
          className={[
            "m-0 border-b px-2 py-1.5 font-mono text-body break-words whitespace-pre-wrap",
            failed ? "border-destructive/40 text-destructive" : "border-border/60 text-foreground",
          ].join(" ")}
        >
          {title}
        </p>
      )}
      {children}
    </div>
  );
}

/**
 * A block of text inside a card. `content` is what the call fed in — arguments or a whole file —
 * and reads in the foreground colour; `result` is what came back, kept quiet; `error` is a
 * failure's own words. `divided` separates it from the block above with the card's hairline.
 */
function CardText({
  text,
  tone,
  divided = false,
}: {
  text: string;
  tone: "content" | "result" | "error";
  divided?: boolean;
}) {
  return (
    <pre
      className={[
        CARD_TEXT_CLASS,
        tone === "content"
          ? "text-foreground"
          : tone === "result"
            ? "text-muted-foreground"
            : "text-destructive",
        divided
          ? tone === "error"
            ? "border-t border-destructive/40"
            : "border-t border-border/60"
          : "",
      ].join(" ")}
    >
      {text}
    </pre>
  );
}

function toolCallBodyParts(item: ChatToolCall, action: ChatToolAction, abbreviated: boolean) {
  const output = item.output?.trim() ?? "";
  const failed = item.status === "error";
  const command = action === "run" ? toolCommand(item) : undefined;
  const write = action === "edit" && item.diff === null ? toolWrite(item) : undefined;
  const readPath =
    action === "read" && item.status === "done" && output ? toolReadPath(item) : undefined;
  const title = abbreviated || command !== toolLabel(item) ? command : undefined;
  const args = toolArguments(item, abbreviated, write !== undefined);
  return { output, failed, write, readPath, title, args };
}

function ToolCallBody({
  item,
  body: { output, failed, write, readPath, title, args },
}: {
  item: ChatToolCall;
  body: ReturnType<typeof toolCallBodyParts>;
}) {
  return (
    <div className="ms-8 my-1 flex min-w-0 flex-col gap-2">
      <ToolCard title={title} failed={failed}>
        {args !== "" && <CardText text={args} tone="content" />}
        {write && <FileView path={write.path} text={write.text} />}
        {item.diff && <DiffView text={item.diff.text} />}
        {readPath ? (
          <FileView path={readPath} text={item.output ?? ""} />
        ) : (
          output !== "" &&
          output !== item.diff?.text.trim() &&
          output !== write?.text.trim() && (
            <CardText
              text={output}
              tone={failed ? "error" : "result"}
              divided={args !== "" || !!write || !!item.diff}
            />
          )
        )}
      </ToolCard>
    </div>
  );
}

/**
 * A turn folds to one line: the action it is running while live, `Worked` once it has settled. The
 * label carries the turn's time when the server sent one — T3's words and format
 * (`MessagesTimeline.logic.ts`, `orchestrationTiming.ts`). What it hides is the projection's
 * answer (`chat-rows.ts`, `hiddenKeys`): the turn's work and its intermediate messages. The turn's
 * answer is the row after this one, so a pinned header never holds over text that is not work.
 *
 * A turn with nothing to hide has no disclosure: its header is a plain row, as `Working` was.
 */
export function TurnFoldItem({
  expanded,
  onToggle,
  live,
  activeLabel,
  activeTarget,
  startedAt,
  endedAt,
  waiting,
  collapsible,
  children,
}: {
  expanded: boolean;
  onToggle: () => void;
  live: boolean;
  /** The action still running, as its own row words it; `null` between actions. */
  activeLabel: string | null;
  activeTarget: string | undefined;
  startedAt: number | null;
  endedAt: number | null;
  /** The agent waits on the user, so the turn is open but no work is happening. */
  waiting: boolean;
  collapsible: boolean;
  children: ReactNode;
}) {
  // A settled fold reads its end once; only a running turn mounts the ticking label.
  const duration = live || startedAt === null || endedAt === null ? null : endedAt - startedAt;
  const target = waiting ? null : (activeTarget ?? activeLabel);
  return (
    <StickySection
      open={expanded && collapsible}
      header={
        <ActivityRow
          label={
            live ? (
              <LiveTurnLabel
                activeLabel={waiting ? null : activeLabel}
                startedAt={startedAt}
                active={!waiting}
              />
            ) : (
              workedLabel(duration)
            )
          }
          expanded={collapsible ? expanded : undefined}
          hint={live && target !== null ? target : undefined}
          onClick={collapsible ? onToggle : undefined}
          numeric
        />
      }
    >
      {children}
    </StickySection>
  );
}

/** The live tail of a working session that has no prompt to fold under yet. */
export function WorkingItem({
  startedAt,
  waiting,
}: {
  startedAt: number | null;
  waiting: boolean;
}) {
  return (
    <ActivityRow
      label={<LiveTurnLabel activeLabel={null} startedAt={startedAt} active={!waiting} />}
      numeric
    />
  );
}

function startingPhaseLabel(phase: ChatStartupPhase, providerName?: string): string {
  const name = providerName?.trim();
  switch (phase) {
    case "connecting":
      return name ? `Connecting to ${name}` : "Connecting";
    case "resuming":
      return name ? `Resuming ${name} session` : "Resuming session";
    case "starting":
      return name ? `Starting ${name}` : "Starting";
  }
}

/** Provider startup row shown while the driver starts, connects, or resumes before working. */
export function StartingItem({
  phase,
  agent,
  providerName,
}: {
  phase: ChatStartupPhase;
  agent?: AgentKind | undefined;
  providerName?: string | undefined;
}) {
  return (
    <ActivityRow
      iconNode={agent === undefined ? undefined : <AgentIcon kind={agent} size="chrome" />}
      label={<TextShimmer text={startingPhaseLabel(phase, providerName)} active />}
    />
  );
}

/**
 * The live label, in its own component so the clock re-renders one text node instead of the fold
 * and every row inside it (`useNow` is a state tick, not a DOM write). The running action comes
 * from the projection and the time is the whole turn's: switching action never restarts the clock,
 * and with nothing active the row falls back to `Working`. `active` is false while the agent waits
 * on the user: the label and its time stay, the shimmer does not claim work.
 */
function LiveTurnLabel({
  activeLabel,
  startedAt,
  active,
}: {
  activeLabel: string | null;
  startedAt: number | null;
  active: boolean;
}) {
  const now = useNow(1000);
  if (!active) return <>Waiting for input</>;
  const label = activeLabel ?? "Working";
  if (activeLabel !== null && startedAt !== null) {
    return (
      <>
        <span className="truncate">
          <TextShimmer text={label} active={active} />
        </span>
        <span className="shrink-0 whitespace-pre">{` for ${formatTurnDuration(now - startedAt)}`}</span>
      </>
    );
  }
  const text = startedAt === null ? label : `${label} for ${formatTurnDuration(now - startedAt)}`;
  return <TextShimmer text={text} active={active} />;
}

function workedLabel(durationMs: number | null): string {
  return durationMs === null ? "Worked" : `Worked for ${formatTurnDuration(durationMs)}`;
}

function LifecycleDivider({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 py-3 text-center text-xs text-muted-foreground">
      <span className="h-px min-w-4 flex-1 bg-foreground/15" />
      <div className="min-w-0 wrap-anywhere">{children}</div>
      <span className="h-px min-w-4 flex-1 bg-foreground/15" />
    </div>
  );
}

function renderNoticeText(text: string): ReactNode {
  const parts = text.split("→");
  if (parts.length === 1) return text;
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index > 0 && <span className="chat-arrow-glyph">→</span>}
      {part}
    </Fragment>
  ));
}

export function NoticeItem({ item }: { item: ChatNotice }) {
  const compaction = compactionNoticeState(item);
  if (compaction !== null) {
    return (
      <LifecycleDivider>
        <span role="note" data-compaction={compaction} className="inline-flex items-center gap-1.5">
          <Icon name="minimize" size="row" />
          {compaction === "active" ? (
            <TextShimmer text={item.text} active />
          ) : (
            <span>{renderNoticeText(item.text)}</span>
          )}
        </span>
      </LifecycleDivider>
    );
  }
  return (
    <LifecycleDivider>
      <span role="note">{renderNoticeText(item.text)}</span>
    </LifecycleDivider>
  );
}

export function ErrorItem({ item }: { item: ChatError }) {
  return (
    <div
      data-item-id={item.id}
      tabIndex={-1}
      className="my-1 flex min-w-0 items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive focus-visible:outline focus-visible:outline-ring"
      role="group"
      aria-label="Agent error"
    >
      <span className="mt-0.5 flex shrink-0 items-center text-destructive">
        <Icon name="status-error" />
      </span>
      <p className="m-0 min-w-0 flex-1 leading-relaxed break-words whitespace-pre-wrap">
        {item.text}
      </p>
    </div>
  );
}

function formatSwitchEndpoint(kind: string, model: ChatModelRef | null, label?: string): string {
  const name = label ?? kind;
  if (model === null) return name;
  return `${name} (${model.id})`;
}

/** Compact collapsible divider marking a provider switch and its handoff summary (or failure + Retry). */
export function ProviderSwitchItem({
  item,
  expanded,
  onToggle,
  onRetrySwitch,
}: {
  item: ChatProviderSwitch;
  expanded: boolean;
  onToggle: () => void;
  onRetrySwitch?: (() => Promise<void>) | undefined;
}) {
  const report = useChatFeedback();
  const [retrying, setRetrying] = useState(false);
  const failed = item.status === "failed";
  const fromLabel = formatSwitchEndpoint(item.fromKind, item.fromModel, item.fromLabel);
  const toLabel = formatSwitchEndpoint(item.toKind, item.toModel, item.toLabel);
  const handoffSummary =
    item.handoff.includedItems === 0
      ? "no prior history"
      : item.handoff.omittedItems > 0
        ? `${item.handoff.includedItems} items (${item.handoff.omittedItems} omitted)`
        : `${item.handoff.includedItems} ${item.handoff.includedItems === 1 ? "item" : "items"}`;

  return (
    <div
      data-item-id={item.id}
      tabIndex={-1}
      className="text-center focus-visible:outline focus-visible:outline-ring"
    >
      <LifecycleDivider>
        <Button size="xs" variant="ghost" aria-expanded={expanded} onClick={onToggle}>
          <span className="min-w-0 truncate text-muted-foreground">
            {fromLabel} <span className="chat-arrow-glyph">→</span> {toLabel} · {handoffSummary}
          </span>
          <DisclosureIcon open={expanded} />
        </Button>
        {failed && onRetrySwitch !== undefined && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={retrying}
            onClick={() => {
              setRetrying(true);
              void onRetrySwitch()
                .catch((error: unknown) => report("retry provider switch", error))
                .finally(() => setRetrying(false));
            }}
          >
            {retrying ? "Retrying…" : "Retry switch"}
          </Button>
        )}
      </LifecycleDivider>
      {failed && item.error !== undefined && (
        <p
          className="m-0 pb-1 text-xs text-destructive break-words whitespace-pre-wrap"
          role="alert"
        >
          {item.error}
        </p>
      )}
      {expanded && (
        <div className="pb-3 text-xs text-muted-foreground">
          <p className="m-0">
            Handoff: {item.handoff.includedItems} included, {item.handoff.omittedItems} omitted
            {item.handoff.truncated ? " (truncated)" : ""}, {item.handoff.charCount} chars.
          </p>
        </div>
      )}
    </div>
  );
}

export interface TranscriptRowProps {
  row: ChatRow;
  /** The folds the user opened, keyed by turn or group id. */
  expanded: ReadonlySet<string>;
  onToggleFold: (key: string) => void;
  /** The agent is blocked on the user, so a streaming reasoning row is not live work. */
  waiting: boolean;
  /**
   * The assistant messages that show their actions row: a turn's answer, not its commentary
   * (`terminalAssistantIds`). Absent, no message shows one.
   */
  actionsFor?: ReadonlySet<string> | undefined;
  /** Retries a failed provider switch inline from its divider. */
  onRetrySwitch?: (() => Promise<void>) | undefined;
  /** Forks through a completed answer. */
  onForkMessage?: ((item: ChatAssistantMessage) => Promise<void>) | undefined;
  /** Opens the rewind confirmation for this user message. */
  onRewindMessage?: ((item: ChatUserMessage) => void) | undefined;
  /** Opens a subagent's child chat from its result row or launch group. */
  onOpenSubagent?: OpenSubagentById | undefined;
  /** Session provider kind for the startup indicator icon. */
  agent?: AgentKind | undefined;
  /** Display name of the provider for the startup indicator copy. */
  providerName?: string | undefined;
}

/**
 * One projected row. A turn fold recurses through here, so a fold's contents are the same rows the
 * timeline would have shown.
 */
export function TranscriptRow({
  row,
  expanded,
  onToggleFold,
  waiting,
  actionsFor,
  onRetrySwitch,
  onForkMessage,
  onRewindMessage,
  onOpenSubagent,
  agent,
  providerName,
}: TranscriptRowProps) {
  if (row.kind === "working") {
    return <WorkingItem startedAt={row.startedAt} waiting={waiting} />;
  }
  if (row.kind === "starting") {
    return <StartingItem phase={row.phase} agent={agent} providerName={providerName} />;
  }
  if (row.kind === "subagent-group") {
    return (
      <SubagentGroupCard
        groupKey={row.key}
        members={row.members}
        expanded={expanded.has(row.key)}
        onToggle={() => onToggleFold(row.key)}
        {...(onOpenSubagent === undefined ? {} : { onOpen: onOpenSubagent })}
      />
    );
  }
  if (row.kind === "turn") {
    const open = expanded.has(row.key);
    return (
      <TurnFoldItem
        expanded={open}
        onToggle={() => onToggleFold(row.key)}
        live={row.live}
        activeLabel={row.activeLabel}
        activeTarget={row.activeTarget}
        startedAt={row.startedAt}
        endedAt={row.endedAt}
        waiting={waiting}
        collapsible={row.hidden.size > 0}
      >
        {row.rows.map((inner) =>
          // Closed, the fold hides what the projection named; everything else keeps its place.
          open || !row.hidden.has(inner.key) ? (
            <div className="contents" key={inner.key} data-item-id={inner.key}>
              <TranscriptRow
                row={inner}
                expanded={expanded}
                onToggleFold={onToggleFold}
                waiting={waiting}
                actionsFor={actionsFor}
                onRetrySwitch={onRetrySwitch}
                onForkMessage={onForkMessage}
                onRewindMessage={onRewindMessage}
                onOpenSubagent={onOpenSubagent}
              />
            </div>
          ) : null,
        )}
      </TurnFoldItem>
    );
  }
  if (row.kind === "tool") {
    return (
      <ToolCallItem
        call={row.call}
        label={row.label}
        action={row.action}
        expanded={expanded.has(row.key)}
        onToggle={() => onToggleFold(row.key)}
      />
    );
  }
  const { item } = row;
  switch (item.kind) {
    case "user-message":
      return <UserMessageItem item={item} onRewind={onRewindMessage} />;
    case "assistant-message":
      return (
        <AssistantMessageItem
          onFork={onForkMessage}
          item={item}
          answer={actionsFor?.has(item.id) === true}
        />
      );
    case "reasoning":
      return (
        <ReasoningItem
          item={item}
          expanded={expanded.has(item.id)}
          onToggle={() => onToggleFold(item.id)}
          waiting={waiting}
        />
      );
    case "tool-call":
      return (
        <ToolCallItem
          call={item}
          label={toolLabel(item)}
          action={toolAction(item)}
          expanded={expanded.has(item.id)}
          onToggle={() => onToggleFold(item.id)}
        />
      );
    case "user-request":
      return <RequestOutcome item={item} />;
    case "notice":
      return <NoticeItem item={item} />;
    case "error":
      return <ErrorItem item={item} />;
    case "subagent-result":
      return (
        <SubagentResultRow
          item={item}
          {...(onOpenSubagent === undefined ? {} : { onOpen: onOpenSubagent })}
        />
      );
    case "provider-switch":
      return (
        <ProviderSwitchItem
          item={item}
          expanded={expanded.has(item.id)}
          onToggle={() => onToggleFold(item.id)}
          onRetrySwitch={onRetrySwitch}
        />
      );
    default:
      return null;
  }
}

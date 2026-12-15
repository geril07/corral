import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  CodeBlock,
  defaultComponents,
  defaultRemarkPlugins,
  Streamdown,
  useIsCodeFenceIncomplete,
} from "streamdown";
// The stylesheet ships Streamdown's animation keyframes; the utility classes its DOM uses come
// from the `@source` lines in `app/global.css`.
// oxlint-disable-next-line import/no-unassigned-import -- the package's own keyframes
import "streamdown/styles.css";
import { pierreCodePlugin } from "./streamdown-code.ts";
import { IconButton } from "./icon-button.tsx";

const MARKDOWN_THEMES = ["pierre-light", "pierre-dark"] as const;

type StreamdownOptions = ComponentProps<typeof Streamdown>;

type StreamdownComponents = NonNullable<StreamdownOptions["components"]>;

/** A link as the Markdown tree produced it: its URL and the text it was written as. */
export interface MarkdownAnchorProps {
  href?: string | undefined;
  children?: ReactNode;
}

/**
 * How a caller's links render. The module that owns a link's meaning (chat's local files and its
 * web links) supplies both halves: a remark plugin that turns plain text into link nodes, and the
 * component every anchor renders through, which decides what a click does and may replace the
 * whole anchor with a preview. The kit stays the only place that renders the elements.
 */
export interface MarkdownLinks {
  readonly remarkPlugins?: StreamdownOptions["remarkPlugins"];
  /** Absent keeps Streamdown's own anchor, which is a plain link. */
  readonly anchor?: ComponentType<MarkdownAnchorProps>;
}

/**
 * Streamdown's `components` map is keyed by tag but then re-checked against an index signature
 * typed `Record<string, unknown>`, which no component with real props satisfies. The kit is where
 * that surface is absorbed, so the assertion lives here and nowhere else.
 */
function anchorComponents(Anchor: ComponentType<MarkdownAnchorProps>): StreamdownComponents {
  const AnchorElement = (props: MarkdownAnchorProps) => (
    <Anchor href={props.href}>{props.children}</Anchor>
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the map's index signature cannot describe a component with real props
  return { a: AnchorElement } as unknown as StreamdownComponents;
}

function codeText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (isValidElement(children)) {
    const nested = (children.props as { children?: unknown }).children;
    if (typeof nested === "string") return nested;
  }
  return "";
}

function CopyCodeButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    void navigator.clipboard.writeText(code).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 2000);
      },
      (error: unknown) => console.error("copy code failed", error),
    );
  };
  return (
    <IconButton
      type="button"
      size="icon-micro"
      variant="ghost"
      label={copied ? "Copied" : "Copy code"}
      icon={copied ? "status-done" : "copy"}
      onClick={copy}
    />
  );
}

function MarkdownCode(props: Record<string, unknown>) {
  const incomplete = useIsCodeFenceIncomplete();
  if (!("data-block" in props)) {
    const InlineCode = defaultComponents.code;
    return <InlineCode {...props} />;
  }
  const { className, children, node: _node, ...rest } = props;
  const language =
    /language-([^\s]+)/.exec(typeof className === "string" ? className : "")?.[1] ?? "";
  const code = codeText(children as ReactNode);
  const { "data-block": _block, ...blockProps } = rest;
  return (
    <CodeBlock
      {...(blockProps as unknown as ComponentProps<typeof CodeBlock>)}
      className={typeof className === "string" ? className : undefined}
      code={code}
      language={language}
      lineNumbers={false}
      isIncomplete={incomplete}
    >
      <CopyCodeButton code={code} />
    </CodeBlock>
  );
}

function codeComponents(current: StreamdownComponents | undefined): StreamdownComponents {
  return { ...current, code: MarkdownCode } as unknown as StreamdownComponents;
}

/** Chat owns link handling; Streamdown still parses GFM before local paths are resolved. */
export function Markdown({
  text,
  streaming,
  links,
}: {
  text: string;
  streaming: boolean;
  links?: MarkdownLinks;
}) {
  const anchor = links?.anchor;
  const remarkPlugins = useMemo(
    () => [...Object.values(defaultRemarkPlugins), ...(links?.remarkPlugins ?? [])],
    [links?.remarkPlugins],
  );
  const components = useMemo(
    () => codeComponents(anchor === undefined ? undefined : anchorComponents(anchor)),
    [anchor],
  );
  return (
    <div data-markdown className="text-sm leading-relaxed">
      <Streamdown
        mode={streaming ? "streaming" : "static"}
        parseIncompleteMarkdown={streaming}
        animated={false}
        controls={{
          code: { copy: true, download: false },
          table: false,
          image: false,
          mermaid: false,
        }}
        linkSafety={{ enabled: false }}
        lineNumbers={false}
        codeBlockMaxHeight={400}
        tableMaxHeight={300}
        plugins={{ code: pierreCodePlugin }}
        shikiTheme={[MARKDOWN_THEMES[0], MARKDOWN_THEMES[1]]}
        remarkPlugins={remarkPlugins}
        components={components}
      >
        {text}
      </Streamdown>
    </div>
  );
}

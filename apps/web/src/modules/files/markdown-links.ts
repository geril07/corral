import { externalUrl } from "@corral/protocol/external-url";

export type MarkdownLinkTarget =
  | { kind: "file"; path: string; line?: number | undefined; endLine?: number | undefined }
  | { kind: "fragment"; id: string }
  | { kind: "external"; url: string }
  | { kind: "none" };

const PREVIEW_FILE_HREF_PREFIX = "#corral-file-preview?";
export const PREVIEW_UNOWNED_HREF = "#corral-file-preview-unowned";

interface MarkdownTree {
  type: string;
  url?: string;
  children?: MarkdownTree[];
}

function positiveInt(value: string | null): number | undefined {
  if (value === null) return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

/** The internal fragment a resolved Markdown preview link uses; the anchor owns its click. */
function previewFileLinkHref(target: {
  path: string;
  line?: number | undefined;
  endLine?: number | undefined;
}): string {
  const params = new URLSearchParams({ path: target.path });
  if (target.line !== undefined) params.set("line", String(target.line));
  if (target.endLine !== undefined) params.set("endLine", String(target.endLine));
  return `${PREVIEW_FILE_HREF_PREFIX}${params.toString()}`;
}

export function parsePreviewFileLinkHref(
  href: string,
): { path: string; line?: number; endLine?: number } | undefined {
  if (!href.startsWith(PREVIEW_FILE_HREF_PREFIX)) return undefined;
  const params = new URLSearchParams(href.slice(PREVIEW_FILE_HREF_PREFIX.length));
  const path = params.get("path") ?? "";
  if (path === "" || path.startsWith("/") || path.includes("\0")) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  const line = positiveInt(params.get("line"));
  const endLine = positiveInt(params.get("endLine"));
  return {
    path,
    ...(line === undefined ? {} : { line }),
    ...(line !== undefined && endLine !== undefined && endLine >= line ? { endLine } : {}),
  };
}

function filePreviewLinksPlugin(options: { readonly baseDir: string }) {
  return (tree: MarkdownTree) => rewrite(tree, options.baseDir);
}

/**
 * Rewrites relative Markdown links to a safe internal fragment before Streamdown's URL sanitiser
 * sees them: a raw relative destination is blocked there, while the anchor resolves the fragment
 * against the Markdown file's directory. Returned as a `[plugin, options]` tuple because
 * Streamdown caches unified processors by `fn.name + JSON.stringify(options)`.
 */
export function markdownPreviewLinkPlugin(
  fromPath: string,
): [typeof filePreviewLinksPlugin, { readonly baseDir: string }] {
  const slash = fromPath.lastIndexOf("/");
  const baseDir = slash < 0 ? "" : fromPath.slice(0, slash);
  return [filePreviewLinksPlugin, { baseDir }];
}

function rewrite(node: MarkdownTree, baseDir: string): void {
  if ((node.type === "link" || node.type === "definition") && typeof node.url === "string") {
    const fromPath = baseDir === "" ? "index.md" : `${baseDir}/index.md`;
    const target = resolveMarkdownLink(fromPath, node.url);
    if (target.kind === "file") node.url = previewFileLinkHref(target);
    else if (
      target.kind === "none" ||
      (target.kind === "fragment" && node.url.startsWith("#corral-file-preview"))
    ) {
      node.url = PREVIEW_UNOWNED_HREF;
    }
  }
  for (const child of node.children ?? []) rewrite(child, baseDir);
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function lineTarget(hash: string | undefined): { line?: number; endLine?: number } {
  if (hash === undefined) return {};
  const match = /^L(\d+)(?:-L?(\d+))?$/.exec(hash);
  if (match === null) return {};
  const line = Number(match[1]);
  if (!Number.isInteger(line) || line < 1) return {};
  const end = match[2] === undefined ? undefined : Number(match[2]);
  return {
    line,
    ...(end !== undefined && Number.isInteger(end) && end >= line ? { endLine: end } : {}),
  };
}

/** Resolves a Markdown link written in `fromPath` to a workspace file or another link kind. */
export function resolveMarkdownLink(fromPath: string, href: string): MarkdownLinkTarget {
  if (href === "") return { kind: "none" };
  if (href.startsWith("#")) {
    const id = decodePath(href.slice(1));
    return id === "" ? { kind: "none" } : { kind: "fragment", id };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) {
    const url = externalUrl(href);
    return url === undefined ? { kind: "none" } : { kind: "external", url };
  }
  if (href.startsWith("/") || href.startsWith("//")) return { kind: "none" };
  const hashIndex = href.indexOf("#");
  const beforeHash = hashIndex < 0 ? href : href.slice(0, hashIndex);
  const hash = hashIndex < 0 ? undefined : href.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf("?");
  const pathPart = queryIndex < 0 ? beforeHash : beforeHash.slice(0, queryIndex);
  if (pathPart === "") return { kind: "none" };
  const decoded = decodePath(pathPart);
  if (decoded.includes("\0")) return { kind: "none" };
  const base = fromPath.split("/").slice(0, -1);
  const segments = [...base];
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return { kind: "none" };
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  if (segments.length === 0) return { kind: "none" };
  return { kind: "file", path: segments.join("/"), ...lineTarget(hash) };
}

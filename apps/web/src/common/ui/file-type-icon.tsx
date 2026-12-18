import {
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileVideo,
} from "lucide-react";
import { composerPathBasename } from "../composer-inline-tokens.ts";
import { cn } from "../lib/cn.ts";
import type { IconSize } from "./icon.tsx";

export type FileTypeIconSize = IconSize | "inline";

const FILE_ICON_SIZES: Readonly<Record<FileTypeIconSize, string>> = {
  default: "size-4",
  row: "size-3",
  chrome: "size-3.5",
  inline: "size-[1em]",
};

const CODE_EXTENSIONS = new Set([
  "astro",
  "bash",
  "c",
  "cc",
  "cjs",
  "cpp",
  "cs",
  "css",
  "cts",
  "cxx",
  "fish",
  "go",
  "graphql",
  "gql",
  "h",
  "hh",
  "hpp",
  "html",
  "java",
  "js",
  "jsx",
  "kt",
  "kts",
  "less",
  "lua",
  "mjs",
  "mts",
  "php",
  "py",
  "rb",
  "rs",
  "scala",
  "scss",
  "sh",
  "sql",
  "svelte",
  "swift",
  "ts",
  "tsx",
  "vue",
  "zig",
  "zsh",
]);

const JSON_EXTENSIONS = new Set(["json", "json5", "jsonc", "jsonl"]);

const TEXT_EXTENSIONS = new Set([
  "adoc",
  "cfg",
  "conf",
  "csv",
  "env",
  "ini",
  "log",
  "md",
  "mdx",
  "rst",
  "toml",
  "tsv",
  "txt",
  "xml",
  "yaml",
  "yml",
]);

const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);

const VIDEO_EXTENSIONS = new Set(["avi", "m4v", "mkv", "mov", "mp4", "webm"]);
const AUDIO_EXTENSIONS = new Set(["aac", "flac", "m4a", "mp3", "ogg", "wav"]);
const ARCHIVE_EXTENSIONS = new Set(["7z", "bz2", "gz", "rar", "tar", "tgz", "xz", "zip"]);
const SPREADSHEET_EXTENSIONS = new Set(["ods", "xls", "xlsx"]);

const TEXT_BASENAMES = new Set([
  "authors",
  "changelog",
  "codeowners",
  "copying",
  "licence",
  "license",
  "notice",
  "readme",
]);

type FileIconKind =
  | "code"
  | "json"
  | "text"
  | "image"
  | "video"
  | "audio"
  | "archive"
  | "spreadsheet"
  | "file";

function fileIconKind(path: string): FileIconKind {
  const basename = composerPathBasename(path).toLowerCase();
  const dotIndex = basename.lastIndexOf(".");
  if (dotIndex > 0) {
    const ext = basename.slice(dotIndex + 1);
    if (CODE_EXTENSIONS.has(ext)) return "code";
    if (JSON_EXTENSIONS.has(ext)) return "json";
    if (TEXT_EXTENSIONS.has(ext)) return "text";
    if (IMAGE_EXTENSIONS.has(ext)) return "image";
    if (VIDEO_EXTENSIONS.has(ext)) return "video";
    if (AUDIO_EXTENSIONS.has(ext)) return "audio";
    if (ARCHIVE_EXTENSIONS.has(ext)) return "archive";
    if (SPREADSHEET_EXTENSIONS.has(ext)) return "spreadsheet";
  }
  if (TEXT_BASENAMES.has(basename)) return "text";
  if (basename === "dockerfile" || basename === "makefile" || basename === "justfile") {
    return "code";
  }
  return "file";
}

/** Shared file-type glyph for inline chips, message links, and autocomplete rows. */
export function FileTypeIcon({
  path,
  size = "row",
  className,
}: {
  path: string;
  size?: FileTypeIconSize | undefined;
  className?: string | undefined;
}) {
  const classes = cn("shrink-0", FILE_ICON_SIZES[size], className);
  switch (fileIconKind(path)) {
    case "code":
      return <FileCode aria-hidden className={classes} />;
    case "json":
      return <FileJson aria-hidden className={classes} />;
    case "text":
      return <FileText aria-hidden className={classes} />;
    case "image":
      return <FileImage aria-hidden className={classes} />;
    case "video":
      return <FileVideo aria-hidden className={classes} />;
    case "audio":
      return <FileAudio aria-hidden className={classes} />;
    case "archive":
      return <FileArchive aria-hidden className={classes} />;
    case "spreadsheet":
      return <FileSpreadsheet aria-hidden className={classes} />;
    case "file":
    default:
      return <File aria-hidden className={classes} />;
  }
}

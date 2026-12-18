// Zero-dependency YAML frontmatter parser and stripper for SKILL.md files.
import { dirname } from "node:path";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
    };

/** Accepts YAML 1.1 booleans that Claude Code and skill authors commonly write. */
export function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
    case "1":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
    case "0":
      return false;
    default:
      return undefined;
  }
}

function unquoteScalar(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
    }
  }
  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) return undefined;
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return stripInlineComment(trimmed);
}

function stripInlineComment(value: string): string {
  const index = value.search(/[ \t]#/);
  return index === -1 ? value.trimEnd() : value.slice(0, index).trimEnd();
}

function parseBlockScalar(
  lines: readonly string[],
  startIndex: number,
  indicator: string,
): { value: string; nextIndex: number } {
  const folded = indicator.startsWith(">");
  const chomp = indicator.endsWith("-") ? "strip" : indicator.endsWith("+") ? "keep" : "clip";
  const blockLines: string[] = [];
  let indent: number | undefined;
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      blockLines.push("");
      index += 1;
      continue;
    }
    const leadingSpaces = line.length - line.trimStart().length;
    if (leadingSpaces === 0) break;
    if (indent === undefined) indent = leadingSpaces;
    if (leadingSpaces < indent) break;
    blockLines.push(line.slice(indent));
    index += 1;
  }

  let body: string;
  if (folded) {
    const parts: string[] = [];
    for (let i = 0; i < blockLines.length; i += 1) {
      const current = blockLines[i]!;
      const prev = i > 0 ? blockLines[i - 1]! : undefined;
      if (i > 0) {
        parts.push(current === "" || prev === "" ? "\n" : " ");
      }
      parts.push(current);
    }
    body = parts.join("");
  } else {
    body = blockLines.join("\n");
  }

  if (chomp === "strip") return { value: body.replace(/\n+$/, ""), nextIndex: index };
  if (chomp === "keep") return { value: `${body}\n`, nextIndex: index };
  return { value: body.trimEnd(), nextIndex: index };
}

/** Parses top-level YAML frontmatter keys from a SKILL.md document. */
export function parseSkillFrontmatter(contents: string): SkillFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (match === null) return { kind: "missing" };

  const rawFrontmatter = match[1] ?? "";
  const lines = rawFrontmatter.split(/\r?\n/);
  const fields: Record<string, string> = {};
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    index += 1;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    // Skip nested lines under keys we do not interpret.
    if (/^[ \t]/.test(line)) continue;
    const keyMatch = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (keyMatch === null) return { kind: "malformed" };
    const key = keyMatch[1]!;
    const rawValue = keyMatch[2] ?? "";
    if (/^[|>][+-]?$/.test(rawValue.trim())) {
      const block = parseBlockScalar(lines, index, rawValue.trim());
      fields[key] = block.value;
      index = block.nextIndex;
      continue;
    }
    const unquoted = unquoteScalar(rawValue);
    if (unquoted === undefined) return { kind: "malformed" };
    fields[key] = unquoted;
  }

  const name = fields["name"]?.trim() ?? "";
  const description = fields["description"]?.trim() ?? "";
  const disableModelInvocation = parseFrontmatterBoolean(fields["disable-model-invocation"]);
  const userInvocable = parseFrontmatterBoolean(fields["user-invocable"]);
  return {
    kind: "parsed",
    ...(name.length > 0 ? { name } : {}),
    ...(description.length > 0 ? { description } : {}),
    ...(disableModelInvocation === true ? { userInvocationOnly: true } : {}),
    ...(userInvocable === false ? { userInvocable: false } : {}),
  };
}

/** Removes leading YAML frontmatter from a SKILL.md document, returning the body text. */
export function stripSkillFrontmatter(contents: string): string {
  return contents.replace(FRONTMATTER_PATTERN, "").trim();
}

/** Formats a skill body using Pi's native `<skill>` prompt envelope. */
export function formatPiSkillBlock(name: string, location: string, contents: string): string {
  const body = stripSkillFrontmatter(contents);
  const directory = dirname(location);
  const header = `<skill name="${escapeXmlAttr(name)}" location="${escapeXmlAttr(location)}">`;
  return `${header}\nReferences are relative to ${directory}\n\n${body}\n</skill>`;
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

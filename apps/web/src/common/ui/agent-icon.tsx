import type { CSSProperties } from "react";
import type { Session } from "@corral/protocol/rpc";
import { AGENT_LOGOS } from "./agent-logos.ts";
import type { IconSize } from "./icon.tsx";

const SIZES = {
  default: "size-4",
  row: "size-3",
  chrome: "size-3.5",
  inline: "size-[1em]",
} as const;

/** Custom properties carry each mark's own colors; the theme picks the light or dark one. */
function shadeProperties(prefix: "--logo" | "--glyph", shade: { light: string; dark: string }) {
  return { [`${prefix}-light`]: shade.light, [`${prefix}-dark`]: shade.dark } as CSSProperties;
}

function badgeInitials(label: string): string {
  const words = label
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) {
    const split = words[0]!.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/\s+/u);
    if (split.length > 1) {
      return split
        .slice(0, 2)
        .map((part) => Array.from(part)[0]?.toUpperCase() ?? "")
        .join("");
    }
    return Array.from(words[0]!).slice(0, 2).join("").toUpperCase();
  }
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? "")
    .join("");
}

function contrastForeground(hex: string): "#000000" | "#ffffff" {
  const linear = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  const blackContrast = (luminance + 0.05) / 0.05;
  const whiteContrast = 1.05 / (luminance + 0.05);
  return blackContrast >= whiteContrast ? "#000000" : "#ffffff";
}

export function AgentIcon({
  kind,
  size = "default",
  accentColor,
  badgeLabel,
  showBadge = false,
}: {
  kind: Session["kind"];
  size?: IconSize;
  accentColor?: string | null | undefined;
  badgeLabel?: string | undefined;
  showBadge?: boolean | undefined;
}) {
  const logo = AGENT_LOGOS[kind];
  const color = accentColor?.trim() || undefined;
  const initials = badgeLabel ? badgeInitials(badgeLabel) : "";
  const renderBadge = (showBadge || color !== undefined) && initials !== "";
  const svg = (
    <svg
      aria-hidden
      viewBox={logo.viewBox}
      className={`shrink-0 fill-(--logo-light) dark:fill-(--logo-dark) ${SIZES[size]}`}
      style={shadeProperties("--logo", logo.fill)}
    >
      {"image" in logo ? (
        <image href={logo.image.href} width={logo.image.width} height={logo.image.height} />
      ) : (
        logo.paths.map((glyph) => (
          <path
            key={glyph.d}
            d={glyph.d}
            fillRule={glyph.fillRule}
            className={glyph.fill ? "fill-(--glyph-light) dark:fill-(--glyph-dark)" : undefined}
            style={glyph.fill ? shadeProperties("--glyph", glyph.fill) : undefined}
          />
        ))
      )}
    </svg>
  );
  if (!renderBadge) return svg;
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center overflow-visible">
      {svg}
      <span
        aria-hidden
        className={`pointer-events-none relative -ms-1 -mb-1 self-end flex h-3 items-center justify-center rounded-sm px-0.5 leading-none font-label whitespace-nowrap ring-1 ring-layer-01 ${
          color === undefined ? "bg-layer-02 text-foreground" : ""
        }`}
        style={{
          fontSize: "9px",
          ...(color === undefined
            ? {}
            : { backgroundColor: color, color: contrastForeground(color) }),
        }}
      >
        {initials}
      </span>
    </span>
  );
}

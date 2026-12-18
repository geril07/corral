import type { CSSProperties } from "react";
import type { Session } from "@corral/protocol/rpc";
import { AGENT_LOGOS } from "./agent-logos.ts";
import { Icon, type IconSize } from "./icon.tsx";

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

export function AgentIcon({ kind, size = "default" }: { kind: Session["kind"]; size?: IconSize }) {
  if (kind === "shell") return <Icon name="terminal" size={size} />;
  const logo = AGENT_LOGOS[kind];
  return (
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
}

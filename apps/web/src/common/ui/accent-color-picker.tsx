import { ACCENT_COLOR } from "@corral/protocol/config";
import { useState } from "react";
import { Button } from "./button.tsx";
import { Icon } from "./icon.tsx";
import { Input } from "./input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

const PRESET_COLORS = [
  "#3b82f6",
  "#8b5cf6",
  "#10b981",
  "#f59e0b",
  "#f43f5e",
  "#06b6d4",
  "#f97316",
  "#ec4899",
  "#6366f1",
  "#64748b",
] as const;

/**
 * Compact swatch popover for choosing a provider/instance `#rrggbb` accent color or resetting to
 * default. Lives in the UI kit so modules never write inline color styles.
 */
export function AccentColorPicker({
  value,
  onChange,
  label = "Accent color",
}: {
  value: string | null | undefined;
  onChange: (color: string | null) => void;
  label?: string;
}) {
  const normalized = value?.trim().toLowerCase() || null;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(normalized ?? "");

  const commitDraft = (raw: string) => {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "") {
      onChange(null);
      return;
    }
    const candidate = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    if (ACCENT_COLOR.test(candidate)) {
      onChange(candidate);
      setDraft(candidate);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setDraft(normalized ?? "");
      }}
    >
      <PopoverTrigger
        aria-label={label}
        title={normalized ? `${label}: ${normalized}` : label}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-layer-01 text-muted-foreground hover:bg-layer-02 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {normalized !== null ? (
          <span
            aria-hidden
            className="size-3.5 rounded-full border border-border"
            style={{ backgroundColor: normalized }}
          />
        ) : (
          <Icon name="add" size="row" />
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-52 p-3">
        <div className="flex flex-col gap-2.5">
          <div className="grid grid-cols-5 gap-1.5">
            {PRESET_COLORS.map((swatch) => {
              const selected = normalized === swatch;
              return (
                <button
                  key={swatch}
                  type="button"
                  aria-label={`Color ${swatch}`}
                  aria-pressed={selected}
                  onClick={() => {
                    onChange(swatch);
                    setDraft(swatch);
                    setOpen(false);
                  }}
                  className={`flex size-7 items-center justify-center rounded-md border ${
                    selected ? "border-foreground ring-1 ring-foreground" : "border-border"
                  } hover:opacity-90 focus-visible:outline-2 focus-visible:outline-ring`}
                  style={{ backgroundColor: swatch }}
                />
              );
            })}
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              aria-label="Hex color"
              placeholder="#3b82f6"
              spellCheck={false}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => commitDraft(draft)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitDraft(draft);
                  setOpen(false);
                }
              }}
            />
            {normalized !== null && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  onChange(null);
                  setDraft("");
                  setOpen(false);
                }}
              >
                Reset
              </Button>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

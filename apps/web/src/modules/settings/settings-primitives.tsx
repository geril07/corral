import { useId, type ReactNode } from "react";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "./settings-sections.ts";

/**
 * Settings-only presentation: one section frame, one card, one row. These are the geometry the
 * settings slice owns; controls still come from `common/ui` and colours from the visual roles.
 */
export function SettingsSection({
  id,
  current,
  action,
  children,
}: {
  id: SettingsSectionId;
  current: SettingsSectionId;
  action?: ReactNode;
  children: ReactNode;
}) {
  const section = SETTINGS_SECTIONS[id];
  const heading = `settings-panel-${id}-title`;
  return (
    <section
      id={`settings-panel-${id}`}
      hidden={id !== current}
      aria-labelledby={heading}
      className="settings-section flex grow shrink-0 flex-col gap-chrome-section"
    >
      <header className="flex flex-col gap-chrome mb-chrome">
        <div className="flex items-center gap-1">
          <h2
            id={heading}
            tabIndex={-1}
            className="settings-section-title m-0 text-foreground text-title leading-5 font-title"
          >
            {section.title}
          </h2>
          {action}
        </div>
        {section.description !== "" && (
          <p className="m-0 text-muted-foreground text-body leading-5">{section.description}</p>
        )}
      </header>
      {children}
    </section>
  );
}

export function SettingsCard({
  id,
  title,
  note,
  children,
}: {
  id?: string | undefined;
  title?: string | undefined;
  note?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      tabIndex={id === undefined ? undefined : -1}
      className="settings-card overflow-hidden py-0 px-chrome-section rounded-chrome bg-layer-01"
      role="group"
      aria-label={title}
    >
      {title !== undefined && (
        <div className="flex items-baseline justify-between gap-chrome-panel pt-chrome-panel pb-chrome">
          <h3 className="m-0 text-muted-foreground text-xs leading-4 font-label">{title}</h3>
          {note !== undefined && <p className="m-0 text-faint text-caption leading-4">{note}</p>}
        </div>
      )}
      {children}
    </div>
  );
}

export function SettingsRow({
  id,
  title,
  description,
  value,
  source,
  reset,
  control,
  children,
}: {
  id?: string | undefined;
  title: string;
  description?: string | undefined;
  value?: string | undefined;
  source?: string | undefined;
  /** A reset control beside the label, shown only when the value differs from its default. */
  reset?: ReactNode | undefined;
  control?: ReactNode | undefined;
  /** Extra content under the title, e.g. a problem sentence or an environment list. */
  children?: ReactNode | undefined;
}) {
  const descriptionId = useId();
  return (
    <div
      id={id}
      tabIndex={id === undefined ? undefined : -1}
      className="settings-row grid items-center gap-chrome-section py-chrome-section"
      aria-describedby={description === undefined ? undefined : descriptionId}
    >
      <div className="flex min-w-0 flex-col gap-chrome-half">
        <div className="flex min-h-chrome-icon items-center gap-chrome-tight">
          <span className="settings-row-title text-foreground text-body leading-5 font-label">
            {title}
          </span>
          {reset}
        </div>
        {description !== undefined && (
          <p
            id={descriptionId}
            className="settings-row-description m-0 text-muted-foreground text-xs leading-4 wrap-anywhere"
          >
            {description}
          </p>
        )}
        {children}
      </div>
      {(source !== undefined || value !== undefined || control !== undefined) && (
        <div className="flex min-w-0 items-center justify-end gap-chrome-row">
          {value !== undefined && (
            <span className="min-w-0 text-muted-foreground font-mono text-xs leading-4 wrap-anywhere text-end">
              {value}
            </span>
          )}
          {source !== undefined && (
            <span
              className="settings-source flex-none rounded-tag bg-layer-03 text-caption leading-3.5 font-book"
              data-source={source === "project" ? "project" : undefined}
            >
              {source}
            </span>
          )}
          {control}
        </div>
      )}
    </div>
  );
}

export function SettingsNote({ children }: { children: ReactNode }) {
  return <p className="settings-note m-0 text-faint text-xs leading-4.5">{children}</p>;
}

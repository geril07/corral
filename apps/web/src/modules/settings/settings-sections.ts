import type { IconName } from "../../common/ui/index.ts";

/**
 * Settings navigation: one group per subject, one entry per section. The sidebar renders this
 * order, and the header repeats the active label.
 */
export const SETTINGS_GROUPS = [
  { heading: "General", sections: ["appearance", "keyboard", "devices"] },
  { heading: "Agents", sections: ["providers"] },
] as const;

export const SETTINGS_SECTIONS = {
  appearance: {
    title: "Appearance",
    description: "Saved on this device; model preferences are shared.",
    icon: "appearance",
  },
  keyboard: {
    title: "Keyboard",
    description: "The key each action runs from. Edit keys.bindings in settings.json.",
    icon: "keyboard",
  },
  devices: {
    title: "Devices",
    description: "Remote browsers paired with this server.",
    icon: "devices",
  },
  providers: {
    title: "Providers",
    description: "",
    icon: "agent",
  },
} as const satisfies Record<string, { title: string; description: string; icon: IconName }>;

export type SettingsSectionId = keyof typeof SETTINGS_SECTIONS;

export const SETTINGS_SECTION_IDS = SETTINGS_GROUPS.flatMap((group) => group.sections);

export function settingsTitle(id: SettingsSectionId): string {
  return SETTINGS_SECTIONS[id].title;
}

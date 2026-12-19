import { ACTION_IDS, DIRECT_ACTION_IDS, DIRECT_ACTION_LABELS } from "@corral/client/resolve-keymap";
import { AgentKind, type LaunchProfile } from "@corral/protocol/config";
import { ACTION_LABELS } from "../keymap/index.ts";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "./settings-sections.ts";

/**
 * One searchable row. `id` is the row's DOM id unless `targetId` names a shared destination.
 * Only the title, the section label and the authored aliases enter the index.
 */
export interface SettingsSearchItem {
  id: string;
  title: string;
  section: SettingsSectionId;
  aliases?: readonly string[];
  /** Generated rows (actions, profiles, agents) rank after authored settings. */
  secondary?: boolean;
  targetId?: string;
}

export function normalizeSearchText(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** T3's ranking: exact title, title prefix, title substring, all tokens in the title, phrase. */
export function rankSettingsSearchItem(
  item: SettingsSearchItem,
  normalizedQuery: string,
): number | undefined {
  const queryTokens = normalizedQuery.split(" ");
  const title = normalizeSearchText(item.title);
  const fields = [
    title,
    normalizeSearchText(SETTINGS_SECTIONS[item.section].title),
    ...(item.aliases ?? []).map(normalizeSearchText),
  ];
  if (!queryTokens.every((token) => fields.some((field) => field.includes(token))))
    return undefined;
  if (title === normalizedQuery) return 5;
  if (title.startsWith(normalizedQuery)) return 4;
  if (title.includes(normalizedQuery)) return 3;
  if (queryTokens.every((token) => title.includes(token))) return 2;
  if (fields.some((field) => field.includes(normalizedQuery))) return 1;
  return 0;
}

/** Results in rank order; generated high-volume rows follow real settings at the same rank. */
export function searchSettings(
  query: string,
  items: readonly SettingsSearchItem[],
): SettingsSearchItem[] {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return [];
  return items
    .flatMap((item, index) => {
      const rank = rankSettingsSearchItem(item, normalizedQuery);
      return rank === undefined ? [] : [{ item, index, rank }];
    })
    .toSorted(
      (left, right) =>
        Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false) ||
        right.rank - left.rank ||
        left.index - right.index,
    )
    .map(({ item }) => item);
}

const ACTION_ITEMS: readonly SettingsSearchItem[] = ACTION_IDS.map((action) => ({
  id: `settings-keyboard-binding-${action}`,
  title: ACTION_LABELS[action],
  section: "keyboard",
  aliases: [action],
  secondary: true,
}));

const DIRECT_ITEMS: readonly SettingsSearchItem[] = DIRECT_ACTION_IDS.map((action) => ({
  id: `settings-keyboard-direct-${action}`,
  title: DIRECT_ACTION_LABELS[action],
  section: "keyboard",
  aliases: [action, "direct command"],
  secondary: true,
}));

const AUTHORED_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: "settings-appearance-tabs",
    title: "Session tab position",
    section: "appearance",
    aliases: ["tabs", "top", "bottom"],
  },
  {
    id: "settings-appearance-scale",
    title: "Interface text scale",
    section: "appearance",
    aliases: ["zoom", "font size", "ui scale"],
  },
  {
    id: "settings-keyboard-prefix",
    title: "Prefix key",
    section: "keyboard",
    aliases: ["leader", "prefix"],
  },
  {
    id: "settings-devices-pair",
    title: "Paired devices",
    section: "devices",
    aliases: ["pair", "qr", "remote", "revoke", "sign out", "rename", "device name"],
  },
  {
    id: "settings-devices-listen",
    title: "Server access",
    section: "devices",
    aliases: ["domain", "https", "access", "lan", "tailscale", "listening", "public url"],
  },
  {
    id: "settings-profiles-list",
    title: "Launch profiles",
    section: "providers",
    aliases: ["profiles", "providers", "environment", "command"],
    targetId: "settings-panel-providers-title",
  },
  {
    id: "settings-agents-list",
    title: "Agent commands",
    section: "providers",
    aliases: ["agents", "providers", "enabled", "command", "executable"],
    targetId: "settings-panel-providers-title",
  },
  {
    id: "settings-models-preferences",
    title: "Model visibility",
    section: "providers",
    aliases: ["catalog", "favorites", "allow", "deny", "order"],
    targetId: "settings-providers-models",
  },
];

/** The full index: authored rows, generated action, profile and agent rows. */
export function settingsSearchItems({
  profiles,
}: {
  profiles: readonly LaunchProfile[];
}): SettingsSearchItem[] {
  const profileRows: SettingsSearchItem[] = profiles.map((profile) => ({
    id: `settings-profile-${profile.id}`,
    title: profile.name,
    section: "providers",
    aliases: [profile.id, profile.agent, profile.model ?? "", profile.provider ?? ""].filter(
      (part) => part !== "",
    ),
    targetId: `settings-provider-profile:${profile.id}`,
    secondary: true,
  }));
  const agentRows: SettingsSearchItem[] = AgentKind.options
    .filter((kind) => kind !== "acp")
    .map((kind) => ({
      id: `settings-agent-${kind}`,
      title: kind,
      section: "providers",
      aliases: ["agent", "provider", "command"],
      targetId: `settings-provider-native:${kind}`,
      secondary: true,
    }));
  return [...AUTHORED_ITEMS, ...profileRows, ...agentRows, ...ACTION_ITEMS, ...DIRECT_ITEMS];
}

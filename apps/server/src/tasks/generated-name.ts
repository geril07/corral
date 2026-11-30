import { randomInt } from "node:crypto";
import { uniqueName } from "../git/names.ts";

/**
 * Local word pools for a task name nobody typed. The base is one readable adjective-noun pair,
 * like `brave-otter`, so a prompt-free terminal task still has a label and can name its branch
 * and worktree without a model request.
 */
const ADJECTIVES = [
  "amber",
  "brave",
  "calm",
  "clever",
  "coral",
  "crisp",
  "eager",
  "gentle",
  "golden",
  "happy",
  "hidden",
  "ivory",
  "keen",
  "lively",
  "lucky",
  "mellow",
  "misty",
  "nimble",
  "noble",
  "quiet",
  "rapid",
  "silver",
  "steady",
  "sunny",
  "swift",
  "tidy",
  "vivid",
  "warm",
  "wise",
  "young",
] as const;

const NOUNS = [
  "badger",
  "beacon",
  "cedar",
  "comet",
  "crane",
  "delta",
  "ember",
  "falcon",
  "fern",
  "finch",
  "grove",
  "harbor",
  "heron",
  "juniper",
  "kite",
  "lantern",
  "maple",
  "meadow",
  "otter",
  "pebble",
  "pine",
  "quartz",
  "raven",
  "reef",
  "river",
  "robin",
  "sparrow",
  "summit",
  "thistle",
  "willow",
] as const;

export function generatedTaskName(): string {
  return `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${NOUNS[randomInt(NOUNS.length)]}`;
}

/**
 * A generated title no task already uses. Allocation runs on the task mutation queue, so two
 * concurrent creates see each other's stored title instead of proposing the same label.
 */
export function allocatedTaskTitle(isTaken: (candidate: string) => boolean): string {
  return uniqueName(generatedTaskName(), isTaken);
}

import {
  COMPOSER_INLINE_ATTACHMENTS,
  COMPOSER_REVIEW_COMMENTS,
} from "@corral/protocol/composer-context";
import {
  CATALOG_PROGRESS,
  COMPOSER_COMMANDS,
  MODEL_SELECTION_MEMORY,
} from "@corral/protocol/models";
/**
 * Optional server functionality this build implements, named `<area>.<name>.v<N>`. Clients ignore
 * unknown strings and never send a capability-gated request before the server advertises it.
 */
export const SERVER_FEATURES: readonly string[] = [
  CATALOG_PROGRESS,
  MODEL_SELECTION_MEMORY,
  "devices.pairing.v1",
  "devices.access.v1",
  "devices.rename.v1",
  "config.write.v1",
  "secrets.store.v1",
  "tasks.attachments.v1",
  "sessions.import.v1",
  "files.search.v1",
  "files.readText.v1",
  "files.list.v1",
  "changes.compare.v1",
  "changes.refs.v1",
  COMPOSER_COMMANDS,
  COMPOSER_INLINE_ATTACHMENTS,
  COMPOSER_REVIEW_COMMENTS,
];

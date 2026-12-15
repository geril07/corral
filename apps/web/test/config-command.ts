import { commands } from "vite-plus/test/browser";

// Custom commands are not part of the library's types, which this package cannot augment.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- custom commands are untyped
const custom = commands as unknown as {
  writeConfig: (value: string | object | null) => Promise<string>;
  clearModelMemory: () => Promise<void>;
};

/**
 * Writes (`null`: deletes) the server's `settings.json` in the test's own `$CORRAL_CONFIG_DIR`
 * and returns its path. An object is serialized as JSON; the server watches the file and pushes
 * the change to its clients.
 */
export const writeConfig = (value: string | object | null) => custom.writeConfig(value);

/** Forgets shared model and thinking memory between tests on the one real server. */
export const clearModelMemory = () => custom.clearModelMemory();

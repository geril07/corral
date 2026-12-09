import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The server-side half of the browser command: a browser test cannot write the server's files. */
export function writeConfigFile(_context: unknown, value: string | object | null): string {
  const directory = process.env["CORRAL_CONFIG_DIR"];
  if (!directory) throw new Error("the test server has no CORRAL_CONFIG_DIR");
  const file = join(directory, "settings.json");
  if (value === null) {
    rmSync(file, { force: true });
  } else {
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  }
  return file;
}

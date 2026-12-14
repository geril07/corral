import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createTestRun, sweepStaleRuns } from "./temp-root.ts";

/**
 * One scratch root for the node project. Workers inherit TMPDIR inside this run, so every
 * `os.tmpdir()` fixture they create is reclaimed with the run, including after an interrupted
 * run by the next run's sweep.
 */
export default function setup() {
  sweepStaleRuns();
  const run = createTestRun("node");
  try {
    const tmp = join(run.dir, "tmp");
    mkdirSync(tmp, { mode: 0o700 });
    process.env["TMPDIR"] = tmp;
  } catch (error) {
    run.remove();
    throw error;
  }
  return () => {
    run.remove();
  };
}

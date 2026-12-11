/** Writes the live stack test's sample shop into a folder: the starting content of a deployed Kiln's test repository. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { APP } from "../e2e/stack-app";

const dir = process.env.KILN_SEED_DIR;
if (!dir) throw new Error("KILN_SEED_DIR is not set");
for (const [path, content] of Object.entries(APP)) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}
console.log(`Wrote ${Object.keys(APP).length} files to ${dir}. Commit and push them to the test repository's default branch.`);

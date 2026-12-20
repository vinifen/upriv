// Writes dist/readme.sha256: the SHA-256 of core's data folder README with
// LF line ends. The install move compares a README against it and moves only
// the one core wrote. Runs with build:main and before Vitest.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const source = new URL(
  "../../../crates/upriv-core/src/paths/UPRIV-FOLDER-README.md",
  import.meta.url,
);
const text = readFileSync(source, "utf8").replaceAll("\r\n", "\n");
const digest = createHash("sha256").update(text).digest("hex");
const dist = new URL("../dist/", import.meta.url);
mkdirSync(dist, { recursive: true });
writeFileSync(new URL("readme.sha256", dist), digest);

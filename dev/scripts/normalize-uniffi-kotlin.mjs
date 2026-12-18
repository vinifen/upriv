// UniFFI emits trailing spaces in signatures and on blank lines.
// Keep the generated binding identical in Android builds and CI.
import { readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2];
const source = readFileSync(file, "utf8");
writeFileSync(file, source.replace(/[ \t]+$/gm, ""));

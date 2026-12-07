// The npm packages whose code a build puts in its bundle, for the third-party
// notices (`dev/scripts/third-party-notices.mjs`).
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const NODE_MODULES = "/node_modules/";

/**
 * The folder of the package a module comes from: the last `node_modules/<name>`
 * (or `node_modules/@scope/<name>`) in its id. Code outside `node_modules`,
 * such as `@upriv/shared`, and Rollup's virtual modules give `null`.
 * @param {string} id
 * @returns {string | null}
 */
export function packageFolder(id) {
  const file = id.replaceAll("\\", "/");
  if (file.startsWith("\0")) return null;
  const at = file.lastIndexOf(NODE_MODULES);
  if (at < 0) return null;
  const rest = file.slice(at + NODE_MODULES.length).split("/");
  const depth = rest[0]?.startsWith("@") ? 2 : 1;
  if (rest.length <= depth) return null;
  return file.slice(0, at + NODE_MODULES.length) + rest.slice(0, depth).join("/");
}

/**
 * After each build, writes to `out` the packages of every module in the
 * bundle, as a JSON list of `{ name, version, dir }` sorted by name. Vite's
 * own helpers (`\0vite/…`, such as its preload helper) count as the `vite`
 * package the project builds with.
 * @param {string} out
 * @returns {import("vite").Plugin}
 */
export function bundledPackages(out) {
  let viteFolder = "";
  return {
    name: "upriv-bundled-packages",
    apply: "build",
    configResolved(config) {
      const require = createRequire(path.join(config.root, "package.json"));
      viteFolder = path.dirname(require.resolve("vite/package.json"));
    },
    generateBundle(_options, bundle) {
      const folders = new Set();
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        for (const id of output.moduleIds) {
          const folder = id.startsWith("\0vite/") ? viteFolder : packageFolder(id);
          if (folder) folders.add(folder);
        }
      }
      const packages = [...folders]
        .map((dir) => {
          const { name, version } = JSON.parse(
            fs.readFileSync(path.join(dir, "package.json"), "utf8"),
          );
          return { name, version, dir };
        })
        .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(packages, null, 2)}\n`);
    },
  };
}

// pdf.js's worker, CMaps, and standard fonts for `@upriv/shared/pdf-viewer`,
// served by the dev server and emitted by the build at `pdfjs/` beside the
// page, from the `pdfjs-dist` that @upriv/shared pins.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** Keep in sync with `PDFJS_ASSETS_DIR` in `src/pdf-viewer/createPdfViewer.ts`. */
const ASSETS_DIR = "pdfjs";

const require = createRequire(import.meta.url);
const workerFile = require.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs");
const pdfjsRoot = path.resolve(path.dirname(workerFile), "../..");

/**
 * Each served name and the file it comes from. The worker is served as `.js`,
 * a name every server here maps to a JavaScript type (a module worker needs one).
 * @returns {Map<string, string>}
 */
function assetFiles() {
  const files = new Map([["pdf.worker.min.js", workerFile]]);
  for (const folder of ["cmaps", "standard_fonts"]) {
    for (const name of fs.readdirSync(path.join(pdfjsRoot, folder))) {
      files.set(`${folder}/${name}`, path.join(pdfjsRoot, folder, name));
    }
  }
  return files;
}

/**
 * @returns {{
 *   name: string,
 *   configureServer: (server: {
 *     config: { base: string },
 *     middlewares: { use: (handler: (req: { url?: string }, res: import("node:http").ServerResponse, next: () => void) => void) => void },
 *   }) => void,
 *   generateBundle: (this: { emitFile: (file: { type: "asset", fileName: string, source: Uint8Array }) => string }) => void,
 * }}
 */
export function pdfjsAssets() {
  const files = assetFiles();
  return {
    name: "upriv-pdfjs-assets",
    configureServer(server) {
      const prefix = `${server.config.base}${ASSETS_DIR}/`;
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        const file = url.startsWith(prefix) ? files.get(url.slice(prefix.length)) : undefined;
        if (!file) {
          next();
          return;
        }
        res.setHeader(
          "Content-Type",
          file === workerFile ? "text/javascript" : "application/octet-stream",
        );
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const [name, file] of files) {
        this.emitFile({
          type: "asset",
          fileName: `${ASSETS_DIR}/${name}`,
          source: fs.readFileSync(file),
        });
      }
    },
  };
}

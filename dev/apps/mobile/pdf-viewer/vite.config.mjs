// Builds the PDF viewer page `UprivPdfView` loads into the Expo module's
// Android assets (`npm run build:pdf-viewer`), with pdf.js's worker, CMaps,
// and standard fonts beside it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { bundledPackages } from "../../shared/vite/bundledPackages.mjs";
import { pdfjsAssets } from "../../shared/vite/pdfjsAssets.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  base: "./",
  publicDir: false,
  plugins: [
    pdfjsAssets(),
    bundledPackages(path.resolve(root, "../../../target/notices/pdf-viewer-packages.json")),
  ],
  resolve: {
    alias: {
      "@upriv/shared/pdf-viewer": path.resolve(root, "../../shared/src/pdf-viewer/index.ts"),
    },
  },
  build: {
    // `MIN_CHROMIUM` of `UprivPdfView`: the oldest one pdf.js's legacy build runs on
    // (it calls `Promise.withResolvers` and brings no copy of it).
    target: "chrome119",
    outDir: path.resolve(root, "../modules/upriv-core/android/src/main/assets/pdf-viewer"),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
  },
});

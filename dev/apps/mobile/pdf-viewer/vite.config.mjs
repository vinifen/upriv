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
    // `MIN_CHROMIUM` of `UprivPdfView`: pdf.js's worker goes in as it is, and needs this one.
    target: "chrome94",
    outDir: path.resolve(root, "../modules/upriv-core/android/src/main/assets/pdf-viewer"),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
  },
});

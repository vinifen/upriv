import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { bundledPackages } from "../shared/vite/bundledPackages.mjs";
import { pdfjsAssets } from "../shared/vite/pdfjsAssets.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const sharedRoot = path.resolve(root, "../shared");
const devRoot = path.resolve(root, "../..");
const repoRoot = path.resolve(devRoot, "..");
const isElectronBuild = process.env.ELECTRON === "true";
const appVersion = fs.readFileSync(path.join(repoRoot, "VERSION"), "utf8").trim();

/**
 * The page's Content-Security-Policy. The packaged app loads the page from
 * `file://`, which carries no response headers, so the build puts the policy
 * first in `<head>` as a `<meta>`, beside one that turns off DNS prefetch:
 * Chromium may otherwise resolve the hosts a Markdown preview or a PDF links
 * to before any click, which the policy does not cover. The dev server's page
 * has neither: Vite's client runs inline and talks over a WebSocket.
 * - `style-src 'unsafe-inline'`: the `style` attributes of the boot cover in
 *   `index.html`.
 * - `img-src data:`: image previews are `data:` URLs.
 * - `media-src upriv-media:`: audio and video play only from the stream
 *   Electron main serves by range from RAM, each file behind its own token.
 * - `worker-src blob:`: a `file://` page has no origin pdf.js can compare, so
 *   it starts its worker from a `blob:` module that imports the worker file.
 * - `connect-src 'self'`: pdf.js reads its CMaps and standard fonts by XHR.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src upriv-media:",
  "font-src 'self'",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function pageSecurityMeta() {
  return {
    name: "upriv-page-security-meta",
    apply: "build",
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: CONTENT_SECURITY_POLICY },
          injectTo: "head-prepend",
        },
        {
          tag: "meta",
          attrs: { "http-equiv": "x-dns-prefetch-control", content: "off" },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

export default defineConfig({
  cacheDir: path.resolve(root, ".vite-cache"),
  plugins: [
    react(),
    pdfjsAssets(),
    pageSecurityMeta(),
    bundledPackages(path.join(devRoot, "target/notices/renderer-packages.json")),
  ],
  define: {
    __UPRIV_APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(root, "./src"),
      "@upriv/shared/react": path.resolve(root, "../shared/src/react/index.ts"),
      "@upriv/shared/testing": path.resolve(root, "../shared/src/testing/index.ts"),
      "@upriv/shared/pdf-viewer": path.resolve(root, "../shared/src/pdf-viewer/index.ts"),
      "@upriv/shared": path.resolve(root, "../shared/src"),
      "@assets": path.resolve(root, "./assets"),
    },
  },
  clearScreen: false,
  envPrefix: ["VITE_"],
  server: {
    fs: {
      allow: [root, sharedRoot],
    },
    port: 1420,
    strictPort: true,
  },
  build: {
    target: "chrome120",
    minify: "esbuild",
    emptyOutDir: true,
    outDir: isElectronBuild ? "renderer-out" : "dist",
  },
  base: isElectronBuild ? "./" : "/",
});

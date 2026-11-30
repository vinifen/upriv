import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));
const appVersion = fs.readFileSync(path.resolve(root, "../../../VERSION"), "utf8").trim();

export default defineConfig({
  cacheDir: path.join(root, ".vitest-cache"),
  define: {
    __UPRIV_APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(root, "src"),
      "@upriv/shared/react": path.resolve(root, "../shared/src/react/index.ts"),
      "@upriv/shared/testing": path.resolve(root, "../shared/src/testing/index.ts"),
      "@upriv/shared/pdf-viewer": path.resolve(root, "../shared/src/pdf-viewer/index.ts"),
      "@upriv/shared": path.resolve(root, "../shared/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    setupFiles: [path.resolve(root, "src/testSetup.ts")],
    include: ["src/**/tests/**/*.test.ts"],
  },
});

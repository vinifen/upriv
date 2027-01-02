import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  esbuild: { jsx: "automatic" },
  cacheDir: path.join(root, ".vitest-cache"),
  resolve: {
    dedupe: ["react"],
    alias: {
      "@/lib/textMetrics": path.resolve(root, "vitest/textMetricsStub.ts"),
      "@": path.resolve(root, "src"),
      "@upriv/shared/react": path.resolve(root, "../shared/src/react/index.ts"),
      "@upriv/shared/testing": path.resolve(root, "../shared/src/testing/index.ts"),
      "@upriv/shared": path.resolve(root, "../shared/src/index.ts"),
      "upriv-core": path.resolve(root, "modules/upriv-core/src/index.ts"),
      "react-native": path.resolve(root, "vitest/reactNativeStub.ts"),
      "expo-file-system": path.resolve(root, "vitest/expoFileSystemStub.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/tests/**/*.test.ts"],
  },
});

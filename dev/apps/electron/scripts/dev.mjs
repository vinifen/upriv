// `npm run dev`: serves the window with the desktop app's Vite inside this
// process, then opens Electron on it. The server ends with this process, so a
// run leaves nothing behind. What follows `--` goes to Electron.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const electronRoot = path.resolve(import.meta.dirname, "..");
const desktopRoot = path.resolve(electronRoot, "../desktop");

// Tailwind looks for its config and its sources in the folder the process runs in.
process.chdir(desktopRoot);
const { createServer } = createRequire(path.join(desktopRoot, "package.json"))("vite");
const server = await createServer({ configLoader: "native" });
await server.listen();
server.printUrls();

const electron = spawn(
  createRequire(import.meta.url)("electron"),
  [".", "--dev", "--no-sandbox", ...process.argv.slice(2)],
  { cwd: electronRoot, stdio: "inherit" },
);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => electron.kill(signal));
process.on("exit", () => electron.kill());
electron.on("close", (code) => process.exit(code ?? 1));

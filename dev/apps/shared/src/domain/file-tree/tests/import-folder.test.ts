import { beforeEach, describe, expect, it } from "vitest";
import { findNode } from "../treeUtils";
import { foldersToExpandOnImport, resolveImportDestination, sourceFolderOf } from "../importPaths";
import {
  createVaultFile,
  createVaultFolder,
  ensureVaultFolder,
  getVaultFileContent,
  getVaultFileTree,
  importVaultFile,
  renameVaultPath,
  resetVaultFileSession,
} from "../../../testing/fileSystem";

const VAULT = "folder-import-policy";

function importRelativeTree(
  files: readonly { relativePath: string; content: string }[],
  baseParent = "/",
): Promise<{ paths: string[]; skipped: number }> {
  return (async () => {
    const paths: string[] = [];
    let skipped = 0;
    for (const file of files) {
      const destination = await resolveImportDestination(
        VAULT,
        baseParent,
        file.relativePath,
        ensureVaultFolder,
      );
      if (!destination) {
        skipped += 1;
        continue;
      }
      const path = importVaultFile(
        VAULT,
        destination.parentPath,
        destination.fileName,
        file.content,
      );
      if (!path) {
        skipped += 1;
        continue;
      }
      paths.push(path);
    }
    return { paths, skipped };
  })();
}

describe("folder import name policy", () => {
  beforeEach(() => {
    resetVaultFileSession(VAULT);
  });

  it("keeps original folder and file names when they are already universal", async () => {
    const { paths, skipped } = await importRelativeTree([
      { relativePath: "Viagem  2026/fotos/praia.jpg", content: "img-a" },
      { relativePath: "Viagem  2026/fotos/mar.jpg", content: "img-b" },
      { relativePath: "Viagem  2026/ok.md", content: "ok" },
    ]);

    expect(skipped).toBe(0);
    expect(paths).toEqual([
      "/Viagem  2026/fotos/praia.jpg",
      "/Viagem  2026/fotos/mar.jpg",
      "/Viagem  2026/ok.md",
    ]);
    expect(findNode(getVaultFileTree(VAULT), "/Viagem  2026")?.type).toBe("folder");
    expect(getVaultFileContent(VAULT, "/Viagem  2026/ok.md")?.content).toBe("ok");
  });

  it("makes only names a system cannot hold portable, and joins the folder they share", async () => {
    const { paths, skipped } = await importRelativeTree([
      { relativePath: "Notes: 2026/dia 1.md", content: "one" },
      { relativePath: "Notes: 2026/dia 2.md", content: "two" },
      { relativePath: "Notes| 2026/extra.md", content: "three" },
    ]);

    expect(skipped).toBe(0);
    expect(paths).toEqual([
      "/Notes_ 2026/dia 1.md",
      "/Notes_ 2026/dia 2.md",
      "/Notes_ 2026/extra.md",
    ]);
    expect(findNode(getVaultFileTree(VAULT), "/Notes: 2026")).toBeNull();
    expect(findNode(getVaultFileTree(VAULT), "/Notes| 2026")).toBeNull();
    expect(findNode(getVaultFileTree(VAULT), "/Notes_ 2026")?.children?.map((c) => c.name)).toEqual(
      ["dia 1.md", "dia 2.md", "extra.md"],
    );
  });

  it("keeps unicode, punctuation that every OS allows, and leading-dot names", async () => {
    const { paths, skipped } = await importRelativeTree([
      { relativePath: "São Paulo/mês 1.txt", content: "a" },
      { relativePath: "São Paulo/it's ok.md", content: "b" },
      { relativePath: "São Paulo/.env", content: "c" },
      { relativePath: "São Paulo/report (final).md", content: "d" },
    ]);

    expect(skipped).toBe(0);
    expect(paths).toEqual([
      "/São Paulo/mês 1.txt",
      "/São Paulo/it's ok.md",
      "/São Paulo/.env",
      "/São Paulo/report (final).md",
    ]);
  });

  it("marks Windows device names and numbers names equal once portable", async () => {
    const { paths, skipped } = await importRelativeTree([
      { relativePath: "pack/CON.txt", content: "con" },
      { relativePath: "pack/file?.md", content: "q" },
      { relativePath: "pack/file|.md", content: "p" },
    ]);

    expect(skipped).toBe(0);
    expect(paths).toEqual(["/pack/CON_.txt", "/pack/file_.md", "/pack/file__2.md"]);
    expect(getVaultFileContent(VAULT, "/pack/file_.md")?.content).toBe("q");
    expect(getVaultFileContent(VAULT, "/pack/file__2.md")?.content).toBe("p");
  });

  it("does not create empty folders that were never listed as file ancestors", async () => {
    await importRelativeTree([{ relativePath: "keep/a.md", content: "x" }]);
    expect(findNode(getVaultFileTree(VAULT), "/keep")).not.toBeNull();
    expect(findNode(getVaultFileTree(VAULT), "/empty")).toBeNull();
  });

  it("numbers a file named as Upriv's own, as a name already taken", async () => {
    const { paths, skipped } = await importRelativeTree([
      { relativePath: ".upriv-workspace.json", content: "{}" },
      { relativePath: "readme.md", content: "hi" },
    ]);
    expect(skipped).toBe(0);
    expect(paths).toEqual(["/.upriv-workspace_2.json", "/readme.md"]);
    expect(findNode(getVaultFileTree(VAULT), "/.upriv-workspace.json")).toBeNull();
  });

  it("expands ancestors using portable folder names", () => {
    expect(foldersToExpandOnImport("/", "Notes: 2026/a.md")).toEqual(["/", "/Notes_ 2026"]);
    expect(foldersToExpandOnImport("/", "Viagem  2026/fotos/a.jpg")).toEqual([
      "/",
      "/Viagem  2026",
      "/Viagem  2026/fotos",
    ]);
  });

  it("imports a name with a backslash as one file, not as folders", async () => {
    const { paths, skipped } = await importRelativeTree([
      { relativePath: "Viagem  2026/fotos\\praia.jpg", content: "img" },
    ]);
    expect(skipped).toBe(0);
    expect(paths).toEqual(["/Viagem  2026/fotos_praia.jpg"]);
  });

  it("refuses a name a person types that a system cannot hold", () => {
    expect(createVaultFile(VAULT, "/", "a/b.md")).toBeNull();
    expect(createVaultFolder(VAULT, "/", "a\\b")).toBeNull();
    const path = createVaultFile(VAULT, "/", "ok.md");
    expect(renameVaultPath(VAULT, path!, "bad:name.md")).toBeNull();
    expect(findNode(getVaultFileTree(VAULT), "/ok.md")?.type).toBe("file");
  });

  it("makes an imported name portable, so joinPath cannot invent extra segments", () => {
    expect(ensureVaultFolder(VAULT, "/", "Notes: x")).toBe("/Notes_ x");
    expect(importVaultFile(VAULT, "/", "a/b.md", "x")).toBe("/a_b.md");
    expect(importVaultFile(VAULT, "/", "file?.md", "x")).toBe("/file_.md");
  });

  it("keeps double spaces when creating a file", () => {
    expect(createVaultFile(VAULT, "/", "My  Notes.md")).toBe("/My  Notes.md");
  });
});

describe("sourceFolderOf", () => {
  it("is the chosen folder for a file inside one", () => {
    expect(sourceFolderOf("/home/a/Trip/day0/x.jpg", "Trip/day0/x.jpg")).toBe("/home/a/Trip");
    expect(sourceFolderOf("/mnt/usb/Photos/y.jpg", "Photos/y.jpg")).toBe("/mnt/usb/Photos");
    expect(sourceFolderOf("C:\\Users\\a\\Trip\\x.jpg", "Trip/x.jpg")).toBe("C:\\Users\\a\\Trip");
  });

  it("is the folder a file chosen alone sits in", () => {
    expect(sourceFolderOf("/home/a/x.jpg", "x.jpg")).toBe("/home/a");
    expect(sourceFolderOf("C:\\Users\\a\\x.jpg", "x.jpg")).toBe("C:\\Users\\a");
    expect(sourceFolderOf("/home/a/x\\y.jpg", "x\\y.jpg")).toBe("/home/a");
  });

  it("keeps a drive's or the system's root", () => {
    expect(sourceFolderOf("/x.jpg", "x.jpg")).toBe("/");
    expect(sourceFolderOf("D:\\x.jpg", "x.jpg")).toBe("D:\\");
    expect(sourceFolderOf("/Trip/x.jpg", "Trip/x.jpg")).toBe("/Trip");
  });
});

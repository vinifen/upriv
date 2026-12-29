import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import importList from "../../../shared/src/domain/vault-create/import-list.json";
import {
  BLOCKED_LIST_MAX,
  classifyDroppedPath,
  statDroppedImportPaths,
  statListFitsInFreeMemory,
} from "../droppedImport";

/** Windows refuses symlink creation without Developer Mode. The check still runs on Linux. */
async function symlinkOrSkip(target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "EPERM") return false;
    throw error;
  }
}

describe("classifyDroppedPath", () => {
  it("distinguishes a file, a folder, a symlink, and a missing path", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
    try {
      const file = path.join(dir, "note.txt");
      const folder = path.join(dir, "Photos");
      const real = path.join(dir, "real.txt");
      await fs.writeFile(file, "hi");
      await fs.mkdir(folder);
      await fs.writeFile(real, "secret");
      const link = path.join(dir, "link");
      const linked = await symlinkOrSkip(folder, link);
      expect(await classifyDroppedPath(file)).toBe("file");
      expect(await classifyDroppedPath(folder)).toBe("directory");
      if (linked) expect(await classifyDroppedPath(link)).toBe("other");
      expect(await classifyDroppedPath(path.join(dir, "missing"))).toBe("other");
      expect(await classifyDroppedPath("")).toBe("other");
      expect(await classifyDroppedPath("notes.txt")).toBe("other");
      expect(await classifyDroppedPath(1)).toBe("other");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("statDroppedImportPaths", () => {
  it("reports a missing root separately from an empty directory", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
    try {
      const empty = path.join(dir, "empty");
      const file = path.join(dir, "note.txt");
      const missing = path.join(dir, "missing.txt");
      await fs.mkdir(empty);
      await fs.writeFile(file, "hi");
      const result = await statDroppedImportPaths([empty, file, missing]);
      expect(result.files.map((row) => row.relativePath)).toEqual(["note.txt"]);
      expect(result.folders).toEqual(["empty"]);
      expect(result.unreadable).toEqual([{ osPath: missing, reason: "missing" }]);
      expect(result.blocked).toEqual([]);
      expect(result.truncated).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("lists every file however deep its folder is", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
    try {
      const deep = Array.from({ length: 40 }, () => "z");
      await fs.mkdir(path.join(dir, ...deep), { recursive: true });
      await fs.writeFile(path.join(dir, "top.txt"), "ok");
      await fs.writeFile(path.join(dir, ...deep, "deep.txt"), "ok");
      const result = await statDroppedImportPaths([dir]);
      const root = path.basename(dir);
      expect(result.files.map((row) => row.relativePath).sort()).toEqual([
        `${root}/top.txt`,
        `${root}/${deep.join("/")}/deep.txt`,
      ]);
      // Each folder after its parent, with the dropped one first.
      expect(result.folders).toEqual(
        [root, ...deep].map((_, depth, all) => all.slice(0, depth + 1).join("/")),
      );
      expect(result.truncated).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // Windows holds neither a space at the end of a name nor a backslash in one.
  it.runIf(process.platform !== "win32")(
    "takes each name as it is on the disk, its spaces and backslashes too",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
      try {
        const names = ["note.txt", "note.txt ", "a\\b.txt"];
        for (const name of names) await fs.writeFile(path.join(dir, name), name);
        const result = await statDroppedImportPaths(names.map((name) => path.join(dir, name)));
        expect(result.files.map((row) => [row.relativePath, row.size])).toEqual(
          names.map((name) => [name, name.length]),
        );
        expect(await classifyDroppedPath(path.join(dir, "note.txt "))).toBe("file");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("skips a link inside a dropped folder, and names a dropped link", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
    try {
      const real = path.join(dir, "real.txt");
      await fs.writeFile(real, "secret");
      const link = path.join(dir, "link.txt");
      if (!(await symlinkOrSkip(real, link))) return;
      const inside = await statDroppedImportPaths([dir]);
      expect(inside.files.map((row) => row.relativePath)).toEqual([
        `${path.basename(dir)}/real.txt`,
      ]);
      expect(inside.blocked).toEqual([]);
      const dropped = await statDroppedImportPaths([link, real]);
      expect(dropped.files.map((row) => row.relativePath)).toEqual(["real.txt"]);
      expect(dropped.blocked).toEqual([{ path: "link.txt", reason: "link" }]);
      expect(dropped.blockedCount).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // Root reads every file, and Windows has neither modes nor sockets on disk.
  const asOwner = process.platform !== "win32" && process.getuid?.() !== 0;

  it.runIf(asOwner)(
    "names a file it cannot read, a folder it cannot list, and a socket, with why",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
      const locked = path.join(dir, "db");
      const server = net.createServer();
      try {
        await fs.writeFile(path.join(dir, "ok.txt"), "ok");
        await fs.writeFile(path.join(dir, "secret.txt"), "no");
        await fs.chmod(path.join(dir, "secret.txt"), 0o000);
        await fs.mkdir(locked);
        await fs.writeFile(path.join(locked, "inside.txt"), "no");
        await fs.chmod(locked, 0o000);
        await new Promise<void>((resolve) => server.listen(path.join(dir, "agent.sock"), resolve));
        const result = await statDroppedImportPaths([dir]);
        const root = path.basename(dir);
        expect(result.files.map((row) => row.relativePath)).toEqual([`${root}/ok.txt`]);
        expect([...result.blocked].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
          { path: `${root}/agent.sock`, reason: "special" },
          { path: `${root}/db`, reason: "permission" },
          { path: `${root}/secret.txt`, reason: "permission" },
        ]);
        expect(result.blockedCount).toBe(3);
        expect(result.truncated).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.chmod(locked, 0o700).catch(() => undefined);
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  // Linux keeps a name as bytes; the other systems keep every name as text.
  it.runIf(process.platform === "linux")(
    "says that a file's or a folder's name is what cannot be read",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
      const named = (bytes: number[]) =>
        Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(bytes), Buffer.from(".txt")]);
      try {
        await fs.writeFile(path.join(dir, "ok.txt"), "ok");
        // `caf\xe9.txt`, as an old archive or an old system wrote it.
        await fs.writeFile(named([0x63, 0x61, 0x66, 0xe9]), "old");
        await fs.mkdir(named([0xff]));
        // A name that holds the replacement character itself is text.
        await fs.writeFile(path.join(dir, "odd\uFFFD.txt"), "odd");
        const root = path.basename(dir);
        const result = await statDroppedImportPaths([dir]);
        expect(result.files.map((row) => row.relativePath).sort()).toEqual([
          `${root}/odd\uFFFD.txt`,
          `${root}/ok.txt`,
        ]);
        expect(result.blocked).toHaveLength(2);
        for (const name of ["\uFFFD.txt", "caf\uFFFD.txt"]) {
          expect(result.blocked).toContainEqual({ path: `${root}/${name}`, reason: "name" });
        }
        const one = path.join(dir, "caf\uFFFD.txt");
        expect((await statDroppedImportPaths([one])).unreadable).toEqual([
          { osPath: one, reason: "name" },
        ]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("lists a file whose name ends in a space", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
    try {
      const file = path.join(dir, "notes ");
      try {
        await fs.writeFile(file, "hi");
        await fs.lstat(file);
      } catch {
        return; // Windows keeps no such name.
      }
      const result = await statDroppedImportPaths([file]);
      expect(result.files).toEqual([{ relativePath: "notes ", osPath: file, size: 2 }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("names as many blocked items as the rest of Upriv", () => {
    expect(BLOCKED_LIST_MAX).toBe(importList.lineLimit);
  });

  it.runIf(asOwner)("counts every blocked item and names only the first ones", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upriv-drop-"));
    const total = importList.lineLimit + 2;
    try {
      for (let index = 0; index < total; index += 1) {
        const file = path.join(dir, `locked-${index}`);
        await fs.writeFile(file, "no");
        await fs.chmod(file, 0o000);
      }
      const result = await statDroppedImportPaths([dir]);
      expect(result.files).toEqual([]);
      expect(result.blockedCount).toBe(total);
      expect(result.blocked).toHaveLength(importList.lineLimit);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("statListFitsInFreeMemory", () => {
  it("accepts a path list while free memory covers the reserve and a renderer copy", () => {
    const ceiling = 8 * 1024 * 1024 * 1024;
    expect(statListFitsInFreeMemory(0, 400, 2 * 1024 * 1024 * 1024, ceiling)).toBe(true);
  });

  it("takes the few paths of a drop on a machine with little memory free", () => {
    const gib = 1024 * 1024 * 1024;
    expect(statListFitsInFreeMemory(0, 400, 1 * gib, 8 * gib)).toBe(true);
    expect(statListFitsInFreeMemory(0, 400, 2 * gib, 32 * gib)).toBe(true);
    expect(statListFitsInFreeMemory(0, 400, gib / 4, gib / 2)).toBe(true);
  });

  it("refuses another path when free memory is below the reserve", () => {
    const ceiling = 8 * 1024 * 1024 * 1024;
    expect(statListFitsInFreeMemory(0, 400, 32 * 1024 * 1024, ceiling)).toBe(false);
  });

  it("counts the path list twice, once in this process and once in the renderer", () => {
    const ceiling = 8 * 1024 * 1024 * 1024;
    const retained = 2 * 1024 * 1024 * 1024;
    expect(statListFitsInFreeMemory(retained, 100, 4 * 1024 * 1024 * 1024, ceiling)).toBe(false);
  });
});

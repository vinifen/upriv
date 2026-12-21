import fs from "node:fs";
import path from "node:path";

/** The processes under `root`: its children, theirs, and so on, from each process's `stat`. */
export function descendantPids(root: number, procDir = "/proc"): number[] {
  const children = new Map<number, number[]>();
  for (const name of fs.readdirSync(procDir)) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(path.join(procDir, name, "stat"), "utf8");
    } catch {
      continue;
    }
    // The name in parentheses may hold spaces and parentheses: the parent's
    // PID is the second field after the last ")".
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
  }
  const found = [...(children.get(root) ?? [])];
  for (let i = 0; i < found.length; i += 1) found.push(...(children.get(found[i]) ?? []));
  return found;
}

/**
 * Linux: a crash dump of `root` or a process under it holds none of its memory,
 * where the files the window shows sit decrypted. Each gets a `coredump_filter`
 * of 0, which every process it starts afterwards inherits, so a dump keeps the
 * registers and the list of mapped files only. A process that ended, or whose
 * filter is not this user's to write (the daemon, which writes no dump), is
 * passed over.
 */
export function keepMemoryOutOfCrashDumps(root: number, procDir = "/proc"): void {
  let children: number[] = [];
  try {
    children = descendantPids(root, procDir);
  } catch {
    console.warn("upriv: cannot enumerate child processes for dump filtering");
  }
  for (const pid of [root, ...children]) {
    try {
      fs.writeFileSync(path.join(procDir, String(pid), "coredump_filter"), "0");
    } catch {
      // Children may already be gone or have disabled dumps themselves.
      if (pid === root) console.warn("upriv: main process dump filter unavailable");
    }
  }
}

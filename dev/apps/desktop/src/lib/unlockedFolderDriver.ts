import type { DeviceSystem } from "@upriv/shared";

export type MountDriver = "winfsp" | "fuse";

/** Driver selection follows the running system, even without a device ID. */
export function unlockedFolderDriver(system: DeviceSystem | undefined): MountDriver | null {
  if (system === "windows") return "winfsp";
  if (system === "linux") return "fuse";
  return null;
}

import { ROW_NAME_MAX_CHARS } from "../folder-lists/types";
import { DEVICE_ID } from "./labels";
import type { DeviceInfo, DeviceLabel, DeviceRef, DeviceSystem, DeviceRegistry } from "./types";

const DEVICE_SYSTEMS = new Set<DeviceSystem>(["linux", "windows", "macos", "android", "ios"]);

export function parseDeviceSystem(value: unknown): DeviceSystem | null {
  return typeof value === "string" && DEVICE_SYSTEMS.has(value as DeviceSystem)
    ? (value as DeviceSystem)
    : null;
}

/** True for a phone: its folders are picked as grants, and it mounts no unlocked folder. */
export function isPhoneSystem(system: DeviceSystem): boolean {
  return system === "android" || system === "ios";
}

/** A device a record names, from its ID and its system; `null` when either is missing. */
export function parseDeviceRef(id: unknown, system: unknown): DeviceRef | null {
  const parsed = parseDeviceSystem(system);
  return typeof id === "string" && id && parsed ? { id, system: parsed } : null;
}

/** `device_info` result, or `null` when it is not one. */
export function parseDeviceInfo(raw: unknown): DeviceInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const system = parseDeviceSystem(body.system);
  const id = body.id === null || typeof body.id === "string" ? body.id : undefined;
  if (id === undefined || !system) return null;
  return { id, system };
}

/**
 * The `devices` registry of the data folder in use. A row that does not read
 * is left out; a nickname that does not read leaves the default name.
 */
export function parseDeviceRegistry(raw: unknown): DeviceRegistry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const names: Record<string, DeviceLabel> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!DEVICE_ID.test(id) || !value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    const system = parseDeviceSystem(row.system);
    const number = row.number;
    if (
      !system ||
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number < 1 ||
      number > 0xffffffff
    )
      continue;
    const name = typeof row.name === "string" && !/\p{Cc}/u.test(row.name) ? row.name.trim() : "";
    names[id] = {
      system,
      number,
      ...(name && Array.from(name).length <= ROW_NAME_MAX_CHARS ? { name } : {}),
    };
  }
  return names;
}

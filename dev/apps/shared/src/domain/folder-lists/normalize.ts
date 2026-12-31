import { parseDeviceSystem } from "../device";
import { settleGroup } from "./order";
import type { Choice, DeviceGroup, DeviceGroups, FolderListPolicy, FolderRow } from "./types";

/**
 * Read one list's device groups from core's wire, or a draft again. A group
 * that cannot be read is left out.
 */
export function parseDeviceGroups<F extends string>(
  raw: unknown,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  if (typeof raw !== "object" || raw === null) return {};
  const groups: DeviceGroups<F> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const group = parseGroup(value, policy);
    if (group) groups[id] = group;
  }
  return groups;
}

function parseGroup<F extends string>(
  raw: unknown,
  policy: FolderListPolicy<F>,
): DeviceGroup<F> | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const system = parseDeviceSystem(body.system);
  if (!system) return null;
  const rows = Array.isArray(body.rows) ? body.rows.flatMap(parseRow) : [];
  const highest = rows.reduce((top, row) => Math.max(top, row.number), 0);
  const next = typeof body.next_number === "number" ? body.next_number : 1;
  return settleGroup(
    {
      system,
      ...(typeof body.membership === "string" ? { membership: body.membership } : {}),
      order: Array.isArray(body.order)
        ? body.order.flatMap((choice) => parseChoice(choice, policy) ?? [])
        : [],
      next_number: Math.max(next, highest + 1),
      rows,
    },
    policy,
  );
}

function parseRow(raw: unknown): FolderRow[] {
  if (typeof raw !== "object" || raw === null) return [];
  const body = raw as Record<string, unknown>;
  if (typeof body.number !== "number" || typeof body.path !== "string") return [];
  return [
    {
      number: body.number,
      name: typeof body.name === "string" ? body.name : "",
      path: body.path,
      ...(typeof body.id === "string" ? { id: body.id } : {}),
      ...(body.renamed === true ? { renamed: true } : {}),
    },
  ];
}

function parseChoice<F extends string>(
  raw: unknown,
  policy: FolderListPolicy<F>,
): Choice<F> | null {
  if (typeof raw === "number") return raw;
  return policy.fixed.find((choice) => choice === raw) ?? null;
}

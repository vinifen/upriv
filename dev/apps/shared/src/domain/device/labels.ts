import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { DeviceSystem, DeviceRegistry } from "./types";

const DEVICE_SYSTEM_KEYS = {
  linux: "device.system.linux",
  windows: "device.system.windows",
  macos: "device.system.macos",
  android: "device.system.android",
  ios: "device.system.ios",
} as const satisfies Record<DeviceSystem, I18nKey>;

/** How many characters of a device's ID its name shows. */
export const DEVICE_TAG_CHARS = 5;

/** A device ID: 32 lowercase hex characters. A record of a run with no ID holds something else. */
export const DEVICE_ID = /^[0-9a-f]{32}$/;

/** The name of a device's system on screen. */
export function deviceSystemI18nKey(system: DeviceSystem): I18nKey {
  return DEVICE_SYSTEM_KEYS[system];
}

type Translate = (key: I18nKey, params?: I18nParams) => string;

/** The name a device has without a nickname: its system, numbered from 2 on ("Windows 2"). */
export function defaultDeviceName(system: DeviceSystem, number: number, t: Translate): string {
  const base = t(deviceSystemI18nKey(system));
  return number > 1 ? `${base} ${number}` : base;
}

/**
 * A device as the screen names it, from the registry of the data folder in
 * use: its nickname or default name, then the start of its ID ("Notebook ·
 * 7de42"). A label of another system is not this device's, so the system
 * alone names it. A device with no ID is named by its system alone.
 */
export function deviceName(
  id: string | null,
  system: DeviceSystem,
  deviceRegistry: DeviceRegistry,
  t: Translate,
): string {
  if (!id || !DEVICE_ID.test(id)) {
    return t("device.name_unknown", { device: t(deviceSystemI18nKey(system)) });
  }
  const label = deviceRegistry[id];
  const device =
    label?.system === system
      ? (label.name ?? defaultDeviceName(system, label.number, t))
      : t(deviceSystemI18nKey(system));
  return t("device.name", {
    device,
    tag: id.slice(0, DEVICE_TAG_CHARS),
  });
}

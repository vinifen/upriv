/** The system a device runs: core's `DeviceSystem`. */
export type DeviceSystem = "linux" | "windows" | "macos" | "android" | "ios";

/** `device_info`: this device as core knows it. */
export interface DeviceInfo {
  /**
   * The ID that names this device's group in every folder list, derived from
   * the OS machine ID (never the machine ID itself). `null` when neither the
   * OS nor the fallback file gives one for this run: the lists are then
   * neither used nor edited.
   */
  id: string | null;
  system: DeviceSystem;
}

/**
 * One `[devices.<id>]` of the data folder's `app_settings.toml`: the number its
 * system reserves for it while it has a saved group, and its nickname.
 */
export interface DeviceLabel {
  system: DeviceSystem;
  number: number;
  name?: string;
}

/** Every label of the data folder in use, by full device ID. */
export type DeviceRegistry = Readonly<Record<string, DeviceLabel>>;

/**
 * `device_rename`: a nickname for one device of the data folder in use. A
 * device with no saved group anywhere gets one empty group in `feature`.
 */
export interface DeviceEdit {
  activation: string;
  id: string;
  expected: DeviceLabel | null;
  name: string;
  feature: "backup_folders" | "unlocked_folders" | null;
}

/**
 * A device a record names: its ID (or the run that wrote it, while it had
 * none) and its system. The screen names it with `deviceName`.
 */
export interface DeviceRef {
  id: string;
  system: DeviceSystem;
}

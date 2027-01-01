/** The names Windows keeps for devices on every volume, as core `DEVICE_STEMS`. */
const DEVICE_STEMS: ReadonlySet<string> = new Set([
  ...["CON", "PRN", "AUX", "NUL"],
  ...["COM", "LPT"].flatMap((port) => [..."123456789¹²³"].map((number) => port + number)),
]);

/** Whether Windows reads `name` as a device, whatever follows its first dot (`nul.txt`). */
export function isWindowsReservedName(name: string): boolean {
  const [stem = ""] = name.split(".");
  return DEVICE_STEMS.has(stem.replace(/ +$/, "").toUpperCase());
}

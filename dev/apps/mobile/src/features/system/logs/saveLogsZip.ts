import { fromByteArray } from "base64-js";
import { zipSync } from "fflate";
import { getUprivCoreNative } from "upriv-core";
import { PHONE_DOWNLOADS } from "@/platform/native/phoneStorage";

/**
 * Saves a zip of the chosen log files where the person says, starting at
 * Downloads. False when the person goes back.
 */
export async function saveLogsZip(
  files: ReadonlyArray<{ filename: string; content: string }>,
  zipFilename: string,
): Promise<boolean> {
  const native = getUprivCoreNative();
  if (!native) throw new Error("no save screen in this build");
  const encoder = new TextEncoder();
  const zip = zipSync(
    Object.fromEntries(files.map((file) => [file.filename, encoder.encode(file.content)])),
  );
  return native.saveFile(PHONE_DOWNLOADS, zipFilename, "application/zip", fromByteArray(zip));
}

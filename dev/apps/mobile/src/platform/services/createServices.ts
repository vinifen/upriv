import type { AppServices } from "@upriv/shared";
import { isNativeBridgeAvailable } from "upriv-core";
import { createNativeServices } from "@/platform/native/createNativeServices";

/**
 * In-process Rust (`upriv-ffi`) when the Expo module is linked (a dev client,
 * a release). Expo Go, which only runs development bundles, gets services in
 * memory with demo vaults. They are required inside the `__DEV__` branch so a
 * release bundle does not carry them: there a missing core is an error.
 */
export function createServices(): AppServices {
  if (isNativeBridgeAvailable()) return createNativeServices();
  if (__DEV__) {
    const mocks = require("@/platform/mocks") as typeof import("@/platform/mocks");
    return mocks.createMobileMockServices();
  }
  throw new Error("Upriv's core is missing from this app. Install Upriv again.");
}

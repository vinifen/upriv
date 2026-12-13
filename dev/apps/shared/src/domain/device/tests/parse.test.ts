import { describe, expect, it } from "vitest";
import {
  deviceName,
  isPhoneSystem,
  parseDeviceInfo,
  parseDeviceSystem,
  parseDeviceRegistry,
} from "..";

const t = (key: string, params?: Record<string, string | number>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

describe("parseDeviceInfo", () => {
  it("reads this device as core reports it", () => {
    const id = "3f9c2a7d4e1b8c6f0a2d4e6f8a1b3c5d";
    expect(parseDeviceInfo({ id, system: "linux" })).toEqual({ id, system: "linux" });
    expect(parseDeviceInfo({ id: null, system: "android" })).toEqual({
      id: null,
      system: "android",
    });
  });

  it("refuses anything else", () => {
    expect(parseDeviceInfo(null)).toBeNull();
    expect(parseDeviceInfo({ id: 7, system: "linux" })).toBeNull();
    expect(parseDeviceInfo({ id: null, system: "beos" })).toBeNull();
    expect(parseDeviceInfo({ system: "linux" })).toBeNull();
  });
});

describe("deviceName", () => {
  const id = "3f9c2a7d4e1b8c6f0a2d4e6f8a1b3c5d";
  // System names as the English copy spells them.
  const named = (key: string, params?: Record<string, string | number>) =>
    key.startsWith("device.system.") ? key.slice("device.system.".length) : t(key, params);

  it("reserves the number behind a nickname and rejects mismatched systems", () => {
    const labels = parseDeviceRegistry({
      [id]: { system: "windows", number: 2, name: " Notebook " },
    });
    expect(deviceName(id, "windows", labels, named)).toContain("Notebook");
    expect(deviceName(id, "linux", labels, named)).not.toContain("Notebook");
    expect(deviceName(id, "windows", { [id]: { system: "windows", number: 2 } }, named)).toContain(
      "windows 2",
    );
    expect(parseDeviceRegistry({ [id]: { system: "windows", number: 4294967296 } })).toEqual({});
  });

  it("names a device that left no name by its system", () => {
    expect(deviceName(id, "linux", {}, t)).toBe(
      'device.name {"device":"device.system.linux","tag":"3f9c2"}',
    );
  });

  it("names a device with no ID by its system alone", () => {
    expect(deviceName(null, "android", {}, t)).toBe(
      'device.name_unknown {"device":"device.system.android"}',
    );
    expect(deviceName("run-0a1b2c", "windows", {}, t)).toBe(
      'device.name_unknown {"device":"device.system.windows"}',
    );
  });
});

describe("parseDeviceSystem", () => {
  it("knows the five systems, two of them phones", () => {
    for (const system of ["linux", "windows", "macos", "android", "ios"]) {
      expect(parseDeviceSystem(system)).toBe(system);
    }
    expect(parseDeviceSystem("Linux")).toBeNull();
    expect(isPhoneSystem("android")).toBe(true);
    expect(isPhoneSystem("windows")).toBe(false);
  });
});

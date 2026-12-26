import { describe, expect, it } from "vitest";
import {
  plainPlaceChanges,
  plainPlaceProblem,
  type AppUnlockedChoice,
  type DeviceGroups,
  type HereDevice,
  type PlainPlaceChoice,
  type VaultUnlockedChoice,
} from "../..";

const HERE: HereDevice = { id: "a".repeat(32), system: "linux" };

const APP: DeviceGroups<AppUnlockedChoice> = {
  [HERE.id]: {
    system: "linux",
    order: [1],
    next_number: 2,
    rows: [{ number: 1, name: "", path: "/mnt/ssd" }],
  },
};

const VAULT: DeviceGroups<VaultUnlockedChoice> = {
  [HERE.id]: {
    system: "linux",
    order: [1, "inherit"],
    next_number: 2,
    rows: [{ number: 1, name: "", path: "/media/usb" }],
  },
};

function problem(choice: "app_folder" | "vault_folder", path: string) {
  return plainPlaceProblem({
    choice,
    path,
    here: HERE,
    appUnlocked: APP,
    vaultUnlocked: VAULT,
    dataFolder: "/home/me/Upriv",
  });
}

describe("plainPlaceChanges", () => {
  const change = (choice: PlainPlaceChoice, path = "") =>
    plainPlaceChanges({ choice, path, here: HERE, appUnlocked: APP, vaultUnlocked: VAULT });

  it("puts the place chosen first in its list, and keeps the others below it", () => {
    expect(change("beside_data_folder")).toEqual({
      list: "app",
      changes: { groups: { [HERE.id]: { order: ["beside_data_folder", 1] } } },
    });
    expect(change("app_folder", " /home/me/Plain ")).toMatchObject({
      list: "app",
      changes: { groups: { [HERE.id]: { order: [2, 1], next_number: 3 } } },
    });
    expect(change("vault_folder", "/home/me/Plain")).toMatchObject({
      list: "vault",
      changes: { groups: { [HERE.id]: { order: [2, 1, "inherit"] } } },
    });
  });
});

describe("plainPlaceProblem", () => {
  it("lets a new folder through on either list", () => {
    expect(problem("app_folder", "/home/me/Plain")).toBeNull();
    expect(problem("vault_folder", "/home/me/Plain")).toBeNull();
  });

  it("is empty while nothing is typed", () => {
    expect(problem("app_folder", "  ")).toBe("empty");
  });

  it("refuses what core refuses for that row", () => {
    expect(problem("vault_folder", "relative/path")).toBe("not_absolute");
    expect(problem("app_folder", "/home/me/Upriv/.upriv/vaults")).toBe("reserved");
  });

  it("refuses a folder already in that list, and only that list", () => {
    expect(problem("app_folder", "/mnt/ssd/")).toBe("duplicate");
    expect(problem("vault_folder", "/mnt/ssd")).toBeNull();
    expect(problem("vault_folder", "/media/usb")).toBe("duplicate");
  });

  it("refuses the data folder and Beside the data folder in the app's list", () => {
    expect(problem("app_folder", "/home/me/Upriv")).toBe("duplicate");
    expect(problem("app_folder", "/home/me/Upriv/upriv-unlocked")).toBe("duplicate");
    expect(problem("vault_folder", "/home/me/Upriv")).toBeNull();
  });
});

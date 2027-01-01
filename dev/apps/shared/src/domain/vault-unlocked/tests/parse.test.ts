import { describe, expect, it } from "vitest";
import { parseUnlockedDestination } from "..";

describe("parseUnlockedDestination", () => {
  it("reads each outcome core answers", () => {
    expect(parseUnlockedDestination({ outcome: "off" })).toEqual({ outcome: "off" });
    expect(parseUnlockedDestination({ outcome: "unset" })).toEqual({ outcome: "unset" });
    expect(
      parseUnlockedDestination({
        outcome: "folder",
        path: "/media/usb/upriv-unlocked/Notes",
        class: "removable",
        skipped: {
          choice: { kind: "row", number: 1, place: 1, name: "Disk A", path: "/mnt/Disk-A" },
          reason: "missing",
        },
      }),
    ).toEqual({
      outcome: "folder",
      path: "/media/usb/upriv-unlocked/Notes",
      class: "removable",
      skipped: {
        choice: { kind: "row", number: 1, place: 1, name: "Disk A", path: "/mnt/Disk-A" },
        reason: "missing",
      },
    });
    expect(
      parseUnlockedDestination({
        outcome: "unavailable",
        path: "/media/usb/upriv-unlocked",
        reason: "missing",
      }),
    ).toEqual({ outcome: "unavailable", path: "/media/usb/upriv-unlocked", reason: "missing" });
  });

  it("reads a mount point, which comes with no class", () => {
    expect(
      parseUnlockedDestination({
        outcome: "folder",
        path: "/home/me/upriv-unlocked/Notes",
        skipped: null,
      }),
    ).toEqual({
      outcome: "folder",
      path: "/home/me/upriv-unlocked/Notes",
      class: null,
      skipped: null,
    });
  });

  it("refuses what is not an answer", () => {
    expect(parseUnlockedDestination(null)).toBeNull();
    expect(parseUnlockedDestination({ outcome: "folder", path: "" })).toBeNull();
    expect(parseUnlockedDestination({ outcome: "later" })).toBeNull();
    expect(parseUnlockedDestination({ path: "/x" })).toBeNull();
  });
});

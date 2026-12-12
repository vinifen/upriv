import { describe, expect, it } from "vitest";
import { parseVaultDiskUsage } from "../diskUsage";

describe("parseVaultDiskUsage", () => {
  it("reads the sizes and what waits to be erased", () => {
    expect(
      parseVaultDiskUsage({
        storeBytes: 2048,
        unclaimedBytes: 64,
        filesBytes: 1500,
        erasingItems: 2,
        erasingBytes: 300,
      }),
    ).toEqual({
      storeBytes: 2048,
      unclaimedBytes: 64,
      filesBytes: 1500,
      erasing: { items: 2, bytes: 300 },
    });
  });

  it("reads counts it lacks as zero, and refuses an answer with no sizes", () => {
    expect(parseVaultDiskUsage({ storeBytes: 1, unclaimedBytes: 0, filesBytes: null })).toEqual({
      storeBytes: 1,
      unclaimedBytes: 0,
      filesBytes: null,
      erasing: { items: 0, bytes: 0 },
    });
    expect(parseVaultDiskUsage({ unclaimedBytes: 0 })).toBeNull();
    expect(parseVaultDiskUsage(null)).toBeNull();
  });
});

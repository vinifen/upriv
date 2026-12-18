import { describe, expect, it } from "vitest";
import { colorsForTheme } from "@upriv/shared";
import { vaultToneBadgeColors, vaultToneIconColors, vaultToneRowSurface } from "../vault-status";

const colors = colorsForTheme("dark");

describe("vault tone colors", () => {
  it("lays each kind of work over its own badge and circle", () => {
    expect(vaultToneIconColors("open", colors)).toEqual({
      background: colors.vaultOpenIconBg,
      foreground: colors.vaultStatusOpen,
    });
    expect(vaultToneBadgeColors("recovering", colors)).toEqual({
      background: colors.vaultRecoveryBadgeBg,
      foreground: colors.vaultStatusRecovery,
    });
    expect(vaultToneBadgeColors("erase", colors)).toEqual({
      background: colors.vaultEraseBadgeBg,
      foreground: colors.vaultStatusErase,
    });
    expect(vaultToneIconColors("outbound", colors)).toEqual({
      background: colors.vaultOutboundIconBg,
      foreground: colors.vaultStatusOutbound,
    });
  });

  it("keeps closed and waiting gray", () => {
    for (const tone of ["closed", "waiting"] as const) {
      expect(vaultToneBadgeColors(tone, colors)).toEqual({
        background: colors.surfaceContainerHighest,
        foreground: colors.onSurfaceVariant,
      });
    }
  });

  it("marks the row edge with the badge's color, and none while closed", () => {
    for (const tone of ["open", "recovery", "lifecycle", "intake", "keys"] as const) {
      expect(vaultToneRowSurface(tone, colors).borderLeftColor).toBe(
        vaultToneBadgeColors(tone, colors).foreground,
      );
    }
    expect(vaultToneRowSurface("closed", colors).borderLeftColor).toBe("transparent");
  });

  it("dims a row slightly only while its work runs", () => {
    expect(vaultToneRowSurface("intake", colors).opacity).toBe(0.95);
    expect(vaultToneRowSurface("waiting", colors).opacity).toBe(0.95);
    for (const tone of ["open", "closed", "recovery"] as const) {
      expect(vaultToneRowSurface(tone, colors).opacity).toBeUndefined();
    }
  });
});

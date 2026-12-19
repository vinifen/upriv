import { describe, expect, it } from "vitest";
import { THEME_PALETTES } from "../palettes";

/** WCAG relative luminance of `hex`, laid at `alpha` over `base`. */
function luminance(hex: string, base = "#000000", alpha = 1) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const channel = (rgb: string) => parseInt(rgb.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    const value = channel(hex) * alpha + channel(base) * (1 - alpha);
    return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}

function contrast(a: number, b: number) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The color and alpha of a `#RRGGBBAA` background. */
function layer(hex: string) {
  return { color: hex.slice(0, 7), alpha: parseInt(hex.slice(7, 9), 16) / 255 };
}

const TONES = ["Open", "Recovery", "Lifecycle", "Intake", "Outbound", "Keys", "Erase"] as const;

for (const [theme, palette] of Object.entries(THEME_PALETTES)) {
  describe(`the ${theme} vault tones`, () => {
    for (const tone of TONES) {
      it(`${tone} stays legible on the row and on its badge`, () => {
        const color = palette[`vaultStatus${tone}`];
        const badge = layer(palette[`vault${tone}BadgeBg`]);
        expect(badge.color).toBe(color);
        for (const base of [palette.surfaceContainer, palette.surfaceRowHover]) {
          expect(contrast(luminance(color), luminance(base))).toBeGreaterThanOrEqual(3);
          const behind = luminance(badge.color, base, badge.alpha);
          expect(contrast(luminance(color), behind)).toBeGreaterThanOrEqual(4.5);
        }
      });

      it(`${tone} fills its circle with its own color`, () => {
        expect(layer(palette[`vault${tone}IconBg`]).color).toBe(palette[`vaultStatus${tone}`]);
      });
    }

    it("lays every kind of work over its badge and circle as open does", () => {
      for (const tone of ["Lifecycle", "Intake", "Outbound", "Keys", "Erase"] as const) {
        expect(layer(palette[`vault${tone}BadgeBg`]).alpha).toBe(
          layer(palette.vaultOpenBadgeBg).alpha,
        );
        expect(layer(palette[`vault${tone}IconBg`]).alpha).toBe(
          layer(palette.vaultOpenIconBg).alpha,
        );
      }
    });

    it("gives every kind of work a hue of its own", () => {
      const hues = TONES.map((tone) => palette[`vaultStatus${tone}`].toLowerCase());
      expect(new Set(hues).size).toBe(TONES.length);
    });
  });
}

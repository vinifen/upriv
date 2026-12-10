import { describe, expect, it } from "vitest";
import {
  anchoredImageScroll,
  clampImageZoom,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_STEPS,
  imageCloseUpScale,
  imageFitScale,
  imageScale,
  imageStart,
  placeImage,
  stepImageZoom,
} from "../imageZoom";

describe("image fit", () => {
  it("shrinks an image larger than the view to fit it whole", () => {
    expect(imageFitScale({ width: 4000, height: 3000 }, { width: 800, height: 800 })).toBe(0.2);
    expect(imageFitScale({ width: 1000, height: 4000 }, { width: 800, height: 800 })).toBe(0.2);
  });

  it("never enlarges an image smaller than the view", () => {
    expect(imageFitScale({ width: 64, height: 64 }, { width: 800, height: 600 })).toBe(1);
  });

  it("reads a size not known yet as 1", () => {
    expect(imageFitScale({ width: 0, height: 0 }, { width: 800, height: 600 })).toBe(1);
    expect(imageFitScale({ width: 4000, height: 3000 }, { width: 0, height: 600 })).toBe(1);
    expect(imageFitScale({ width: Number.NaN, height: 3 }, { width: 800, height: 600 })).toBe(1);
  });

  it("shows Fit at the fit scale and a number at itself", () => {
    expect(imageScale("fit", 0.2)).toBe(0.2);
    expect(imageScale(1.5, 0.2)).toBe(1.5);
  });
});

describe("image zoom", () => {
  it("reads a scale at or below the fit scale as Fit, so an image never zooms out past fitted", () => {
    expect(clampImageZoom(0.2, 0.2)).toBe("fit");
    expect(clampImageZoom(0.05, 0.2)).toBe("fit");
    expect(clampImageZoom(Number.NaN, 0.2)).toBe("fit");
    expect(clampImageZoom(0.20001, 0.2)).toBe("fit");
    expect(clampImageZoom(0.3, 0.2)).toBe(0.3);
  });

  it("keeps a scale at most the largest zoom, to two decimals", () => {
    expect(clampImageZoom(40, 0.2)).toBe(IMAGE_ZOOM_MAX);
    expect(clampImageZoom(1.23456, 0.2)).toBe(1.23);
  });

  it("steps from Fit to the first step above it, and back down to Fit", () => {
    expect(stepImageZoom("fit", 1, 0.2)).toBe(0.25);
    expect(stepImageZoom(0.25, -1, 0.2)).toBe("fit");
    expect(stepImageZoom("fit", -1, 0.2)).toBe("fit");
    expect(stepImageZoom(0.4, -1, 0.2)).toBe(0.25);
    expect(stepImageZoom(0.4, 1, 0.2)).toBe(0.5);
  });

  it("steps down to Fit from the smallest step when Fit is smaller still", () => {
    expect(stepImageZoom(0.1, -1, 0.02)).toBe("fit");
    expect(stepImageZoom("fit", 1, 0.02)).toBe(0.1);
  });

  it("steps from Fit of a small image straight to the step above 1", () => {
    expect(stepImageZoom("fit", 1, 1)).toBe(1.5);
    expect(stepImageZoom(1.5, -1, 1)).toBe("fit");
  });

  it("stays at the largest step", () => {
    expect(stepImageZoom(IMAGE_ZOOM_MAX, 1, 0.2)).toBe(IMAGE_ZOOM_MAX);
    expect(IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]).toBe(IMAGE_ZOOM_MAX);
  });

  it("goes from Fit to one image pixel per pixel, or to twice that when Fit shows it so", () => {
    expect(imageCloseUpScale(0.2)).toBe(1);
    expect(imageCloseUpScale(1)).toBe(2);
  });
});

describe("image scroll", () => {
  it("centers an image smaller than the view and starts a larger one at the view's start", () => {
    expect(imageStart(800, 200)).toBe(300);
    expect(imageStart(800, 1600)).toBe(0);
  });

  it("keeps the image point under the pointer while the scale changes", () => {
    const axis = { scroll: 100, pointer: 250, view: 500, natural: 1000 };
    const scroll = anchoredImageScroll(axis, 1, 2);
    // At scale 1 the pointer is over image pixel 350; at scale 2 that pixel sits at 700.
    expect(scroll + axis.pointer).toBe(700);
  });

  it("keeps the point under the pointer when the image grows past a view it was centered in", () => {
    // 200 wide in a view of 800: it starts at 300, and the pointer at 400 is over pixel 100.
    const axis = { scroll: 0, pointer: 400, view: 800, natural: 200 };
    const scroll = anchoredImageScroll(axis, 1, 8);
    expect(scroll + axis.pointer).toBe(800);
  });

  it("scrolls only as far as the image at the new scale allows", () => {
    const axis = { scroll: 0, pointer: 0, view: 500, natural: 1000 };
    expect(anchoredImageScroll({ ...axis, pointer: 500, scroll: 500 }, 1, 4)).toBe(3500);
    expect(anchoredImageScroll({ ...axis, pointer: 10 }, 1, 0.25)).toBe(0);
    expect(anchoredImageScroll({ ...axis, scroll: 500, pointer: 500 }, 1, 0.5)).toBe(0);
  });
});

describe("image placement", () => {
  const center = { x: 0, y: 0 };
  const view = { width: 400, height: 400 };

  it("keeps an image no larger than the view centered", () => {
    const small = { width: 300, height: 400 };
    const placed = placeImage({ scale: 1, x: 0, y: 0 }, 1, center, { x: 120, y: -90 }, small, view);
    expect(placed).toEqual({ scale: 1, x: 0, y: 0 });
    expect(Object.is(placed.x, 0)).toBe(true);
  });

  it("pans a larger image only as far as keeps its edges outside the view", () => {
    const large = { width: 600, height: 600 };
    const start = { scale: 1, x: 0, y: 0 };
    expect(placeImage(start, 1, center, { x: 30, y: -20 }, large, view)).toEqual({
      scale: 1,
      x: 30,
      y: -20,
    });
    expect(placeImage(start, 1, center, { x: 500, y: -500 }, large, view)).toEqual({
      scale: 1,
      x: 100,
      y: -100,
    });
  });

  it("keeps the point at the fingers under them while the image grows", () => {
    // Fingers 100 right of center over an image panned 20 right hold the image
    // point 80 right of its center; doubled, that point sits 160 from it.
    const large = { width: 2000, height: 2000 };
    const placed = placeImage(
      { scale: 1, x: 20, y: 0 },
      2,
      { x: 100, y: 0 },
      { x: 100, y: 0 },
      large,
      view,
    );
    expect(placed.scale).toBe(2);
    expect(placed.x + 160).toBe(100);
    expect(placed.y).toBe(0);
  });

  it("moves the image with fingers that move", () => {
    const large = { width: 2000, height: 2000 };
    const start = { scale: 1, x: 20, y: 10 };
    expect(placeImage(start, 1, { x: 100, y: 0 }, { x: 130, y: -25 }, large, view)).toEqual({
      scale: 1,
      x: 50,
      y: -15,
    });
  });

  it("zooms around the view's center keeping the middle in place", () => {
    const large = { width: 2000, height: 2000 };
    expect(placeImage({ scale: 1, x: 40, y: -40 }, 0.5, center, center, large, view)).toEqual({
      scale: 0.5,
      x: 20,
      y: -20,
    });
  });
});

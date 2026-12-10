/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anchoredImageScroll } from "@upriv/shared";
import { I18nProvider } from "@/i18n";
import { ImageViewer } from "../image/ImageViewer";

const VIEW = { width: 400, height: 300 };
/** A 2000 × 1000 image in a 400 × 300 view, 16 px inside its edges: (400 − 32) / 2000. */
const FIT = 0.184;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(VIEW.width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(VIEW.height);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
});

function viewer(active: boolean) {
  return createElement(I18nProvider, {
    locale: "en",
    children: createElement(ImageViewer, {
      vaultName: "Personal",
      path: "/photos/beach.png",
      src: "data:image/png;base64,AAAA",
      name: "beach.png",
      active,
    }),
  });
}

/** Resizes the image area to `width` × `height` and tells its observer. */
function observeResizes(): (width: number, height: number) => void {
  const observers: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  return (width, height) => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
    act(() => observers.forEach((notify) => notify()));
  };
}

function fakeFullscreen(frame: HTMLElement) {
  frame.requestFullscreen = vi.fn(async () => {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: frame });
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  const exitFullscreen = vi.fn(async () => {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  Object.defineProperty(document, "exitFullscreen", {
    configurable: true,
    value: exitFullscreen,
  });
  return exitFullscreen;
}

async function renderImage(natural = { width: 2000, height: 1000 }) {
  const view = render(viewer(true));
  const image = await waitFor(() => {
    const found = view.container.querySelector("img");
    if (!found) throw new Error("no image yet");
    return found;
  });
  Object.defineProperty(image, "naturalWidth", { value: natural.width });
  Object.defineProperty(image, "naturalHeight", { value: natural.height });
  fireEvent.load(image);
  const area = screen.getByRole("region", { name: "Preview beach.png" });
  const scroll = { left: 0, top: 0 };
  Object.defineProperty(area, "scrollLeft", {
    configurable: true,
    get: () => scroll.left,
    set: (value: number) => {
      scroll.left = value;
    },
  });
  Object.defineProperty(area, "scrollTop", {
    configurable: true,
    get: () => scroll.top,
    set: (value: number) => {
      scroll.top = value;
    },
  });
  return { image, area, scroll, setActive: (active: boolean) => view.rerender(viewer(active)) };
}

function firePointer(target: Element, type: string, clientX: number, clientY: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { clientX, clientY, pointerId: 1, button: 0, pointerType: "mouse" });
  act(() => {
    target.dispatchEvent(event);
  });
}

function wheel(target: Element, init: WheelEventInit) {
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("ImageViewer", () => {
  it("opens whole and centered", async () => {
    const { image } = await renderImage();
    expect(screen.getByText("18%")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fit image" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(image.style.width).toBe("368px");
    expect(image.style.height).toBe("184px");
    expect(image.style.left).toBe("16px");
    expect(image.style.top).toBe("58px");
    expect(image.draggable).toBe(false);
  });

  it("never shows a small image above 100% when whole", async () => {
    await renderImage({ width: 120, height: 80 });
    expect(screen.getByText("100%")).toBeTruthy();
  });

  it("gives an image with no size of its own the default object size", async () => {
    const { image } = await renderImage({ width: 0, height: 0 });
    expect(screen.getByText("100%")).toBeTruthy();
    expect(image.style.width).toBe("300px");
    expect(image.style.height).toBe("150px");
  });

  it("zooms in and out from the buttons around the middle, down to Fit", async () => {
    const { area, scroll } = await renderImage();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("25%")).toBeTruthy();
    expect(scroll.left).toBeCloseTo(
      anchoredImageScroll({ scroll: 0, pointer: 200, view: 400, natural: 2000 }, FIT, 0.25),
    );
    expect(area.className).toContain("cursor-grab");
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(screen.getByText("18%")).toBeTruthy();
    expect(area.className).not.toContain("cursor-grab");
  });

  it("goes back to the zoom it had on a second press of Fit", async () => {
    await renderImage();
    const fit = screen.getByRole("button", { name: "Fit image" });
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(fit.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(fit);
    expect(screen.getByText("18%")).toBeTruthy();
    fireEvent.click(fit);
    expect(screen.getByText("25%")).toBeTruthy();
  });

  it("zooms with Ctrl or ⌘ and the wheel around the pointer, and scrolls with the wheel alone", async () => {
    const { area, scroll } = await renderImage();
    const plain = wheel(area, { deltaY: -100, clientX: 300, clientY: 200 });
    expect(plain.defaultPrevented).toBe(false);
    expect(screen.getByText("18%")).toBeTruthy();

    const zoomed = wheel(area, { deltaY: -400, ctrlKey: true, clientX: 300, clientY: 200 });
    expect(zoomed.defaultPrevented).toBe(true);
    // e^(0.002 × 400) × 0.184 = 0.41
    expect(screen.getByText("41%")).toBeTruthy();
    expect(scroll.left).toBeCloseTo(
      anchoredImageScroll({ scroll: 0, pointer: 300, view: 400, natural: 2000 }, FIT, 0.41),
    );

    wheel(area, { deltaY: 400, metaKey: true, clientX: 300, clientY: 200 });
    expect(screen.getByText("18%")).toBeTruthy();
  });

  it("adds up small wheel steps until they move the zoom", async () => {
    const { area } = await renderImage();
    for (let step = 0; step < 6; step += 1) {
      wheel(area, { deltaY: -2, ctrlKey: true, clientX: 200, clientY: 150 });
    }
    // e^(0.002 × 12) × 0.184 = 0.1885
    expect(screen.getByText("19%")).toBeTruthy();
  });

  it("goes to 100% at the point of a double-click, and back to Fit", async () => {
    const { area, scroll } = await renderImage();
    fireEvent.doubleClick(area, { clientX: 300, clientY: 200 });
    expect(screen.getByText("100%")).toBeTruthy();
    expect(scroll.left).toBeCloseTo(
      anchoredImageScroll({ scroll: 0, pointer: 300, view: 400, natural: 2000 }, FIT, 1),
    );
    expect(scroll.top).toBeCloseTo(
      anchoredImageScroll({ scroll: 0, pointer: 200, view: 300, natural: 1000 }, FIT, 1),
    );
    fireEvent.doubleClick(area, { clientX: 300, clientY: 200 });
    expect(screen.getByText("18%")).toBeTruthy();
  });

  it("goes to 200% on a double-click when the whole image is not smaller than it is", async () => {
    await renderImage({ width: 100, height: 50 });
    fireEvent.doubleClick(screen.getByRole("region", { name: "Preview beach.png" }), {
      clientX: 200,
      clientY: 150,
    });
    expect(screen.getByText("200%")).toBeTruthy();
  });

  it("moves a zoomed image with a drag", async () => {
    const { area, scroll } = await renderImage();
    area.setPointerCapture = vi.fn();
    fireEvent.doubleClick(area, { clientX: 200, clientY: 150 });
    const start = { ...scroll };
    firePointer(area, "pointerdown", 200, 150);
    expect(area.setPointerCapture).toHaveBeenCalledWith(1);
    expect(area.className).toContain("cursor-grabbing");
    firePointer(area, "pointermove", 150, 120);
    expect(scroll).toEqual({ left: start.left + 50, top: start.top + 30 });
    firePointer(area, "pointerup", 150, 120);
    expect(area.className).not.toContain("cursor-grabbing");
    firePointer(area, "pointermove", 100, 100);
    expect(scroll).toEqual({ left: start.left + 50, top: start.top + 30 });
  });

  it("does not drag an image that fits", async () => {
    const { area, scroll } = await renderImage();
    area.setPointerCapture = vi.fn();
    firePointer(area, "pointerdown", 200, 150);
    firePointer(area, "pointermove", 150, 120);
    expect(area.setPointerCapture).not.toHaveBeenCalled();
    expect(scroll).toEqual({ left: 0, top: 0 });
  });

  it("shows the image whole again when the view grows past its zoom", async () => {
    const resize = observeResizes();
    await renderImage();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("25%")).toBeTruthy();

    // A hidden area has no room: the zoom stays.
    resize(0, 0);
    expect(screen.getByText("25%")).toBeTruthy();

    // (2000 − 32) / 2000 = 0.984: Fit is above 25%.
    resize(2000, 1500);
    expect(screen.getByText("98%")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fit image" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("100%")).toBeTruthy();
  });

  it("leaves full screen when its file manager is hidden", async () => {
    const { area, setActive } = await renderImage();
    const exitFullscreen = fakeFullscreen(area.parentElement!);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    });
    await act(async () => {
      setActive(false);
    });
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Full screen" })).toBeTruthy();
  });

  it("fills the screen with the image and its controls, and leaves it", async () => {
    const { area } = await renderImage();
    const frame = area.parentElement!;
    const exitFullscreen = fakeFullscreen(frame);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    });
    expect(frame.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(frame.contains(screen.getByRole("button", { name: "Zoom in" }))).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
    });
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Full screen" })).toBeTruthy();
  });
});

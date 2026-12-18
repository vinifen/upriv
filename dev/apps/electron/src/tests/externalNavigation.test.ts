import { describe, expect, it } from "vitest";
import {
  appPageKey,
  createLinkGestureGate,
  externalNavigationUrl,
  isSameAppPage,
  LINK_GESTURE_WINDOW_MS,
} from "../externalNavigation";

describe("externalNavigationUrl", () => {
  it("allows http, https, and mailto", () => {
    expect(externalNavigationUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(externalNavigationUrl("http://localhost")).toBe("http://localhost/");
    expect(externalNavigationUrl("mailto:a@b.com")).toBe("mailto:a@b.com");
  });

  it("rejects scripts, files, and credential URLs", () => {
    expect(externalNavigationUrl("javascript:alert(1)")).toBeNull();
    expect(externalNavigationUrl("data:text/html,hi")).toBeNull();
    expect(externalNavigationUrl("file:///etc/passwd")).toBeNull();
    expect(externalNavigationUrl("https://user:pw@example.com")).toBeNull();
    expect(externalNavigationUrl("https://example.com/a\\b")).toBeNull();
    expect(externalNavigationUrl("https://example.com/a b")).toBeNull();
    expect(externalNavigationUrl("https://example.com/a\nb")).toBeNull();
    expect(externalNavigationUrl("https://example.com/\u0000x")).toBeNull();
  });
});

describe("appPageKey and isSameAppPage", () => {
  it("matches the production index.html with query or hash, and rejects other file:// pages", () => {
    const prod = appPageKey("file:///opt/Upriv/resources/app.asar/renderer/index.html");
    expect(prod).toBe("file:///opt/Upriv/resources/app.asar/renderer/index.html");

    expect(isSameAppPage("file:///opt/Upriv/resources/app.asar/renderer/index.html", prod)).toBe(
      true,
    );
    expect(
      isSameAppPage("file:///opt/Upriv/resources/app.asar/renderer/index.html?v=1#top", prod),
    ).toBe(true);
    expect(isSameAppPage("file:///opt/Upriv/resources/app.asar/renderer/other.html", prod)).toBe(
      false,
    );
    expect(isSameAppPage("file:///tmp/attacker.html", prod)).toBe(false);
    expect(isSameAppPage("file:///etc/passwd", prod)).toBe(false);
  });

  it("matches the dev server root exactly and rejects userinfo or prefix tricks", () => {
    const dev = appPageKey("http://localhost:1420");
    expect(dev).toBe("http://localhost:1420/");

    expect(isSameAppPage("http://localhost:1420/", dev)).toBe(true);
    expect(isSameAppPage("http://localhost:1420/?reload=1#view", dev)).toBe(true);
    expect(isSameAppPage("http://localhost:1420/other", dev)).toBe(false);
    expect(isSameAppPage("http://localhost:14200/", dev)).toBe(false);
    expect(isSameAppPage("http://localhost:1420@evil.example/", dev)).toBe(false);
    expect(isSameAppPage("https://localhost:1420/", dev)).toBe(false);
  });

  it("rejects non-document schemes, malformed URLs, and unset app page", () => {
    expect(appPageKey("javascript:alert(1)")).toBeNull();
    expect(appPageKey("data:text/html,hi")).toBeNull();
    expect(appPageKey("about:blank")).toBeNull();
    expect(appPageKey("not a url")).toBeNull();
    expect(isSameAppPage("http://localhost:1420/", null)).toBe(false);
  });

  it("keeps the window and new windows off a media stream", () => {
    const stream = "upriv-media://stream/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const prod = appPageKey("file:///opt/Upriv/resources/app.asar/renderer/index.html");
    expect(appPageKey(stream)).toBeNull();
    expect(isSameAppPage(stream, prod)).toBe(false);
    expect(externalNavigationUrl(stream)).toBeNull();
  });
});

describe("createLinkGestureGate", () => {
  function clock(start = 1_000) {
    let at = start;
    return { now: () => at, advance: (ms: number) => (at += ms) };
  }

  it("opens no link before the person presses anything", () => {
    expect(createLinkGestureGate(clock().now).take()).toBe(false);
  });

  it("opens one link for each click or key press", () => {
    const time = clock();
    const gate = createLinkGestureGate(time.now);
    gate.note("mouseDown");
    gate.note("mouseUp");
    expect(gate.take()).toBe(true);
    expect(gate.take()).toBe(false);
    gate.note("rawKeyDown");
    expect(gate.take()).toBe(true);
    gate.note("touchEnd");
    expect(gate.take()).toBe(true);
  });

  it("does not count a move, a wheel, or a key release", () => {
    const gate = createLinkGestureGate(clock().now);
    gate.note("mouseMove");
    gate.note("mouseWheel");
    gate.note("keyUp");
    expect(gate.take()).toBe(false);
  });

  it("lets a press open a link for as long as the window lasts", () => {
    const time = clock();
    const gate = createLinkGestureGate(time.now);
    gate.note("mouseDown");
    time.advance(LINK_GESTURE_WINDOW_MS);
    expect(gate.take()).toBe(true);
    gate.note("mouseDown");
    time.advance(LINK_GESTURE_WINDOW_MS + 1);
    expect(gate.take()).toBe(false);
  });
});

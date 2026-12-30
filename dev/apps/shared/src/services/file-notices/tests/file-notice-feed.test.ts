import { describe, expect, it, vi } from "vitest";
import type { FileNotice } from "../../../domain/file-notices";
import { createFileNoticeFeed } from "../FileNoticeFeed";

const settings: FileNotice = { kind: "missing", file: "app_settings" };
const groups: FileNotice = { kind: "quarantined", file: "groups", renamedTo: "g.corrupt" };

describe("createFileNoticeFeed", () => {
  it("keeps what comes before anyone listens and hands it over once", () => {
    const feed = createFileNoticeFeed();
    feed.push([settings]);
    feed.push([]);
    feed.push([groups]);
    const listener = vi.fn();
    feed.subscribe(listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith([settings, groups]);
    const later = vi.fn();
    feed.subscribe(later);
    expect(later).not.toHaveBeenCalled();
  });

  it("hands each later push to the listener, and keeps it after the listener leaves", () => {
    const feed = createFileNoticeFeed();
    const listener = vi.fn();
    const leave = feed.subscribe(listener);
    feed.push([groups]);
    expect(listener).toHaveBeenCalledWith([groups]);
    leave();
    feed.push([settings]);
    expect(listener).toHaveBeenCalledTimes(1);
    const next = vi.fn();
    feed.subscribe(next);
    expect(next).toHaveBeenCalledWith([settings]);
  });
});

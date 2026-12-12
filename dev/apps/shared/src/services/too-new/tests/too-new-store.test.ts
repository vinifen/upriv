import { describe, expect, it, vi } from "vitest";
import type { TooNewFile } from "../../../domain/too-new";
import { createTooNewStore } from "../TooNewStore";

const settings: TooNewFile = { file: "settings", formatVersion: 2, readsUpTo: 1 };
const config: TooNewFile = { file: "config", vaultId: "notes", formatVersion: 3, readsUpTo: 1 };

describe("TooNewStore", () => {
  it("starts empty and keeps the latest set", () => {
    const store = createTooNewStore();
    expect(store.get()).toEqual([]);
    store.set([settings, config]);
    expect(store.get()).toEqual([settings, config]);
    store.set([config]);
    expect(store.get()).toEqual([config]);
  });

  it("tells its listeners only when the set differs", () => {
    const store = createTooNewStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set([settings]);
    const first = store.get();
    store.set([{ ...settings }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get()).toBe(first);
    store.set([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.set([config]);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

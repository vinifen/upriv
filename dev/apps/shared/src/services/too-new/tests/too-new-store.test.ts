import { describe, expect, it, vi } from "vitest";
import type { TooNewFile } from "../../../domain/too-new";
import { createTooNewStore } from "../TooNewStore";

const app: TooNewFile = { file: "app_settings", formatVersion: 2, readsUpTo: 1 };
const vault: TooNewFile = {
  file: "vault_settings",
  vaultId: "notes",
  formatVersion: 3,
  readsUpTo: 1,
};

describe("TooNewStore", () => {
  it("starts empty and keeps the latest set", () => {
    const store = createTooNewStore();
    expect(store.get()).toEqual([]);
    store.set([app, vault]);
    expect(store.get()).toEqual([app, vault]);
    store.set([vault]);
    expect(store.get()).toEqual([vault]);
  });

  it("tells its listeners only when the set differs", () => {
    const store = createTooNewStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set([app]);
    const first = store.get();
    store.set([{ ...app }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get()).toBe(first);
    store.set([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.set([vault]);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

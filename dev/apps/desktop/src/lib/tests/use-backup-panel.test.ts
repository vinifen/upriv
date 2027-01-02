/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  useBackupPanel,
  type BackupExportFolder,
  type BackupPanelKind,
  type UseBackupPanelOptions,
} from "@upriv/shared/react";

const KEY = "data/rotating/20260101000000-notes.zip";
const OTHER = "data/saves/20260102000000-notes.zip";
const KINDS: BackupPanelKind[] = ["move", "export", "rename", "delete"];

function fieldWith(path: string, picking = false): BackupExportFolder {
  return { path, picking, cancelPick: vi.fn() };
}

type Props = Omit<UseBackupPanelOptions, "onExport" | "onExportBusy">;

function setup(overrides: Partial<Props> = {}) {
  const onExport = vi.fn<UseBackupPanelOptions["onExport"]>();
  const onExportBusy = vi.fn();
  const initialProps: Props = {
    open: true,
    listed: [KEY, OTHER],
    canMove: () => true,
    exportFolder: fieldWith("/media/usb"),
    exporting: false,
    ...overrides,
  };
  const view = renderHook((props: Props) => useBackupPanel({ ...props, onExport, onExportBusy }), {
    initialProps,
  });
  return {
    ...view,
    onExport,
    onExportBusy,
    /** The kind and the keys of the open panel. */
    shown: () =>
      view.result.current.panel && [
        view.result.current.panel.kind,
        ...view.result.current.panel.keys,
      ],
    toggle: (...args: Parameters<typeof view.result.current.toggle>) =>
      act(() => view.result.current.toggle(...args)),
    update: (props: Partial<Props>) => view.rerender({ ...initialProps, ...props }),
  };
}

describe("useBackupPanel", () => {
  it("shows one panel: whichever was asked last takes the place of the other", () => {
    for (const first of KINDS) {
      for (const second of KINDS.filter((kind) => kind !== first)) {
        const { toggle, shown } = setup();
        toggle(first, [KEY]);
        expect(shown()).toEqual([first, KEY]);
        toggle(second, [KEY]);
        expect(shown()).toEqual([second, KEY]);
      }
    }
  });

  it("closes when asked for again, and moves to another backup when asked for that one", () => {
    const { toggle, shown } = setup();
    toggle("rename", [KEY]);
    toggle("rename", [OTHER]);
    expect(shown()).toEqual(["rename", OTHER]);
    toggle("rename", [OTHER]);
    expect(shown()).toBeNull();
  });

  it("opens nothing without a backup", () => {
    const { toggle, shown } = setup();
    toggle("delete", []);
    expect(shown()).toBeNull();
  });

  it("says whether it acts on the selection", () => {
    const { toggle, result } = setup();
    toggle("move", [KEY, OTHER], true);
    expect(result.current.panel?.batch).toBe(true);
    toggle("move", [KEY]);
    expect(result.current.panel?.batch).toBe(false);
  });

  it("closes only the panel it is given: another may have taken its place", () => {
    const { toggle, result, shown } = setup();
    toggle("rename", [KEY]);
    const renaming = result.current.panel!;
    toggle("export", [KEY]);
    act(() => result.current.close(renaming));
    expect(shown()).toEqual(["export", KEY]);
    act(() => result.current.close(result.current.panel!));
    expect(shown()).toBeNull();
  });

  it("ends with the window, and when one of its backups leaves the list", () => {
    for (const gone of [{ open: false }, { listed: [OTHER] }]) {
      const { toggle, shown, update } = setup();
      toggle("delete", [KEY]);
      update(gone);
      expect(shown()).toBeNull();
      // It does not come back with what it lacked.
      update({});
      expect(shown()).toBeNull();
    }
  });

  it("stays while the other backups of the list change", () => {
    const { toggle, shown, update } = setup();
    toggle("delete", [KEY]);
    update({ listed: [KEY] });
    expect(shown()).toEqual(["delete", KEY]);
  });

  it("ends a Move that no folder can take any more, and no other panel", () => {
    for (const kind of KINDS) {
      const { toggle, shown, update } = setup();
      toggle(kind, [KEY]);
      update({ canMove: () => false });
      expect(shown()).toEqual(kind === "move" ? null : [kind, KEY]);
    }
  });
});

describe("useBackupPanel export", () => {
  it("waits for confirm, with a kept folder too, and sends its path with no spaces around", () => {
    const { toggle, result, shown, onExport } = setup({
      exportFolder: fieldWith(" /media/My Copies "),
    });
    toggle("export", [KEY, OTHER]);
    expect(onExport).not.toHaveBeenCalled();

    act(() => result.current.confirmExport());
    expect(onExport).toHaveBeenCalledWith([KEY, OTHER], "/media/My Copies");
    expect(shown()).toBeNull();
  });

  it("does not confirm a folder that is missing, relative, or still being picked", () => {
    for (const exportFolder of [
      fieldWith(""),
      fieldWith("relative/path"),
      fieldWith("/media/usb", true),
    ]) {
      const { toggle, result, shown, onExport } = setup({ exportFolder });
      toggle("export", [KEY]);
      act(() => result.current.confirmExport());
      expect(onExport).not.toHaveBeenCalled();
      expect(shown()).toEqual(["export", KEY]);
    }
  });

  it("confirms nothing while another panel is open", () => {
    const { toggle, result, onExport } = setup();
    toggle("move", [KEY]);
    act(() => result.current.confirmExport());
    expect(onExport).not.toHaveBeenCalled();
  });

  it("reports a running export, and the panel that is open stays", () => {
    const { toggle, shown, onExportBusy } = setup({ exporting: true });
    toggle("rename", [KEY]);
    toggle("export", [KEY]);
    expect(onExportBusy).toHaveBeenCalledOnce();
    expect(shown()).toEqual(["rename", KEY]);
  });

  it("lets go of a pick still open when it closes, whatever closed it", () => {
    for (const end of ["close", "other", "window"] as const) {
      const exportFolder = fieldWith("/media/usb");
      const { toggle, update } = setup({ exportFolder });
      toggle("export", [KEY]);
      expect(exportFolder.cancelPick).not.toHaveBeenCalled();
      if (end === "close") toggle("export", [KEY]);
      else if (end === "other") toggle("move", [KEY]);
      else update({ exportFolder, open: false });
      expect(exportFolder.cancelPick).toHaveBeenCalledOnce();
    }
  });
});

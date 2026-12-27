/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useBackupExportStep, type BackupExportFolder } from "@upriv/shared/react";

const KEY = "data/rotating/20260101000000-notes.zip";
const OTHER = "data/saves/20260102000000-notes.zip";
const LISTED = [KEY, OTHER];

function fieldWith(path: string, picking = false): BackupExportFolder {
  return { path, picking, cancelPick: vi.fn() };
}

interface Props {
  folder: BackupExportFolder;
  open: boolean;
  listed: readonly string[];
  busy: boolean;
}

function setup(folder: BackupExportFolder, overrides: Partial<Props> = {}) {
  const onStart = vi.fn<(keys: readonly string[], destDir: string) => void>();
  const onBusy = vi.fn();
  const initialProps: Props = { folder, open: true, listed: LISTED, busy: false, ...overrides };
  const view = renderHook((props: Props) => useBackupExportStep({ ...props, onBusy, onStart }), {
    initialProps,
  });
  return { ...view, onStart, onBusy, initialProps };
}

describe("useBackupExportStep", () => {
  it("waits for confirm once a folder is picked, so the folder is seen first", () => {
    const { result, rerender, initialProps, onStart } = setup(fieldWith(""));

    act(() => result.current.begin([KEY]));
    rerender({ ...initialProps, folder: fieldWith("/media/usb") });
    expect(result.current.keys).toEqual([KEY]);
    expect(onStart).not.toHaveBeenCalled();

    act(() => result.current.confirm());
    expect(onStart).toHaveBeenCalledWith([KEY], "/media/usb");
    expect(result.current.keys).toBeNull();
  });

  it("waits for confirm with a kept folder too", () => {
    const { result, onStart } = setup(fieldWith(" /media/My Copies "));

    act(() => result.current.begin([KEY, OTHER]));
    expect(onStart).not.toHaveBeenCalled();
    expect(result.current.keys).toEqual([KEY, OTHER]);

    act(() => result.current.confirm());
    expect(onStart).toHaveBeenCalledWith([KEY, OTHER], "/media/My Copies");
    expect(result.current.keys).toBeNull();
  });

  it("does not confirm a folder that is missing, relative, or still being picked", () => {
    for (const folder of [
      fieldWith(""),
      fieldWith("relative/path"),
      fieldWith("/media/usb", true),
    ]) {
      const { result, onStart } = setup(folder);
      act(() => result.current.begin([KEY]));
      act(() => result.current.confirm());
      expect(onStart).not.toHaveBeenCalled();
      expect(result.current.keys).toEqual([KEY]);
    }
  });

  it("reports a running export instead of opening a step", () => {
    const { result, onBusy } = setup(fieldWith("/media/usb"), { busy: true });

    act(() => result.current.begin([KEY]));
    expect(onBusy).toHaveBeenCalledOnce();
    expect(result.current.keys).toBeNull();
  });

  it("opens nothing without a backup", () => {
    const { result } = setup(fieldWith(""));

    act(() => result.current.begin([]));
    expect(result.current.keys).toBeNull();
  });

  it("cancel closes the step and lets go of an open pick", () => {
    const folder = fieldWith("/media/usb");
    const { result, onStart } = setup(folder);

    act(() => result.current.begin([KEY]));
    act(() => result.current.cancel());
    expect(result.current.keys).toBeNull();
    expect(folder.cancelPick).toHaveBeenCalled();
    act(() => result.current.confirm());
    expect(onStart).not.toHaveBeenCalled();
  });

  it("ends with the window", () => {
    const folder = fieldWith("/media/usb");
    const { result, rerender, initialProps } = setup(folder);

    act(() => result.current.begin([KEY]));
    rerender({ ...initialProps, open: false });
    expect(result.current.keys).toBeNull();
    expect(folder.cancelPick).toHaveBeenCalled();
  });

  it("ends when one of its backups leaves the list, and stays for the others", () => {
    const folder = fieldWith("/media/usb");
    const { result, rerender, initialProps } = setup(folder);

    act(() => result.current.begin([KEY]));
    rerender({ ...initialProps, listed: [KEY] });
    expect(result.current.keys).toEqual([KEY]);
    rerender({ ...initialProps, listed: [OTHER] });
    expect(result.current.keys).toBeNull();
    expect(folder.cancelPick).toHaveBeenCalledOnce();
  });
});

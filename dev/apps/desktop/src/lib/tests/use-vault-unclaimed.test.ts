/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  RpcError,
  VAULT_ERROR_CODES,
  type UnclaimedFileItem,
  type UnclaimedItem,
} from "@upriv/shared";
import { useUnclaimedReview, useVaultUnclaimed, type FileDeleteRun } from "@upriv/shared/react";

const FILE: UnclaimedFileItem = {
  name: "a.blob",
  size: 300,
  foundAt: 1,
  file: { path: "/a.txt", size: 6, modifiedAt: 1, currentModifiedAt: null },
};
const PIECE: UnclaimedItem = { name: "b.blob", size: 64, foundAt: 1, file: null };

function renderUnclaimed(items: UnclaimedItem[]) {
  let unclaimed = items;
  const fs = {
    getUnclaimed: vi.fn(async () => unclaimed),
    putBackUnclaimed: vi.fn(async (_id: string, names: string[]) => {
      unclaimed = unclaimed.filter((item) => !names.includes(item.name));
      return { paths: names.map(() => "/a.txt"), revision: 7 };
    }),
    deleteUnclaimed: vi.fn(async (_id: string, names: string[], _job: string) => {
      unclaimed = unclaimed.filter((item) => !names.includes(item.name));
      return { revision: 8, stopped: false };
    }),
  };
  const report = {
    mutated: vi.fn(),
    synced: vi.fn(async () => undefined),
    failed: vi.fn(),
    stopped: vi.fn(),
  };
  const runDelete: FileDeleteRun = (work) => work("delete-job");
  const onPutBack = vi.fn();
  const view = renderHook(() => {
    const unclaimed = useVaultUnclaimed(fs, "notes", report, runDelete);
    const review = useUnclaimedReview(unclaimed, onPutBack);
    return { unclaimed, review };
  });
  return { ...view, fs, report, onPutBack };
}

describe("useVaultUnclaimed", () => {
  it("is empty while nothing is unclaimed", async () => {
    const { result, fs } = renderUnclaimed([]);
    await waitFor(() => expect(fs.getUnclaimed).toHaveBeenCalled());
    expect(result.current.unclaimed.summary).toBeNull();
  });

  it("reads the list when the vault opens, when the review opens, and after a change", async () => {
    const { result, fs, report } = renderUnclaimed([FILE, PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary?.files).toHaveLength(1));
    expect(fs.getUnclaimed).toHaveBeenCalledTimes(1);
    act(() => result.current.unclaimed.show(true));
    await waitFor(() => expect(fs.getUnclaimed).toHaveBeenCalledTimes(2));
    expect(result.current.unclaimed.open).toBe(true);

    let paths: string[] | null = null;
    await act(async () => {
      paths = await result.current.unclaimed.putBack(["a.blob"]);
    });
    expect(paths).toEqual(["/a.txt"]);
    // The revision core answered with: no second call to ask for it.
    expect(report.mutated).toHaveBeenCalledWith(7);
    expect(report.synced).not.toHaveBeenCalled();
    expect(result.current.unclaimed.working.size).toBe(0);
    await waitFor(() => expect(result.current.unclaimed.summary?.files).toHaveLength(0));
    expect(fs.getUnclaimed).toHaveBeenCalledTimes(3);
    expect(result.current.unclaimed.summary?.pieces).toHaveLength(1);
  });

  it("reports a failure and asks core for the revision", async () => {
    const { result, report, fs } = renderUnclaimed([PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    fs.deleteUnclaimed.mockRejectedValueOnce(
      new RpcError(VAULT_ERROR_CODES.UNCLAIMED_NOT_FOUND, "gone"),
    );
    let deleted = true;
    await act(async () => {
      deleted = await result.current.unclaimed.remove(["b.blob"]);
    });
    expect(deleted).toBe(false);
    expect(report.failed).toHaveBeenCalledTimes(1);
    expect(report.synced).toHaveBeenCalledTimes(1);
    expect(report.mutated).not.toHaveBeenCalled();
  });

  it("deletes as one of the file manager's delete jobs, and says when its Stop ended the overwrite", async () => {
    const { result, report, fs } = renderUnclaimed([PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    fs.deleteUnclaimed.mockResolvedValueOnce({ revision: 9, stopped: true });
    await act(async () => {
      await result.current.unclaimed.remove(["b.blob"]);
    });
    expect(fs.deleteUnclaimed).toHaveBeenCalledWith("notes", ["b.blob"], "delete-job");
    expect(report.mutated).toHaveBeenCalledWith(9);
    expect(report.stopped).toHaveBeenCalledTimes(1);
  });

  it("reports no failure when a Stop came before core started the delete", async () => {
    const { result, report, fs } = renderUnclaimed([PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    fs.deleteUnclaimed.mockRejectedValueOnce(new RpcError("job_stopped", "stopped"));
    let deleted = true;
    await act(async () => {
      deleted = await result.current.unclaimed.remove(["b.blob"]);
    });
    expect(deleted).toBe(false);
    expect(report.failed).not.toHaveBeenCalled();
    expect(report.stopped).not.toHaveBeenCalled();
    expect(report.synced).toHaveBeenCalledTimes(1);
  });

  it("asks core once when a put back is pressed twice before the answer", async () => {
    const { result, fs } = renderUnclaimed([FILE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    await act(async () => {
      await Promise.all([
        result.current.unclaimed.putBack(["a.blob"]),
        result.current.unclaimed.putBack(["a.blob"]),
      ]);
    });
    expect(fs.putBackUnclaimed).toHaveBeenCalledTimes(1);
  });

  it("closes the review once nothing is left", async () => {
    const { result } = renderUnclaimed([FILE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    act(() => result.current.unclaimed.show(true));
    await act(async () => {
      await result.current.unclaimed.putBack(["a.blob"]);
    });
    await waitFor(() => expect(result.current.unclaimed.summary).toBeNull());
    expect(result.current.unclaimed.open).toBe(false);
  });
});

const SECOND: UnclaimedFileItem = {
  name: "c.blob",
  size: 90,
  foundAt: 1,
  file: { path: "/c.txt", size: 50, modifiedAt: 1, currentModifiedAt: null },
};

describe("useUnclaimedReview", () => {
  it("deletes only after the window's own confirmation", async () => {
    const { result, fs } = renderUnclaimed([FILE, PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    act(() => result.current.unclaimed.show(true));

    // Two presses on the row's Delete only ask.
    act(() => result.current.review.askDelete(["a.blob"]));
    act(() => result.current.review.askDelete(["a.blob"]));
    expect(fs.deleteUnclaimed).not.toHaveBeenCalled();
    expect(result.current.review.asking).toEqual({
      names: ["a.blob"],
      files: 1,
      bytes: 300,
      onlyPath: "/a.txt",
    });

    act(() => result.current.review.cancelDelete());
    expect(result.current.review.asking).toBeNull();

    act(() => result.current.review.askDelete(["b.blob"]));
    await act(async () => {
      result.current.review.confirmDelete();
    });
    expect(fs.deleteUnclaimed).toHaveBeenCalledWith("notes", ["b.blob"], "delete-job");
    expect(result.current.review.asking).toBeNull();
  });

  it("puts back every chosen file at once, and deletes every chosen item", async () => {
    const { result, fs, onPutBack } = renderUnclaimed([FILE, SECOND, PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary?.files).toHaveLength(2));
    act(() => result.current.unclaimed.show(true));

    act(() => result.current.review.toggleAll());
    expect(result.current.review.allSelected).toBe(true);
    // A piece cannot be put back: Put back takes only the files.
    expect(result.current.review.selectedFiles).toEqual(["a.blob", "c.blob"]);
    await act(async () => {
      result.current.review.putBack(result.current.review.selectedFiles);
    });
    expect(fs.putBackUnclaimed).toHaveBeenCalledWith("notes", ["a.blob", "c.blob"]);
    await waitFor(() => expect(onPutBack).toHaveBeenCalledWith(["/a.txt", "/a.txt"]));
    await waitFor(() => expect(result.current.review.items).toHaveLength(1));
    expect([...result.current.review.selected]).toEqual(["b.blob"]);

    act(() => result.current.review.askDelete([...result.current.review.selected]));
    expect(result.current.review.asking).toMatchObject({ names: ["b.blob"], files: 0 });
    await act(async () => {
      result.current.review.confirmDelete();
    });
    expect(fs.deleteUnclaimed).toHaveBeenCalledWith("notes", ["b.blob"], "delete-job");
  });

  it("drops the choice and the question when the window closes or an item is gone", async () => {
    const { result } = renderUnclaimed([FILE, PIECE]);
    await waitFor(() => expect(result.current.unclaimed.summary).not.toBeNull());
    act(() => result.current.unclaimed.show(true));
    act(() => result.current.review.toggle("a.blob"));
    act(() => result.current.review.askDelete(["a.blob"]));
    act(() => result.current.unclaimed.show(false));
    expect(result.current.review.asking).toBeNull();
    expect(result.current.review.selected.size).toBe(0);

    act(() => result.current.unclaimed.show(true));
    act(() => result.current.review.askDelete(["a.blob", "b.blob"]));
    await act(async () => {
      await result.current.unclaimed.putBack(["a.blob"]);
    });
    // The file went back: the question keeps only the piece.
    await waitFor(() =>
      expect(result.current.review.asking).toMatchObject({ names: ["b.blob"], files: 0 }),
    );
  });
});

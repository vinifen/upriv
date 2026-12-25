/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useChangedFileQuestion, type ChangedFileAnswer } from "@upriv/shared/react";

function setup() {
  const view = renderHook(() => useChangedFileQuestion());
  const answers: Record<string, ChangedFileAnswer> = {};
  const ask = (path: string) =>
    act(async () => {
      void view.result.current.ask(path).then((answer) => {
        answers[path] = answer;
      });
    });
  return { ...view, answers, ask };
}

describe("useChangedFileQuestion", () => {
  it("holds the save until the person answers", async () => {
    const { result, answers, ask } = setup();
    await ask("/a.md");
    expect(result.current.path).toBe("/a.md");
    expect(answers).toEqual({});
    await act(async () => result.current.answer("save_draft"));
    expect(result.current.path).toBeNull();
    expect(answers).toEqual({ "/a.md": "save_draft" });
  });

  it("cancels the question that is replaced, and the one on screen when the file manager goes", async () => {
    const { result, answers, ask, unmount } = setup();
    await ask("/a.md");
    await ask("/b.md");
    expect(result.current.path).toBe("/b.md");
    expect(answers).toEqual({ "/a.md": "cancel" });
    unmount();
    await act(async () => undefined);
    expect(answers).toEqual({ "/a.md": "cancel", "/b.md": "cancel" });
  });
});

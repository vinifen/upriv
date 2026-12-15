/** @vitest-environment jsdom */
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROW_ARM_CONFIRM_AFTER_MS, ROW_ARM_WINDOW_MS, ROW_ROLE_GUARD_MS } from "@upriv/shared";
import { ConfirmStopContext } from "@upriv/shared/react";
import { useRowArmingDismiss } from "@/hooks/useRowArmingDismiss";
import { JobStopButton } from "../JobStopButton";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function WindowStop({ onStop }: { onStop: () => void }) {
  useRowArmingDismiss();
  return createElement(JobStopButton, { onStop, stoppingSince: null, stoppable: true });
}

describe("window Stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("confirms only a second deliberate press on the same button", () => {
    const onStop = vi.fn();
    render(createElement(WindowStop, { onStop }));
    const button = screen.getByRole("button");
    fireEvent.click(button);
    expect(button.textContent).toBe("action.stop");
    act(() => {
      vi.advanceTimersByTime(ROW_ROLE_GUARD_MS);
    });
    fireEvent.click(button);
    expect(button.textContent).toBe("action.confirm_stop");
    act(() => {
      vi.advanceTimersByTime(ROW_ARM_WINDOW_MS);
    });
    expect(button.textContent).toBe("action.stop");
    fireEvent.click(button);
    expect(onStop).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(ROW_ARM_CONFIRM_AFTER_MS);
    });
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("stops on the first press when confirmation is off", () => {
    const onStop = vi.fn();
    render(
      createElement(
        ConfirmStopContext.Provider,
        { value: false },
        createElement(WindowStop, { onStop }),
      ),
    );
    act(() => {
      vi.advanceTimersByTime(ROW_ROLE_GUARD_MS);
    });
    fireEvent.click(screen.getByRole("button"));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

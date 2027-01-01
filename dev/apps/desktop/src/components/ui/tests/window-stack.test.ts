/** @vitest-environment jsdom */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Modal } from "../Modal";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key, locale: "en" }),
}));

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

const closes = { settings: vi.fn(), question: vi.fn() };
afterEach(() => {
  closes.settings.mockClear();
  closes.question.mockClear();
});

/** Settings with a question over it: the order they open in decides, not the one in the tree. */
function windows(props: { question: boolean; dismissible?: boolean }) {
  return createElement(
    Fragment,
    null,
    createElement(Modal, {
      open: props.question,
      size: "question",
      dismissible: props.dismissible ?? true,
      title: "Question",
      onClose: closes.question,
      children: null,
    }),
    createElement(Modal, {
      open: true,
      size: "question",
      title: "Settings",
      onClose: closes.settings,
      children: null,
    }),
  );
}
describe("Escape with more than one window open", () => {
  it("closes the one on top, then the one under it", () => {
    const view = render(windows({ question: false }));
    view.rerender(windows({ question: true }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closes.question).toHaveBeenCalledOnce();
    expect(closes.settings).not.toHaveBeenCalled();

    view.rerender(windows({ question: false }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closes.question).toHaveBeenCalledOnce();
    expect(closes.settings).toHaveBeenCalledOnce();
  });

  it("closes none while the one on top cannot be closed", () => {
    const view = render(windows({ question: false }));
    view.rerender(windows({ question: true, dismissible: false }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closes.question).not.toHaveBeenCalled();
    expect(closes.settings).not.toHaveBeenCalled();
  });
});

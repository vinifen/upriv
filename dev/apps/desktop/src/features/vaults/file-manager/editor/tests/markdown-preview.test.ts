/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, createRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMarkdownParser,
  MARKDOWN_COPY_DOUBLE_TAP_MS,
  MARKDOWN_MAX_PARSE_MS,
  MARKDOWN_PREVIEW_MAX_CHARS,
  parseMarkdownNote,
} from "@upriv/shared";
import { I18nProvider } from "@/i18n";
import { EditorPathBar } from "../EditorPathBar";
import { MarkdownOutlinePanel, MarkdownOutlineToggle } from "../MarkdownOutline";
import { MarkdownPreview } from "../MarkdownPreview";
import { MarkdownViewToggle } from "../MarkdownViewToggle";

const parser = createMarkdownParser(MARKDOWN_MAX_PARSE_MS.desktop);

const NOTE = [
  "PIN `1234`",
  "",
  "```",
  "hunter2",
  "```",
  "",
  "[site](https://example.com/a) [bad](javascript:alert(1))",
  "",
  "![alt](https://tracker.example/pixel.png)",
  "",
  '<img src="https://tracker.example/c.png">',
  "",
  "- [x] rotated",
].join("\n");

afterEach(cleanup);

function renderWithI18n(node: ReactNode) {
  return render(createElement(I18nProvider, { locale: "en", children: node }));
}

/** A preview whose copies are not looked at. */
const noCopy = async () => undefined;

describe("MarkdownPreview", () => {
  it("draws copyable code, safe links, and text-only images", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const onCopyFailed = vi.fn();
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, { markdown: NOTE, parser, copyText: writeText, onCopyFailed }),
    );

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Copy" }).length).toBeGreaterThan(0);
    });
    // Both inline code and fenced code blocks use icon-only Copy buttons.
    for (const button of screen.getAllByRole("button", { name: "Copy" })) {
      expect(button.textContent).toBe("");
    }

    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("javascript:");
    expect(container.innerHTML).not.toContain("tracker.example/pixel");
    expect(screen.getByText("alt")).toBeTruthy();
    expect(screen.getByText('<img src="https://tracker.example/c.png">')).toBeTruthy();

    const site = screen.getByRole("link", { name: "site" });
    expect(site.getAttribute("href")).toBe("https://example.com/a");
    expect(site.getAttribute("target")).toBe("_blank");
    expect(site.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
    expect(screen.getByText(/bad/)).toBeTruthy();

    const checkbox = screen.getByRole("checkbox");
    expect((checkbox as HTMLButtonElement).disabled).toBe(true);
    expect(checkbox.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getAllByRole("button", { name: "Copy" })[0]);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("1234"));
    await screen.findByRole("button", { name: "Copied" });

    writeText.mockClear();
    const pin = screen.getByText("1234");
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    fireEvent.click(pin);
    now.mockReturnValue(10_000 + MARKDOWN_COPY_DOUBLE_TAP_MS);
    fireEvent.click(pin);
    expect(writeText).not.toHaveBeenCalled();
    now.mockReturnValue(10_000 + MARKDOWN_COPY_DOUBLE_TAP_MS + 450);
    fireEvent.click(pin);
    now.mockRestore();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("1234"));

    writeText.mockClear();
    const secret = screen.getByText("hunter2");
    fireEvent.click(secret);
    fireEvent.click(secret);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("hunter2"));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1));
    expect(screen.getByText("hunter2").closest("div")?.className).toContain("ring-accent");
    expect(screen.getByText("1234").parentElement?.className).not.toContain("ring-accent");

    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(onCopyFailed).toHaveBeenCalledOnce());
  });

  it("toggles a task in the draft when the note is editable", async () => {
    const onChange = vi.fn();
    const markdown = "- [ ] one\n- [x] two\n";
    renderWithI18n(
      createElement(MarkdownPreview, {
        markdown,
        parser,
        copyText: noCopy,
        onCopyFailed: () => undefined,
        onChange,
      }),
    );
    await waitFor(() => expect(screen.getAllByRole("checkbox")).toHaveLength(2));
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "true"]);
    expect(boxes.every((box) => !(box as HTMLButtonElement).disabled)).toBe(true);

    fireEvent.click(boxes[0]);
    expect(onChange).toHaveBeenLastCalledWith("- [x] one\n- [x] two\n");
    fireEvent.click(boxes[1]);
    expect(onChange).toHaveBeenLastCalledWith("- [ ] one\n- [ ] two\n");
  });

  it("asks for Code when the note is over the preview cap", async () => {
    renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: "a".repeat(MARKDOWN_PREVIEW_MAX_CHARS + 1),
        parser,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    await waitFor(() => {
      expect(
        screen.getByText("This file is too large to preview. Switch to Code to read it."),
      ).toBeTruthy();
    });
  });

  it("reports match count for search queries and ignores UI chrome like copy buttons", async () => {
    const onMatchCountChange = vi.fn();
    renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: "```ts\nconsole.log('copy me');\n```\n\nSome plain copy here.",
        parser,
        searchQuery: "copy",
        onMatchCountChange,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    await waitFor(() => {
      // "copy" appears once in code text and once in plain text = 2 matches.
      // The "Copy" button label and "ts" language badge must NOT be counted.
      expect(onMatchCountChange).toHaveBeenCalledWith(2);
    });
  });
});

describe("MarkdownPreview copy places", () => {
  const TWO_SECRETS = "```*password\nhunter2\n```\n\n```*pin\n1234\n```\n\nCode `abc def`\n";

  function renderCopies() {
    const copyText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const view = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: TWO_SECRETS,
        parser,
        copyText,
        onCopyFailed: () => undefined,
      }),
    );
    return { copyText, ...view };
  }

  it("copies a hidden block from its label too, one block after the other", async () => {
    const { copyText, container } = renderCopies();
    for (const label of ["password", "pin"]) {
      const strip = await screen.findByText(label);
      fireEvent.click(strip);
      fireEvent.click(strip);
    }
    expect(copyText.mock.calls).toEqual([["hunter2"], ["1234"]]);
    expect(container.textContent).not.toContain("hunter2");
  });

  it("never selects text on a fast second press", async () => {
    renderCopies();
    const strip = await screen.findByText("password");
    expect(fireEvent.mouseDown(strip, { detail: 1 })).toBe(true);
    expect(fireEvent.mouseDown(strip, { detail: 2 })).toBe(false);
  });

  it("leaves the presses on a block's buttons to them", async () => {
    const { copyText, container } = renderCopies();
    fireEvent.click((await screen.findAllByRole("button", { name: "Show" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(container.textContent).not.toContain("hunter2");
    fireEvent.contextMenu(screen.getAllByRole("button", { name: "Show" })[0]);
    expect(copyText).not.toHaveBeenCalled();
  });

  it("copies the whole value on a right click, and only the text selected in it", async () => {
    const { copyText } = renderCopies();
    const code = await screen.findByText("abc def");
    expect(fireEvent.contextMenu(code)).toBe(false);
    expect(copyText).toHaveBeenLastCalledWith("abc def");

    const range = document.createRange();
    range.setStart(code.firstChild as Node, 0);
    range.setEnd(code.firstChild as Node, 3);
    window.getSelection()?.addRange(range);
    fireEvent.contextMenu(code);
    expect(copyText).toHaveBeenLastCalledWith("abc");

    // A selection that only passes over another block is not that block's.
    fireEvent.contextMenu(screen.getByText("password"));
    expect(copyText).toHaveBeenLastCalledWith("hunter2");
    window.getSelection()?.removeAllRanges();
  });
});

describe("MarkdownPreview hidden blocks", () => {
  const SECRET_NOTE = "```*senha\nhunter2\n```\n\nhunter in text\n";

  it("hides the text until the eye shows it, strips * from the label, and hides it again", async () => {
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: SECRET_NOTE,
        parser,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    expect(await screen.findByRole("img", { name: "Hidden text" })).toBeTruthy();
    expect(container.textContent).not.toContain("hunter2");
    expect(container.textContent).toContain("********");
    // The label shows without the leading `*`.
    expect(screen.getByText("senha")).toBeTruthy();
    expect(screen.queryByText("*senha")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(container.textContent).toContain("hunter2");
    expect(screen.getByRole("button", { name: "Hide" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(container.textContent).not.toContain("hunter2");
  });

  it("hides an unlabeled * block with no label badge", async () => {
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: "```*\nsecret-value\n```\n",
        parser,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    expect(await screen.findByRole("img", { name: "Hidden text" })).toBeTruthy();
    expect(container.textContent).not.toContain("secret-value");
    expect(container.textContent).toContain("********");
    expect(screen.queryByText("*")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(container.textContent).toContain("secret-value");
  });

  it("copies the real text while it stays hidden", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: SECRET_NOTE,
        parser,
        copyText: writeText,
        onCopyFailed: () => undefined,
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("hunter2"));
    expect(container.textContent).not.toContain("hunter2");
  });

  it("places icon-only Copy on the left of the Show/Hide eye in hidden blocks", async () => {
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: SECRET_NOTE,
        parser,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    await screen.findByRole("button", { name: "Copy" });
    const secretBlock = container.querySelector("[data-secret]");
    expect(secretBlock).toBeTruthy();
    const buttons = [...(secretBlock?.querySelectorAll("button") ?? [])];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Copy", "Show"]);
    expect(buttons.every((button) => button.textContent === "")).toBe(true);
  });

  it("pairs card-hover scrollbar classes on fenced blocks and isolates unlabeled buttons from overflow", async () => {
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: "```*\nlong-secret\n```\n\n```*password\nlong-labeled-secret\n```\n",
        parser,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    await screen.findAllByRole("button", { name: "Copy" });
    const cards = [...container.querySelectorAll(".code-block-card")];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.querySelector("pre.code-block-scroll")).toBeTruthy();
    }
    const [unlabeledCard, labeledCard] = cards;
    expect(unlabeledCard.className).toContain("flex");
    expect(unlabeledCard.querySelector("pre")?.className).toContain("flex-1");
    expect(labeledCard.className).not.toContain("flex ");
  });

  it("never counts a match inside a hidden block, shown or not", async () => {
    const onMatchCountChange = vi.fn();
    renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: SECRET_NOTE,
        parser,
        searchQuery: "hunter",
        onMatchCountChange,
        copyText: noCopy,
        onCopyFailed: () => undefined,
      }),
    );
    await waitFor(() => expect(onMatchCountChange).toHaveBeenCalledWith(1));
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(onMatchCountChange).not.toHaveBeenCalledWith(2);
  });
});

describe("MarkdownViewToggle", () => {
  it("is one switch holding Code and Read: on in Read, off in Code, and a click switches", async () => {
    const onChange = vi.fn();
    const { rerender } = renderWithI18n(
      createElement(MarkdownViewToggle, { mode: "preview", onChange }),
    );
    const toggle = await screen.findByRole("switch", { name: "Read" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.getAttribute("title")).toBe("Read");
    expect(toggle.querySelectorAll("svg")).toHaveLength(2);
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenLastCalledWith("source");

    rerender(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(MarkdownViewToggle, { mode: "source", onChange }),
      }),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenLastCalledWith("preview");
  });
});

describe("MarkdownOutline", () => {
  const defaultWidth = () => ({ asideRef: createRef<HTMLElement>(), width: null });

  it("toggles open and closed", async () => {
    const onChange = vi.fn();
    renderWithI18n(createElement(MarkdownOutlineToggle, { open: false, onChange }));
    fireEvent.click(await screen.findByRole("button", { name: "Show outline" }));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("lists headings indented by nesting and jumps on click", async () => {
    const onSelect = vi.fn();
    renderWithI18n(
      createElement(MarkdownOutlinePanel, {
        ...defaultWidth(),
        outline: parseMarkdownNote("# Top\n\n## Child\n\n> # quoted\n\n# Next\n").outline,
        onSelect,
      }),
    );
    const child = await screen.findByRole("button", { name: "Child" });
    expect(child.style.paddingLeft).toBe("1.5rem");
    expect(child.className).toContain("truncate");
    expect(screen.getByRole("button", { name: "Top" }).style.paddingLeft).toBe("0.75rem");
    expect(screen.queryByRole("button", { name: "quoted" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onSelect).toHaveBeenCalledWith(2, expect.objectContaining({ text: "Next", level: 0 }));
  });

  it("says when a note has no headings", async () => {
    renderWithI18n(
      createElement(MarkdownOutlinePanel, {
        ...defaultWidth(),
        outline: parseMarkdownNote("just text").outline,
        onSelect: vi.fn(),
      }),
    );
    expect(await screen.findByText("This file has no headings.")).toBeTruthy();
  });

  it("draws a note's own width, capped by the row, in place of the default classes", async () => {
    renderWithI18n(
      createElement(MarkdownOutlinePanel, {
        asideRef: createRef<HTMLElement>(),
        width: 260,
        outline: parseMarkdownNote("# Top\n").outline,
        onSelect: vi.fn(),
      }),
    );
    const panel = await screen.findByRole("complementary", { name: "Outline" });
    expect(panel.style.width).toBe("260px");
    expect(panel.style.maxWidth).toBe("60%");
    expect(panel.className).not.toContain("w-[10.25rem]");
  });

  it("marks only top-level headings as outline anchors in Read view", async () => {
    const { container } = renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: "# Top\n\n> # quoted\n\n## Child\n",
        parser,
        copyText: noCopy,
        onCopyFailed: vi.fn(),
      }),
    );
    await screen.findByText("Top");
    expect(
      [...container.querySelectorAll("[data-outline-heading]")].map((h) => h.textContent),
    ).toEqual(["Top", "Child"]);
  });

  it("highlights the active heading based on activeIndex", async () => {
    const onSelect = vi.fn();
    const { rerender } = renderWithI18n(
      createElement(MarkdownOutlinePanel, {
        ...defaultWidth(),
        outline: parseMarkdownNote("# First\n\n## Second\n").outline,
        activeIndex: 0,
        onSelect,
      }),
    );
    const firstBtn = await screen.findByRole("button", { name: "First" });
    const secondBtn = screen.getByRole("button", { name: "Second" });

    expect(firstBtn.getAttribute("aria-current")).toBe("location");
    expect(firstBtn.className).toContain("border-accent");
    expect(secondBtn.getAttribute("aria-current")).toBeNull();
    expect(secondBtn.className).not.toContain("border-accent");

    rerender(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(MarkdownOutlinePanel, {
          ...defaultWidth(),
          outline: parseMarkdownNote("# First\n\n## Second\n").outline,
          activeIndex: 1,
          onSelect,
        }),
      }),
    );

    expect(firstBtn.getAttribute("aria-current")).toBeNull();
    expect(secondBtn.getAttribute("aria-current")).toBe("location");
    expect(secondBtn.className).toContain("border-accent");
  });

  it("reports the active heading once the preview lays out", async () => {
    const onActiveHeadingChange = vi.fn();
    renderWithI18n(
      createElement(MarkdownPreview, {
        markdown: "# Heading 1\n\nSome text\n\n# Heading 2\n",
        parser,
        copyText: noCopy,
        onCopyFailed: vi.fn(),
        onActiveHeadingChange,
      }),
    );
    await screen.findByText("Heading 1");
    await waitFor(() => {
      expect(onActiveHeadingChange).toHaveBeenCalled();
    });
  });
});

describe("EditorPathBar", () => {
  it("shows vault name › folders › file next to its controls", async () => {
    renderWithI18n(
      createElement(EditorPathBar, {
        vaultName: "Personal",
        path: "/notes/bank.md",
        children: createElement("button", { type: "button" }, "Code"),
      }),
    );
    const nav = await screen.findByRole("navigation", { name: "File path" });
    expect(nav.getAttribute("title")).toBe("Personal › notes › bank.md");
    expect([...nav.querySelectorAll("span:not([aria-hidden])")].map((s) => s.textContent)).toEqual([
      "Personal",
      "notes",
      "bank.md",
    ]);
    expect(screen.getByRole("button", { name: "Code" })).toBeTruthy();
  });
});

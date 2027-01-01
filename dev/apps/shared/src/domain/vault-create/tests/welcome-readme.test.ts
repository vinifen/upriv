import { describe, expect, it } from "vitest";
import en from "../../../../locales/en.json";
import es from "../../../../locales/es.json";
import ptBR from "../../../../locales/pt-BR.json";
import type { I18nKey } from "../../../i18n/catalog";
import { interpolate } from "../../../i18n/interpolate";
import type { I18nParams } from "../../../i18n/types";
import { parseMarkdownNote } from "../../file-manager/markdownDocument";
import { parseWorkspaceSnapshot } from "../../file-manager/workspaceSnapshot";
import type { DateFormat } from "../../format/datetime";
import { buildCreateVaultResult } from "../buildResult";
import {
  buildVaultWelcomeFiles,
  isRootWelcomeReadmePath,
  vaultGetsWelcomeReadme,
  VAULT_WELCOME_README_PATH,
} from "../welcomeReadme";
import { createVaultDraftFixture } from "./fixtures";

function translator(catalog: Record<string, string>) {
  return (key: I18nKey, params?: I18nParams) => interpolate(catalog[key] ?? key, params);
}

const NOW = new Date(2026, 9, 9, 20, 30);

function dateFormat(locale: string): DateFormat {
  return { locale, timeFormat: "24h", dateOrder: "day" };
}

const scratch = {
  source: "scratch" as const,
  displayName: "Tax papers",
  kdf: { memoryMib: 1536, passes: 4 },
};

describe("vaultGetsWelcomeReadme", () => {
  const ordinary = { source: "import" as const, importKind: "file" as const };

  it("is on for scratch and for imports of ordinary files", () => {
    expect(vaultGetsWelcomeReadme({ source: "scratch" })).toBe(true);
    expect(
      vaultGetsWelcomeReadme({ ...ordinary, importFileName: "docs.zip", importLayout: "files" }),
    ).toBe(true);
    expect(vaultGetsWelcomeReadme({ ...ordinary, importFileName: "export.7z" })).toBe(true);
    expect(
      vaultGetsWelcomeReadme({
        ...ordinary,
        importFileName: "Photos",
        importShape: "directory",
        importLayout: "files",
      }),
    ).toBe(true);
    expect(vaultGetsWelcomeReadme({ ...ordinary, importFileName: "note.pdf" })).toBe(true);
  });

  it("is on for a .zip core cannot open, once the person keeps it as one file", () => {
    const draft = createVaultDraftFixture([], {
      ...ordinary,
      importFileName: "broken.zip",
      importFilePath: "/home/me/broken.zip",
      importRejected: true,
      importExtract: false,
    });
    expect(vaultGetsWelcomeReadme(buildCreateVaultResult(draft, []))).toBe(true);
  });

  it("is off for a vault the user already had", () => {
    for (const importShape of ["file", "directory"] as const) {
      expect(
        vaultGetsWelcomeReadme({
          ...ordinary,
          importFileName: "vault.zip",
          importShape,
          importLayout: "store",
        }),
      ).toBe(false);
    }
    expect(
      vaultGetsWelcomeReadme({
        source: "import",
        importKind: "backup",
        importFileName: "20261009-notes.zip",
      }),
    ).toBe(false);
    expect(
      vaultGetsWelcomeReadme({ ...ordinary, importFileName: "x.zip", importProbeFailed: true }),
    ).toBe(false);
    expect(vaultGetsWelcomeReadme({ source: null })).toBe(false);
  });
});

describe("isRootWelcomeReadmePath", () => {
  it("matches a root README in any case only", () => {
    expect(isRootWelcomeReadmePath("README.md")).toBe(true);
    expect(isRootWelcomeReadmePath("/readme.MD")).toBe(true);
    expect(isRootWelcomeReadmePath("docs/README.md")).toBe(false);
    expect(isRootWelcomeReadmePath("README.txt")).toBe(false);
  });
});

describe("buildVaultWelcomeFiles", () => {
  it("is skipped for a store zip import", () => {
    const ctx = { t: translator(en), dateFormat: dateFormat("en"), now: NOW };
    const storeZip = {
      ...scratch,
      source: "import" as const,
      importFileName: "vault.zip",
      importLayout: "store" as const,
    };
    expect(buildVaultWelcomeFiles(storeZip, ctx)).toBeUndefined();
    expect(buildVaultWelcomeFiles(scratch, ctx)).toBeDefined();
  });

  it("writes the vault facts in the UI language", () => {
    const welcome = buildVaultWelcomeFiles(scratch, {
      t: translator(ptBR),
      dateFormat: { locale: "pt-BR", timeFormat: "12h", dateOrder: "year" },
      now: NOW,
    });
    expect(welcome?.readme).toContain("# Tax papers\n");
    expect(welcome?.readme).toContain(`## ${ptBR["vault.welcome_readme.about_heading"]}`);
    expect(welcome?.readme).toContain(
      `- **${ptBR["vault.welcome_readme.field.name"]}:** Tax papers`,
    );
    expect(welcome?.readme).toContain(
      `- **${ptBR["vault.welcome_readme.field.created"]}:** 2026/out/09 8:30 PM`,
    );
    expect(welcome?.readme).toContain(
      `- **${ptBR["vault.welcome_readme.field.unlock_effort"]}:** 1,5 GiB, 4 passadas`,
    );
    expect(welcome?.readme).toContain(`**${ptBR["modal.file_manager.markdown.preview"]}**`);
    expect(welcome?.readme).toContain(`- ${ptBR["vault.welcome_readme.tip.name"]}`);
    expect(welcome?.readme).not.toContain("{read}");
  });

  it("covers the file manager, the unlocked folder, and backups with every value filled in", () => {
    for (const [locale, catalog] of [
      ["en", en],
      ["pt-BR", ptBR],
      ["es", es],
    ] as const) {
      const readme =
        buildVaultWelcomeFiles(scratch, {
          t: translator(catalog),
          dateFormat: dateFormat(locale),
          now: NOW,
        })?.readme ?? "";
      for (const heading of [
        "vault.welcome_readme.features_heading",
        "vault.welcome_readme.unlocked_heading",
        "vault.welcome_readme.backups_heading",
        "vault.welcome_readme.tips_heading",
      ] as const) {
        expect(readme).toContain(`## ${catalog[heading]}`);
      }
      expect(readme).toContain(
        `**${catalog["modal.vault_settings.field.unlocked_folder.when_encrypted"]}**`,
      );
      expect(readme).toContain(`**${catalog["modal.vault_settings.field.backup.enabled"]}**`);
      expect(readme).toContain(`**${catalog["action.backups"]}**`);
      expect(readme).not.toMatch(/\{[a-z_]+\}/);
      expect(readme).not.toContain("vault.welcome_readme.");
    }
  });

  it("shows an unlabeled and a labeled hidden block in each language", () => {
    for (const [locale, catalog] of [
      ["en", en],
      ["pt-BR", ptBR],
      ["es", es],
    ] as const) {
      const welcome = buildVaultWelcomeFiles(scratch, {
        t: translator(catalog),
        dateFormat: dateFormat(locale),
        now: NOW,
      });
      const note = parseMarkdownNote(welcome?.readme ?? "").document;
      if (note.status !== "ok") throw new Error("expected a parsed note");
      const blocks = note.blocks.filter((block) => block.type === "code");
      expect(blocks).toEqual([
        {
          type: "code",
          text: catalog["vault.welcome_readme.secret_example"],
          lang: null,
          secret: true,
        },
        {
          type: "code",
          text: catalog["vault.welcome_readme.secret_labeled_example"],
          lang: catalog["vault.welcome_readme.secret_labeled_fence"],
          secret: true,
        },
      ]);
      const inlineCodes = note.blocks.flatMap((block) =>
        block.type === "paragraph"
          ? block.children.filter((child) => child.type === "code").map((child) => child.text)
          : [],
      );
      expect(inlineCodes).toContain("```*");
      expect(inlineCodes).toContain(
        `\`\`\`*${catalog["vault.welcome_readme.secret_labeled_fence"]}`,
      );
      expect(welcome?.readme).not.toMatch(/\{(read|copy|fence)\}/);
    }
  });

  it("keeps user text from turning into Markdown", () => {
    const welcome = buildVaultWelcomeFiles(
      { ...scratch, displayName: "My *vault* [x]" },
      { t: translator(en), dateFormat: dateFormat("en"), now: NOW },
    );
    expect(welcome?.readme).toContain("# My \\*vault\\* \\[x\\]\n");
    expect(welcome?.readme).toContain("- **Name:** My \\*vault\\* \\[x\\]");
  });

  it("names the default effort when the create chose none", () => {
    const welcome = buildVaultWelcomeFiles(
      { ...scratch, kdf: undefined },
      { t: translator(en), dateFormat: dateFormat("en"), now: NOW },
    );
    expect(welcome?.readme).toContain("- **Unlock effort:** 256 MiB, 8 passes");
  });

  it("opens the README in Read view on first open", () => {
    const welcome = buildVaultWelcomeFiles(scratch, {
      t: translator(en),
      dateFormat: dateFormat("en"),
      now: NOW,
    });
    const snapshot = parseWorkspaceSnapshot(welcome?.workspace ?? "");
    expect(snapshot).toEqual({
      format_version: 1,
      open_tabs: [VAULT_WELCOME_README_PATH],
      active_tab_path: VAULT_WELCOME_README_PATH,
      expanded_paths: ["/"],
      selected_path: VAULT_WELCOME_README_PATH,
      explorer_collapsed: false,
      explorer_search_open: false,
      explorer_search_query: "",
    });
  });
});

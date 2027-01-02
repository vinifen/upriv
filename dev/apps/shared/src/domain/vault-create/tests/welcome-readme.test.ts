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
  type VaultWelcomeContext,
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
  storageMode: "encrypted" as const,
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
  const LOCALES = [
    ["en", en],
    ["pt-BR", ptBR],
    ["es", es],
  ] as const;

  /** The note of `vault` made on a computer, in English, unless `context` says otherwise. */
  function note(
    vault: Partial<Parameters<typeof buildVaultWelcomeFiles>[0]> = {},
    context: Partial<VaultWelcomeContext> = {},
  ): string {
    const welcome = buildVaultWelcomeFiles(
      { ...scratch, ...vault },
      { t: translator(en), dateFormat: dateFormat("en"), onPhone: false, now: NOW, ...context },
    );
    if (!welcome) throw new Error("expected a note");
    return welcome.readme;
  }

  function parsed(readme: string) {
    const { document } = parseMarkdownNote(readme);
    if (document.status !== "ok") throw new Error("expected a parsed note");
    return document.blocks;
  }

  it("is skipped for a store zip import", () => {
    const context = { t: translator(en), dateFormat: dateFormat("en"), onPhone: false, now: NOW };
    const storeZip = {
      ...scratch,
      source: "import" as const,
      importFileName: "vault.zip",
      importLayout: "store" as const,
    };
    expect(buildVaultWelcomeFiles(storeZip, context)).toBeUndefined();
    expect(buildVaultWelcomeFiles(scratch, context)).toBeDefined();
  });

  it("writes the vault's facts in a table of two columns, in the UI language", () => {
    const readme = note(
      {},
      {
        t: translator(ptBR),
        dateFormat: { locale: "pt-BR", timeFormat: "12h", dateOrder: "year" },
      },
    );
    expect(readme).toContain(
      [
        "# Tax papers",
        "",
        "Esta nota veio com o cofre. Edite ou exclua quando quiser.",
        "",
        "| Nome | Tax papers |",
        "| --- | --- |",
        "| Criado em | 2026/out/09 8:30 PM |",
        "| Esforço de desbloqueio | 1,5 GiB, 4 passadas |",
        "",
      ].join("\n"),
    );
  });

  it("says where the originals stay and what erases them, by the names on screen", () => {
    for (const [locale, catalog] of LOCALES) {
      const readme = note({}, { t: translator(catalog), dateFormat: dateFormat(locale) });
      expect(readme).toContain(`## ${catalog["vault.welcome_readme.originals_heading"]}`);
      expect(readme).toContain(`**${catalog["overwrite.title"]}**`);
      expect(readme).toContain(`**${catalog["app.menu.more"]}**`);
    }
  });

  it("fills every sentence in each language, for each kind of vault and device", () => {
    for (const [locale, catalog] of LOCALES) {
      for (const storageMode of ["encrypted", "plain_text"] as const) {
        for (const onPhone of [false, true]) {
          const readme = note(
            { storageMode },
            { t: translator(catalog), dateFormat: dateFormat(locale), onPhone },
          );
          expect(readme).not.toMatch(/\{[a-z_]+\}/);
          expect(readme).not.toContain("vault.welcome_readme.");
        }
      }
    }
  });

  it("says how other apps reach the files by what the vault is, and leaves it out on a phone", () => {
    const setting = `**${en["modal.vault_settings.field.unlocked_folder.when_encrypted"]}**`;
    const plain = en["vault.welcome_readme.apps_plain"];
    const heading = `## ${en["vault.welcome_readme.apps_heading"]}`;

    const encrypted = note();
    expect(encrypted).toContain(heading);
    expect(encrypted).toContain(setting);
    expect(encrypted).not.toContain(plain);

    const plainText = note({ storageMode: "plain_text" });
    expect(plainText).toContain(`${heading}\n\n${plain}\n`);
    expect(plainText).not.toContain(setting);

    for (const storageMode of ["encrypted", "plain_text"] as const) {
      const phone = note({ storageMode }, { onPhone: true });
      expect(phone).not.toContain(heading);
      expect(phone).not.toContain(setting);
      expect(phone).not.toContain(plain);
    }
  });

  it("shows a hidden block and how it opens in each language", () => {
    for (const [locale, catalog] of LOCALES) {
      const blocks = parsed(note({}, { t: translator(catalog), dateFormat: dateFormat(locale) }));
      const label = catalog["vault.welcome_readme.secret_label"];
      expect(blocks.filter((block) => block.type === "code")).toEqual([
        {
          type: "code",
          text: catalog["vault.welcome_readme.secret_example"],
          lang: label,
          secret: true,
        },
      ]);
      const inlineCodes = blocks.flatMap((block) =>
        block.type === "paragraph"
          ? block.children.filter((child) => child.type === "code").map((child) => child.text)
          : [],
      );
      expect(inlineCodes).toEqual([`\`\`\`*${label}`]);
    }
  });

  it("keeps a name from turning into Markdown or breaking the table", () => {
    const readme = note({ displayName: "My *vault* [x] | 2026" });
    expect(readme).toContain("# My \\*vault\\* \\[x\\] \\| 2026\n");
    const [table] = parsed(readme).filter((block) => block.type === "table");
    expect(table.header).toHaveLength(2);
    expect(JSON.stringify(table.header[1])).toContain("My *vault* [x] | 2026");
    expect(table.rows).toHaveLength(2);
  });

  it("names the default effort when the create chose none", () => {
    expect(note({ kdf: undefined })).toContain("| Unlock effort | 256 MiB, 8 passes |");
  });

  it("says how to edit it last", () => {
    expect(note()).toMatch(
      /\n---\n\nTo edit this note, switch from \*\*Read\*\* to \*\*Code\*\*\.\n$/,
    );
  });

  it("opens the README in Read view on first open", () => {
    const welcome = buildVaultWelcomeFiles(scratch, {
      t: translator(en),
      dateFormat: dateFormat("en"),
      onPhone: false,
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

import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { SECRET_FENCE_PREFIX } from "../file-manager/secretFence";
import {
  serializeWorkspaceSnapshot,
  WORKSPACE_SNAPSHOT_FORMAT_VERSION,
} from "../file-manager/workspaceSnapshot";
import { DEFAULT_KDF_COST, kdfCostLabel } from "../vault-settings/kdf";
import { createVaultImportPackageKind, type ImportDecision } from "./importKind";
import type { CreateVaultResult } from "./types";

/** Same logical path as core `WELCOME_README_LOGICAL_PATH`. */
export const VAULT_WELCOME_README_PATH = "/README.md";

/** Same rule as core: any-case `README.md` at the root means the vault already has one. */
export function isRootWelcomeReadmePath(logicalPath: string): boolean {
  return (
    logicalPath.replace(/^\/+/, "").toLowerCase() ===
    VAULT_WELCOME_README_PATH.slice(1).toLowerCase()
  );
}

/** Wire payload for `vault_create` — sealed into the new `store/` by core. */
export interface VaultWelcomeFiles {
  readme: string;
  /** `.upriv-workspace.json` that opens the README in Read view on first open. */
  workspace: string;
}

export interface VaultWelcomeContext {
  t: (key: I18nKey, params?: I18nParams) => string;
  locale: string;
  now?: Date;
}

const CODE_FENCE = "```";

/** Inline code span showing an opening hidden fence (e.g. ```` ```* ````). */
function inlineSecretFence(label = ""): string {
  return `\`\`\`\` ${CODE_FENCE}${SECRET_FENCE_PREFIX}${label} \`\`\`\``;
}

/** One line of user text inside Markdown: no line breaks, no syntax. */
function inlineMarkdownText(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>|~#]/g, "\\$&");
}

function createdLabel(now: Date, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "short" }).format(now);
  } catch {
    return now.toISOString();
  }
}

/**
 * A new vault gets a welcome note: scratch, or an import of ordinary files
 * (documents `.zip`, `.7z`, a folder, one file). A Upriv vault `.zip` or a
 * backup is a vault the user already had, so it never gets one. Core also
 * skips the note when the imported root already has a `README.md`.
 */
export function vaultGetsWelcomeReadme(result: ImportDecision): boolean {
  if (result.source === "scratch") return true;
  if (result.source !== "import") return false;
  try {
    return createVaultImportPackageKind(result) !== "store_zip";
  } catch {
    return false;
  }
}

/**
 * Welcome note in the UI language. Every sentence comes from `locales/*.json`,
 * so a new locale needs no code. `undefined` when this create gets no note.
 */
export function buildVaultWelcomeFiles(
  result: ImportDecision & Pick<CreateVaultResult, "displayName" | "kdf">,
  { t, locale, now = new Date() }: VaultWelcomeContext,
): VaultWelcomeFiles | undefined {
  if (!vaultGetsWelcomeReadme(result)) return undefined;

  const field = (key: I18nKey, value: string) => `- **${t(key)}:** ${value}`;
  /** The name of a control or window, as the screens show it. */
  const label = (key: I18nKey) => `**${t(key)}**`;
  const views = {
    read: label("modal.file_manager.markdown.preview"),
    code: label("modal.file_manager.markdown.source"),
  };
  const lines = [
    `# ${inlineMarkdownText(result.displayName)}`,
    "",
    t("vault.welcome_readme.intro"),
    "",
    `## ${t("vault.welcome_readme.about_heading")}`,
    "",
    field("vault.welcome_readme.field.name", inlineMarkdownText(result.displayName)),
    field("vault.welcome_readme.field.created", createdLabel(now, locale)),
    field(
      "vault.welcome_readme.field.unlock_effort",
      kdfCostLabel(result.kdf ?? DEFAULT_KDF_COST, locale, t),
    ),
    "",
    `## ${t("vault.welcome_readme.features_heading")}`,
    "",
    `- ${t("vault.welcome_readme.feature.import")}`,
    `- ${t("vault.welcome_readme.feature.open")}`,
    `- ${t("vault.welcome_readme.feature.markdown", views)}`,
    `- ${t("vault.welcome_readme.feature.search")}`,
    "",
    `## ${t("vault.welcome_readme.unlocked_heading")}`,
    "",
    t("vault.welcome_readme.unlocked_body", {
      setting: label("modal.settings.field.unlocked_folder.when_encrypted"),
      section: label("modal.settings.section.unlocked_folder"),
    }),
    "",
    t("vault.welcome_readme.unlocked_plain"),
    "",
    `## ${t("vault.welcome_readme.backups_heading")}`,
    "",
    t("vault.welcome_readme.backups_body", {
      setting: label("modal.settings.field.backup.enabled"),
      section: label("modal.settings.section.backup"),
    }),
    "",
    t("vault.welcome_readme.backups_window", { backups: label("action.backups") }),
    "",
    `## ${t("vault.welcome_readme.tips_heading")}`,
    "",
    `- ${t("vault.welcome_readme.tip.encrypted")}`,
    `- ${t("vault.welcome_readme.tip.lock")}`,
    `- ${t("vault.welcome_readme.tip.password")}`,
    `- ${t("vault.welcome_readme.tip.name")}`,
    `- ${t("vault.welcome_readme.tip.export", { export: label("action.export_vault") })}`,
    "",
    `## ${t("vault.welcome_readme.secret_heading")}`,
    "",
    t("vault.welcome_readme.secret_body", {
      fence: inlineSecretFence(),
      read: views.read,
      copy: label("modal.file_manager.markdown.copy"),
    }),
    "",
    // An unlabeled hidden block (`*` fence prefix).
    `${CODE_FENCE}${SECRET_FENCE_PREFIX}`,
    t("vault.welcome_readme.secret_example"),
    CODE_FENCE,
    "",
    t("vault.welcome_readme.secret_labeled_body", {
      fence: inlineSecretFence(t("vault.welcome_readme.secret_labeled_fence")),
    }),
    "",
    // A labeled hidden block: the leading `*` hides it and drops from the label.
    `${CODE_FENCE}${SECRET_FENCE_PREFIX}${t("vault.welcome_readme.secret_labeled_fence")}`,
    t("vault.welcome_readme.secret_labeled_example"),
    CODE_FENCE,
    "",
    "---",
    "",
    t("vault.welcome_readme.footer", views),
    "",
  ];

  return {
    readme: lines.join("\n"),
    workspace: serializeWorkspaceSnapshot({
      format_version: WORKSPACE_SNAPSHOT_FORMAT_VERSION,
      open_tabs: [VAULT_WELCOME_README_PATH],
      active_tab_path: VAULT_WELCOME_README_PATH,
      expanded_paths: ["/"],
      selected_path: VAULT_WELCOME_README_PATH,
      explorer_collapsed: false,
      explorer_search_open: false,
      explorer_search_query: "",
    }),
  };
}

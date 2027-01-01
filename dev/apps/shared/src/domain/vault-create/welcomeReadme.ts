import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { SECRET_FENCE_PREFIX } from "../file-manager/secretFence";
import { formatIsoDate, type DateFormat } from "../format/datetime";
import {
  serializeWorkspaceSnapshot,
  WORKSPACE_SNAPSHOT_FORMAT_VERSION,
} from "../file-manager/workspaceSnapshot";
import { DEFAULT_KDF_COST, kdfCostLabel } from "../vault-settings/kdf";
import { storageModeIsPlaintext } from "../vault";
import { createVaultMakesNewStore, type ImportDecision } from "./importKind";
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
  /** The note keeps the form its date had when the vault was made. */
  dateFormat: DateFormat;
  /** A phone shows no encrypted vault as a folder, so a note made there leaves other apps out. */
  onPhone: boolean;
  now?: Date;
}

const CODE_FENCE = "```";

/** What a sentence of the note is called under `vault.welcome_readme.` in the locales. */
type WelcomeKey = I18nKey extends infer Key
  ? Key extends `vault.welcome_readme.${infer Name}`
    ? Name
    : never
  : never;

/** Inline code span showing how a hidden block opens (e.g. ```` ```*password ````). */
function inlineSecretFence(label: string): string {
  return `\`\`\`\` ${CODE_FENCE}${SECRET_FENCE_PREFIX}${label} \`\`\`\``;
}

/** One line of user text inside Markdown: no line breaks, no syntax. */
function inlineMarkdownText(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>|~#]/g, "\\$&");
}

/**
 * A new vault gets a welcome note: scratch, or an import of ordinary files
 * (documents `.zip`, `.7z`, a folder, one file). A vault copied from a `.zip`,
 * a folder, or a backup is one the person already had, so it never gets one.
 * Core also skips the note when the imported root already has a `README.md`.
 */
export function vaultGetsWelcomeReadme(result: ImportDecision): boolean {
  return result.source !== null && createVaultMakesNewStore(result);
}

/**
 * Welcome note in the UI language. Every sentence comes from `locales/*.json`,
 * so a new locale needs no code. `undefined` when this create gets no note.
 */
export function buildVaultWelcomeFiles(
  result: ImportDecision & Pick<CreateVaultResult, "displayName" | "kdf" | "storageMode">,
  { t, dateFormat, onPhone, now = new Date() }: VaultWelcomeContext,
): VaultWelcomeFiles | undefined {
  if (!vaultGetsWelcomeReadme(result)) return undefined;

  const text = (key: WelcomeKey, params?: I18nParams) => t(`vault.welcome_readme.${key}`, params);
  /** The name of a control or window, as the screens show it. */
  const label = (key: I18nKey) => `**${t(key)}**`;
  const section = (heading: WelcomeKey, ...body: string[]) => [
    `## ${text(heading)}`,
    "",
    ...body,
    "",
  ];
  const row = (name: string, value: string) => `| ${name} | ${value} |`;
  const name = inlineMarkdownText(result.displayName);
  const views = {
    read: label("modal.file_manager.markdown.preview"),
    code: label("modal.file_manager.markdown.source"),
  };
  const secretLabel = text("secret_label");

  const lines = [
    `# ${name}`,
    "",
    text("intro"),
    "",
    row(text("field.name"), name),
    "| --- | --- |",
    row(text("field.created"), formatIsoDate(now.toISOString(), dateFormat)),
    row(
      text("field.unlock_effort"),
      kdfCostLabel(result.kdf ?? DEFAULT_KDF_COST, dateFormat.locale, t),
    ),
    "",
    ...section(
      "start_heading",
      `- ${text("start.import")}`,
      `- ${text("start.open")}`,
      `- ${text("start.lock")}`,
    ),
    ...section(
      "originals_heading",
      text("originals_body", {
        overwrite: label("overwrite.title"),
        more: label("app.menu.more"),
      }),
    ),
    ...section(
      "access_heading",
      `- ${text("access.password")}`,
      `- ${text("access.backups")}`,
      `- ${text("access.name")}`,
    ),
    ...(onPhone
      ? []
      : section(
          "apps_heading",
          storageModeIsPlaintext(result.storageMode)
            ? text("apps_plain")
            : text("apps_encrypted", {
                setting: label("modal.vault_settings.field.unlocked_folder.when_encrypted"),
                section: label("modal.vault_settings.section.unlocked_folder"),
              }),
        )),
    ...section(
      "secret_heading",
      text("secret_body", {
        fence: inlineSecretFence(secretLabel),
        read: views.read,
        copy: label("modal.file_manager.markdown.copy"),
      }),
      "",
      // The leading `*` hides the block and drops from its label.
      `${CODE_FENCE}${SECRET_FENCE_PREFIX}${secretLabel}`,
      text("secret_example"),
      CODE_FENCE,
    ),
    "---",
    "",
    text("footer", views),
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

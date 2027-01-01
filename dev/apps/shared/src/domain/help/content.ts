export const HELP_SECTIONS = [
  { id: "overview", defaultOpen: true },
  { id: "vault_list", defaultOpen: false },
  { id: "unlock_lock", defaultOpen: false },
  { id: "vault_settings", defaultOpen: false },
  { id: "backups", defaultOpen: false },
  { id: "app_settings", defaultOpen: false },
  { id: "data_folder", defaultOpen: false },
  { id: "logs", defaultOpen: false },
  { id: "security", defaultOpen: false },
  { id: "recovery", defaultOpen: false },
  { id: "updates", defaultOpen: false },
  { id: "licenses", defaultOpen: false },
] as const;

export type HelpSectionId = (typeof HELP_SECTIONS)[number]["id"];

export const HELP_SECTION_BODY_KEYS: Record<HelpSectionId, readonly string[]> = {
  overview: [
    "modal.help.body.overview.1",
    "modal.help.body.overview.2",
    "modal.help.body.overview.3",
    "modal.help.body.overview.4",
  ],
  vault_list: [
    "modal.help.body.vault_list.1",
    "modal.help.body.vault_list.2",
    "modal.help.body.vault_list.3",
  ],
  unlock_lock: [
    "modal.help.body.unlock_lock.1",
    "modal.help.body.unlock_lock.2",
    "modal.help.body.unlock_lock.3",
    "modal.help.body.unlock_lock.4",
  ],
  vault_settings: [
    "modal.help.body.vault_settings.1",
    "modal.help.body.vault_settings.2",
    "modal.help.body.vault_settings.3",
    "modal.help.body.vault_settings.4",
  ],
  backups: ["modal.help.body.backups.1", "modal.help.body.backups.2"],
  app_settings: ["modal.help.body.app_settings.1", "modal.help.body.app_settings.2"],
  data_folder: [
    "modal.help.body.data_folder.1",
    "modal.help.body.data_folder.2",
    "modal.help.body.data_folder.3",
    "modal.help.body.data_folder.4",
    "modal.help.body.data_folder.5",
  ],
  logs: ["modal.help.body.logs.1", "modal.help.body.logs.2"],
  security: [
    "modal.help.body.security.1",
    "modal.help.body.security.2",
    "modal.help.body.security.3",
    "modal.help.body.security.4",
    "modal.help.body.security.5",
    "modal.help.body.security.6",
    "modal.help.body.security.7",
  ],
  recovery: ["modal.help.body.recovery.1", "modal.help.body.recovery.2"],
  updates: ["modal.help.body.updates.1"],
  licenses: ["modal.help.body.licenses.1"],
};

export function helpSectionTitleKey(sectionId: HelpSectionId): string {
  return `modal.help.section.${sectionId}`;
}

export function defaultOpenHelpSections(): Set<HelpSectionId> {
  return new Set(
    HELP_SECTIONS.filter((section) => section.defaultOpen).map((section) => section.id),
  );
}

# Language and localization policy

**Applies to:** Upriv repository, product bundles, implementation, and documentation.

## Rule: English everywhere

All **non-UI** project text must be in **English**:

| In scope | Examples |
|----------|----------|
| Documentation | `README.md`, `prd.md`, `sdd.md`, `LOCALE.md`, package READMEs |
| Settings & data | TOML keys/comments, JSON field names, log messages, error codes |
| Code | Identifiers, comments, commit messages, CLI help |
| API / FFI | Command names, event names, structured errors |

**Not allowed** in the above: Portuguese (or any other language) prose, labels, or comments — except where noted below.

## Exception: UI strings via i18n only

**User-visible UI text** must never be hardcoded in source or config as full sentences in a specific language.

Use **stable keys** and locale files:

```
dev/apps/shared/locales/
├── en.json      # English (default / fallback)
├── pt-BR.json   # Portuguese (Brazil)
├── es.json      # Spanish
└── README.md
```

Electron main keeps native quit copy in `apps/electron/src/quitCopy.ts`. The locale tests check it against the shared translations. The renderer uses the shared strings for Quit now confirmation.

### The product name

Upriv is a name: no locale translates it, and every text writes it Upriv (capital U, the rest lowercase). Lowercase `upriv` appears only inside technical names (`.upriv`, `upriv-unlocked`, `upriv-backups`, `com.upriv.*`), which every locale keeps as they are.

### Delete and Remove

**Delete** erases data (`Excluir` or `Apagar`; `Eliminar` or `Borrar`). **Remove** takes something off a list or out of a place, and its files stay (`Remover` or `Tirar`; `Quitar`). No text uses one for the other.

### Pin

**Pin** keeps a backup that rotation would delete (`Fixar`; `Fijar`), and a backup so kept is **pinned** (`Fixado`; `Fijada`). The folder on the disk is `saves` in every language. No text says **Save** for it.

### Settings

**Settings** are `Configurações` and `Configuración`, never `Preferências` or `Ajustes` (a phone's own settings keep the name the phone gives them). Names in every layer: [`naming.md`](../../.agent/rules/naming.md).

### Plain text

A **plain-text** vault, folder, or export (adjective), **plain text** (noun). `texto puro` in Portuguese and `texto plano` in Spanish, never another word for it.

### Key naming

- Dot-separated, lowercase: `vault.status.unlocked`, `action.lock`, `modal.backup.title`
- Keys are **English slugs** (not Portuguese words)
- Values are translated per locale file

### Runtime locale

The language is saved in `.upriv/app_settings.toml`:

```toml
[ui]
locale = "en"   # "en" | "pt-BR" | "es"
```

- Default locale: **`en`**; a locale outside `SUPPORTED_LOCALES` loads `en`
- Every locale file carries every key of `en.json` (`locales-parity.test.ts`). A key missing from the catalog renders as the key itself
- Adding a locale = new `dev/apps/shared/locales/<tag>.json` + register in `SUPPORTED_LOCALES`, `@upriv/shared` `loadLocale` (desktop), mobile `loadMobileLocale`, and Electron `QUIT_COPY`

### What maps to i18n keys

| Use key | Do not use key for |
|---------|-------------------|
| Button labels, titles, toasts, dialogs | Vault IDs (`vault-example-1`, …) — user-defined |
| State badges (`open`, `closed`, `recovery`) | Technical persistence values in JSON/manifest |
| Warnings, confirmations, empty states | File paths, crypto algorithm names |
| Settings labels in the app UI | `7zz` / CLI output (English logs OK) |

**Persistence / protocol** stay English identifiers: `open`, `closed`, `recovery`, `encrypted`, `plain_text` — UI translates them for display via `vault.status.*` keys.

### PRD / SDD convention

- Documents are written in **English**
- Where UX copy matters, reference **i18n keys** (e.g. “shows `vault.status.locked`”) instead of embedding Portuguese UI text

## In the code

- Desktop loads `dev/apps/shared/locales/{locale}.json` through `@upriv/shared` `loadLocale`; mobile through `loadMobileLocale`
- No hardcoded UI sentences in Rust/TS, outside the Electron quit prompt above
- Errors cross the wire as `snake_case` codes (`UprivError::WrongPassword` → `wrong_password`); the UI maps each code to a key (`error.wrong_password`)

## Related files

- `dev/apps/shared/locales/en.json` — English UI catalog (reference)
- `dev/apps/shared/locales/pt-BR.json` — Portuguese UI catalog
- `dev/apps/shared/locales/es.json` — Spanish UI catalog
- `dev/docs/prd.md`, `dev/docs/sdd.md` — English product/engineering docs

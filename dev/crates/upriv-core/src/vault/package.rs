//! The package every vault and single-backup export writes: an outer folder
//! named like the archive file (`My notes-upriv`, `My notes-plain-text`,
//! `My notes-sevenzip`, or `Before trip-backup`), holding a vault folder
//! named after the vault's id (`my-notes/`). Import names the new vault after
//! the name its settings carry ([`imported_vault_name`]), so renaming the
//! archive file keeps the vault's name.
//!
//! The vault folder holds what the vault folder holds on the disk and nothing
//! else. What Upriv keeps about the file, `.upriv-meta/`, sits beside it inside
//! the outer package folder (`My notes-plain-text/.upriv-meta/`): the settings
//! and layout a `.7z` or plain-text `.zip` carries, or a backup's
//! `upriv-backup.json`.
//!
//! When importing, a package may also appear without its outer folder
//! (`my-notes/` and optional `.upriv-meta/` at the archive root) when an
//! archive was extracted and re-packed without the outer wrapper.

use crate::paths::vault_folder_name;

use crate::store::META_DIR;

/// What an export holds, as its archive file and package folder say.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PackageKind {
    /// A `.zip` of `store/`: the vault's ciphertext.
    Store,
    /// A plain-text `.zip`: the vault's readable files.
    PlainText,
    /// A `.7z` of the vault's readable files.
    SevenZip,
}

impl PackageKind {
    fn suffix(self) -> &'static str {
        match self {
            Self::Store => "upriv",
            Self::PlainText => "plain-text",
            Self::SevenZip => "sevenzip",
        }
    }

    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Store | Self::PlainText => "zip",
            Self::SevenZip => "7z",
        }
    }
}

/// The name an export of `display_name` as `kind` starts from, before its
/// number and extension: `Notes-upriv` (`vaultExportFilename` in
/// `@upriv/shared`).
pub(crate) fn export_stem(display_name: &str, kind: PackageKind) -> String {
    format!("{}-{}", vault_folder_name(display_name), kind.suffix())
}

/// The folder structure of a package: an outer folder (`Some`) holding the
/// vault folder (every export), or the vault folder directly at the archive
/// root (`None`, when an imported archive was re-packed without the outer
/// folder).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Package {
    /// Named like the archive file, without its extension.
    pub(crate) outer: Option<String>,
    /// Named after the vault's id.
    pub(crate) vault: String,
}

impl Package {
    /// The export package of the archive file `stem` plus its extension,
    /// holding the vault `vault_id`.
    pub(crate) fn new(stem: &str, vault_id: &str) -> Self {
        Self {
            outer: Some(stem.to_string()),
            vault: vault_id.to_string(),
        }
    }

    /// A package with no outer wrapper: `vault_id/` directly at the archive
    /// root, with optional `.upriv-meta/` beside it.
    pub(crate) fn single_folder(vault_id: &str) -> Self {
        Self {
            outer: None,
            vault: vault_id.to_string(),
        }
    }

    /// The outer package folder (`My notes-upriv`), when present.
    pub(crate) fn outer(&self) -> Option<&str> {
        self.outer.as_deref()
    }

    /// The folder the vault's own files sit in: `My notes-upriv/my-notes`,
    /// or `my-notes` when there is no outer folder.
    pub(crate) fn root(&self) -> String {
        match &self.outer {
            Some(outer) => format!("{outer}/{}", self.vault),
            None => self.vault.clone(),
        }
    }

    /// The package's directory entries as zip folder names, outer first.
    pub(crate) fn folders(&self) -> Vec<String> {
        match &self.outer {
            Some(outer) => vec![format!("{outer}/"), format!("{outer}/{}/", self.vault)],
            None => vec![format!("{}/", self.vault)],
        }
    }

    /// `path` under the vault folder (a vault path, its leading `/` dropped)
    /// as an archive member: `My notes-upriv/my-notes/docs/a.txt`.
    pub(crate) fn member(&self, path: &str) -> String {
        format!("{}/{}", self.root(), path.trim_start_matches('/'))
    }

    /// The path under the vault folder that the member `name` is (`/` as its
    /// separator), or `None` for the package's folders and anything outside
    /// the vault folder.
    pub(crate) fn inside<'a>(&self, name: &'a str) -> Option<&'a str> {
        self.under(name, &self.vault)
    }

    /// The path under `.upriv-meta/`, beside the vault folder, that the
    /// member `name` is, or `None` for anything else.
    pub(crate) fn meta<'a>(&self, name: &'a str) -> Option<&'a str> {
        self.under(name, META_DIR)
    }

    /// `path`, relative to the package folder, as an archive member beside
    /// the vault folder: `My notes-plain-text/.upriv-meta/vault_settings.toml` (or
    /// `.upriv-meta/vault_settings.toml` without an outer folder).
    pub(crate) fn beside(&self, path: &str) -> String {
        let path = path.trim_start_matches('/');
        match &self.outer {
            Some(outer) => format!("{outer}/{path}"),
            None => path.to_string(),
        }
    }

    fn under<'a>(&self, name: &'a str, folder: &str) -> Option<&'a str> {
        let rest = name.trim_start_matches('/');
        let rest = match &self.outer {
            Some(outer) => rest.strip_prefix(outer.as_str())?.strip_prefix('/')?,
            None => rest,
        };
        let rest = rest
            .strip_prefix(folder)?
            .strip_prefix('/')?
            .trim_end_matches('/');
        (!rest.is_empty()).then_some(rest)
    }

    /// The two-folder export package (`<outer>/<vault>/…`, plus optional
    /// `<outer>/.upriv-meta/…`) formed by `members`, when they form one.
    /// What a system leaves in an archive (`__MACOSX`, `.DS_Store`) does not
    /// count.
    pub(crate) fn find_two_folder<'a>(
        members: impl IntoIterator<Item = (&'a str, bool)>,
    ) -> Option<Self> {
        let mut outer: Option<String> = None;
        let mut vault: Option<String> = None;
        for (name, is_dir) in members {
            let name = name.replace('\\', "/");
            if name.trim_matches('/').is_empty() || is_os_junk(&name) {
                continue;
            }
            let parts = split_safe_parts(&name)?;
            if parts[0] == META_DIR || !same(&mut outer, parts[0]) {
                return None;
            }
            match parts.len() {
                1 if !is_dir => return None,
                1 => {}
                2 if !is_dir => return None,
                2 if parts[1] == META_DIR => {}
                _ if parts[1] == META_DIR => {}
                _ if !same(&mut vault, parts[1]) => return None,
                _ => {}
            }
        }
        Some(Self::new(&outer?, &vault?))
    }

    /// [`Self::find_two_folder`] over zip entry names, where a folder ends
    /// with `/`.
    pub(crate) fn find_two_folder_in_zip<'a>(
        names: impl IntoIterator<Item = &'a str>,
    ) -> Option<Self> {
        Self::find_two_folder(names.into_iter().map(|name| (name, name.ends_with('/'))))
    }

    /// The single-folder package (`<vault>/…`, plus optional
    /// `.upriv-meta/…` at the archive root) formed by `members`, when they
    /// form one. What a system leaves in an archive (`__MACOSX`, `.DS_Store`)
    /// does not count.
    pub(crate) fn find_one_folder<'a>(
        members: impl IntoIterator<Item = (&'a str, bool)>,
    ) -> Option<Self> {
        let mut vault: Option<String> = None;
        for (name, is_dir) in members {
            let name = name.replace('\\', "/");
            if name.trim_matches('/').is_empty() || is_os_junk(&name) {
                continue;
            }
            let parts = split_safe_parts(&name)?;
            let top = parts[0];
            match parts.len() {
                1 if !is_dir => return None,
                1 if top == META_DIR => {}
                _ if top == META_DIR => {}
                _ if !same(&mut vault, top) => return None,
                _ => {}
            }
        }
        Some(Self::single_folder(&vault?))
    }

    /// [`Self::find_one_folder`] over zip entry names, where a folder ends
    /// with `/`.
    pub(crate) fn find_one_folder_in_zip<'a>(
        names: impl IntoIterator<Item = &'a str>,
    ) -> Option<Self> {
        Self::find_one_folder(names.into_iter().map(|name| (name, name.ends_with('/'))))
    }

    /// True when `name` is the package's outer folder, vault folder, or
    /// `.upriv-meta/` folder itself (not a file or subfolder inside them).
    pub(crate) fn is_package_folder(&self, name: &str) -> bool {
        let trimmed = name.trim_matches('/');
        if trimmed.is_empty() {
            return false;
        }
        match &self.outer {
            Some(outer) => {
                trimmed == outer
                    || trimmed == format!("{outer}/{}", self.vault)
                    || trimmed == format!("{outer}/{META_DIR}")
            }
            None => trimmed == self.vault || trimmed == META_DIR,
        }
    }
}

/// The name a vault made from what was chosen takes: the name the settings it
/// carries hold, as the person typed it, or else that of the vault's folder,
/// the id of the vault it came from. `None` when it has neither.
pub(crate) fn imported_vault_name(carried: Option<&str>, folder: Option<&str>) -> Option<String> {
    carried
        .filter(|name| !name.trim().is_empty())
        .or(folder)
        .map(str::to_string)
}

fn split_safe_parts(name: &str) -> Option<Vec<&str>> {
    let parts: Vec<&str> = name.split('/').filter(|part| !part.is_empty()).collect();
    if parts.is_empty() || parts.iter().any(|part| *part == "." || *part == "..") {
        return None;
    }
    Some(parts)
}

fn same(slot: &mut Option<String>, part: &str) -> bool {
    match slot {
        Some(current) => current == part,
        None => {
            *slot = Some(part.to_string());
            true
        }
    }
}

/// A folder or file a system leaves in an archive: `__MACOSX`, `.DS_Store`.
pub(crate) fn is_os_junk(name: &str) -> bool {
    name.split(['/', '\\'])
        .any(|part| part == "__MACOSX" || part == ".DS_Store")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_export_is_named_after_the_vault_and_holds_its_id() {
        assert_eq!(export_stem("Notes", PackageKind::Store), "Notes-upriv");
        assert_eq!(
            export_stem("Notes: 2026", PackageKind::PlainText),
            "Notes_ 2026-plain-text"
        );
        assert_eq!(export_stem("CON", PackageKind::SevenZip), "vault-sevenzip");
        let package = Package::new("Notes-upriv", "notes-2026");
        assert_eq!(package.outer(), Some("Notes-upriv"));
        assert_eq!(package.root(), "Notes-upriv/notes-2026");
        assert_eq!(
            package.folders(),
            ["Notes-upriv/", "Notes-upriv/notes-2026/"]
        );
        assert_eq!(package.member("a/b.txt"), "Notes-upriv/notes-2026/a/b.txt");
        assert_eq!(
            package.beside(".upriv-meta/vault_settings.toml"),
            "Notes-upriv/.upriv-meta/vault_settings.toml"
        );
    }

    #[test]
    fn an_import_takes_the_name_its_settings_carry_or_else_the_vault_folder() {
        let named = |carried, folder| imported_vault_name(carried, folder);
        let folder = Some("my-notes");
        assert_eq!(
            named(Some("My notes: 2026"), folder).as_deref(),
            Some("My notes: 2026")
        );
        assert_eq!(named(None, folder).as_deref(), folder);
        assert_eq!(named(Some("  "), folder).as_deref(), folder);
        assert_eq!(named(None, None), None);
    }

    #[test]
    fn find_two_folder_matches_outer_and_vault_with_optional_settings() {
        let found = Package::find_two_folder_in_zip([
            "Notes-upriv/",
            "Notes-upriv/notes/",
            "Notes-upriv/notes/vault_settings.toml",
            "Notes-upriv/notes/store/header/vault.header",
            "__MACOSX/Notes-upriv/._notes",
        ])
        .unwrap();
        assert_eq!(found, Package::new("Notes-upriv", "notes"));
        assert_eq!(found.inside("Notes-upriv/notes/store/x"), Some("store/x"));
        assert_eq!(found.inside("Notes-upriv/notes/"), None);
        assert_eq!(found.inside("Other/notes/store/x"), None);
        assert_eq!(found.inside("Notes-upriv/notesx/a"), None);
        // An empty vault is the two package folders.
        assert_eq!(
            Package::find_two_folder([("O", true), ("O/V", true)]),
            Some(Package::new("O", "V"))
        );

        let with_meta = Package::find_two_folder_in_zip([
            "Notes-plain-text/.upriv-meta/vault_settings.toml",
            "Notes-plain-text/.upriv-meta/README.md",
            "Notes-plain-text/notes/docs/hi.txt",
        ])
        .unwrap();
        assert_eq!(with_meta, Package::new("Notes-plain-text", "notes"));
        assert_eq!(
            with_meta.meta("Notes-plain-text/.upriv-meta/vault_settings.toml"),
            Some("vault_settings.toml")
        );
        assert_eq!(with_meta.meta("Notes-plain-text/.upriv-meta/"), None);
        assert_eq!(
            with_meta.meta("Notes-plain-text/notes/.upriv-meta/vault_settings.toml"),
            None
        );
        assert_eq!(
            with_meta.inside("Notes-plain-text/.upriv-meta/vault_settings.toml"),
            None
        );
        // A settings folder alone names no vault folder.
        assert_eq!(
            Package::find_two_folder_in_zip(["O/.upriv-meta/vault_settings.toml"]),
            None
        );
        // Anything outside breaks the two-folder package.
        for names in [
            &["a.txt"][..],
            &["O/a.txt"][..],
            &["O/a.txt", "O/V/b.txt"][..],
            &["O/V/a.txt", "O/W/b.txt"][..],
            &["O/V/a.txt", "P/V/b.txt"][..],
            &["O/V/../W/a.txt"][..],
            &[".upriv-meta/vault_settings.toml", "V/a.txt"][..],
        ] {
            assert_eq!(
                Package::find_two_folder_in_zip(names.iter().copied()),
                None,
                "{names:?}"
            );
        }
    }

    #[test]
    fn find_one_folder_matches_repacked_vault_with_optional_settings() {
        let found = Package::find_one_folder_in_zip([
            ".upriv-meta/vault_settings.toml",
            "notes/",
            "notes/docs/hi.txt",
        ])
        .unwrap();
        assert_eq!(found, Package::single_folder("notes"));
        assert_eq!(found.outer(), None);
        assert_eq!(found.root(), "notes");
        assert_eq!(found.folders(), ["notes/"]);
        assert_eq!(found.inside("notes/docs/hi.txt"), Some("docs/hi.txt"));
        assert_eq!(
            found.meta(".upriv-meta/vault_settings.toml"),
            Some("vault_settings.toml")
        );
        assert_eq!(
            found.beside(".upriv-meta/vault_settings.toml"),
            ".upriv-meta/vault_settings.toml"
        );
        assert!(found.is_package_folder("notes/"));
        assert!(found.is_package_folder(".upriv-meta/"));
        assert!(!found.is_package_folder("notes/docs/"));

        for names in [
            &["a.txt"][..],
            &["a.txt", "V/b.txt"][..],
            &["V/a.txt", "W/b.txt"][..],
            &[".upriv-meta/vault_settings.toml"][..],
            &["V/../W/a.txt"][..],
        ] {
            assert_eq!(
                Package::find_one_folder_in_zip(names.iter().copied()),
                None,
                "{names:?}"
            );
        }
    }
}

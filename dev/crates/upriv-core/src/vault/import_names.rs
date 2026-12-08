//! The names an import that walks a folder or an archive gives what it brings
//! in, all decided before anything is written, so the index never holds two
//! equal paths and no item is refused for its name. Every name is made
//! portable ([`portable_name`]). A file whose name is taken in its folder
//! takes the first free number (`photo_2.jpg`); a folder joins the folder of
//! its name, or takes a number when a file holds that name; and Upriv's own
//! names ([`is_upriv_name`]) count as taken. The order of the calls decides
//! which of two equal names keeps it, so a plan names its items in its own
//! order.

use std::collections::HashMap;

use crate::store::{first_free, is_upriv_name, join_name, portable_name, SEED_LOGICAL_PATH};

/// What a name in a folder of the import holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    File,
    Folder,
}

/// The names one import gave, by folder. Paths are from the import's top: the
/// vault's top folder for a new vault, or the folder an import into a vault
/// lands under.
pub(super) struct ImportNames {
    /// The import's top is the vault's top folder, the only one where the
    /// seed's name is Upriv's.
    at_vault_root: bool,
    /// What each folder of the import holds, by its path (`""` the top).
    held: HashMap<String, HashMap<String, Held>>,
    /// Each folder an archive names, by its path in the archive.
    folders: HashMap<String, String>,
    /// The archive's folders and files whose own name the rule changed.
    renamed: usize,
}

impl ImportNames {
    pub(super) fn new(at_vault_root: bool) -> Self {
        Self {
            at_vault_root,
            held: HashMap::new(),
            folders: HashMap::new(),
            renamed: 0,
        }
    }

    /// The path of the folder `name`, a portable name, in the folder `parent`
    /// of the import.
    pub(super) fn folder_in(&mut self, parent: &str, name: &str) -> String {
        self.place(parent, name, Held::Folder)
    }

    /// The path of the file `name`, a portable name, in the folder `parent`
    /// of the import.
    pub(super) fn file_in(&mut self, parent: &str, name: &str) -> String {
        self.place(parent, name, Held::File)
    }

    /// The path of the folder an archive names `source` (`docs/a:b`), with
    /// each folder above it. Empty and `.` parts name nothing; every folder
    /// of the archive is named once, the first time it is asked for.
    pub(super) fn folder(&mut self, source: &str) -> String {
        let mut seen = String::new();
        let mut path = String::new();
        for part in parts(source) {
            seen = join_name(&seen, part);
            if let Some(known) = self.folders.get(&seen) {
                path = known.clone();
                continue;
            }
            path = self.renamed_place(&path, part, Held::Folder);
            self.folders.insert(seen.clone(), path.clone());
        }
        path
    }

    /// The path of the file an archive names `source`, in the folder of its
    /// parent ([`Self::folder`]).
    pub(super) fn file(&mut self, source: &str) -> String {
        let (parent, name) = match source.trim_end_matches('/').rsplit_once('/') {
            Some((parent, name)) => (self.folder(parent), name),
            None => (String::new(), source),
        };
        self.renamed_place(&parent, name, Held::File)
    }

    /// The archive's folders and files whose own name the rule changed, each
    /// counted once.
    pub(super) fn renamed(&self) -> usize {
        self.renamed
    }

    fn renamed_place(&mut self, parent: &str, raw: &str, kind: Held) -> String {
        let name = portable_name(raw);
        if name != raw {
            self.renamed += 1;
        }
        self.place(parent, &name, kind)
    }

    fn place(&mut self, parent: &str, name: &str, kind: Held) -> String {
        let at_vault_root = self.at_vault_root;
        let held = self.held.entry(parent.to_string()).or_default();
        let leaf = first_free(name, kind == Held::Folder, |candidate| {
            let path = join_name(parent, candidate);
            if is_upriv_name(&path) && (at_vault_root || path != SEED_LOGICAL_PATH) {
                return true;
            }
            // A folder joins the folder of its name; anything else held there
            // takes the name.
            held.get(candidate)
                .is_some_and(|&there| there == Held::File || kind == Held::File)
        });
        held.entry(leaf.clone()).or_insert(kind);
        join_name(parent, &leaf)
    }
}

/// The parts of an archive's path that name something.
fn parts(source: &str) -> impl Iterator<Item = &str> {
    source
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_made_portable_and_numbered_when_taken() {
        let mut names = ImportNames::new(true);
        assert_eq!(names.file("a:b.txt"), "a_b.txt");
        assert_eq!(names.file("a_b.txt"), "a_b_2.txt");
        assert_eq!(names.file("aux.txt"), "aux_.txt");
        assert_eq!(names.file("nota."), "nota");
        assert_eq!(names.renamed(), 3);
    }

    #[test]
    fn a_folder_joins_the_folder_of_its_name_and_a_file_never_does() {
        let mut names = ImportNames::new(true);
        assert_eq!(names.file("x:y/a.txt"), "x_y/a.txt");
        assert_eq!(names.file("x_y/b.txt"), "x_y/b.txt");
        assert_eq!(names.file("x_y/a.txt"), "x_y/a_2.txt");
        // A file holds `notes`, so the folder takes a number, and the other
        // way round.
        assert_eq!(names.file("notes"), "notes");
        assert_eq!(names.folder("notes/"), "notes_2");
        assert_eq!(names.folder("photos"), "photos");
        assert_eq!(names.file("photos"), "photos_2");
        // A folder the archive names again is the one it named first.
        assert_eq!(names.file("notes/c.txt"), "notes_2/c.txt");
        assert_eq!(names.file("./docs//d.txt"), "docs/d.txt");
        assert_eq!(names.file("../e.txt"), "_/e.txt");
        assert_eq!(names.renamed(), 2);
    }

    #[test]
    fn upriv_s_names_are_taken_and_the_seed_only_in_the_vault_s_top_folder() {
        let mut new_vault = ImportNames::new(true);
        assert_eq!(new_vault.file("upriv-seed.txt"), "upriv-seed_2.txt");
        assert_eq!(new_vault.file("docs/upriv-seed.txt"), "docs/upriv-seed.txt");
        assert_eq!(
            new_vault.file("docs/.upriv-workspace.json"),
            "docs/.upriv-workspace_2.json"
        );
        assert_eq!(new_vault.folder(".upriv-meta."), ".upriv-meta_2");
        let mut landed = ImportNames::new(false);
        assert_eq!(landed.file_in("", "upriv-seed.txt"), "upriv-seed.txt");
        assert_eq!(
            landed.file_in("", ".upriv-workspace.json"),
            ".upriv-workspace_2.json"
        );
    }
}

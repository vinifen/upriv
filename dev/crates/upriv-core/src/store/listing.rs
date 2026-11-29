//! What the file manager's explorer reads from an open vault's index: the
//! direct children of the folders it shows, a search by name, the files that
//! cannot be read, and whether paths still exist. Nothing here sends the whole
//! tree: a vault of any size answers with what is on screen.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;

use super::index::{FileProblem, VaultIndex, VaultNode};
use super::tree::{file_name, from_ui_path, is_reserved_logical, to_ui_path};

/// Most entries a search names. Past it the answer says so (`truncated`).
pub const SEARCH_MATCH_LIMIT: usize = 2_000;

/// How much of a folder a vault of chosen files holds in its plain-text
/// folder, counted over the files under it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderPresence {
    All,
    Some,
    None,
}

/// Whether a path of a vault of chosen files is in its plain-text folder now.
/// Absent for any other vault, whose listing carries no marks.
pub type FolderMarks<'a> = Option<&'a dyn Fn(&str) -> bool>;

/// One child of a listed folder.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct TreeEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub node_type: &'static str,
    /// In the plain-text folder right now. Only a vault of chosen files sets it.
    #[serde(rename = "inFolder", skip_serializing_if = "Option::is_none")]
    pub in_folder: Option<bool>,
    /// Folders of a vault of chosen files only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence: Option<FolderPresence>,
    /// What keeps this file from being read in full. Files only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<FileProblem>,
    /// A folder that holds nothing the explorer shows, so opening it lists
    /// nothing more.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub empty: bool,
}

/// One folder the explorer asked for, by its UI path.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FolderListing {
    pub path: String,
    /// The folder's own name; the root answers the vault's display name.
    pub name: String,
    /// Its direct children in explorer order; `None` when the path is gone,
    /// is a file, or is no vault path.
    pub children: Option<Vec<TreeEntry>>,
    #[serde(rename = "inFolder", skip_serializing_if = "Option::is_none")]
    pub in_folder: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence: Option<FolderPresence>,
}

/// A search answer: the entries whose name holds the query and the folders
/// that lead to them, nested. Wire DTO of `@upriv/shared` `FileTreeNode`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FileTreeNode {
    pub name: String,
    #[serde(rename = "type")]
    pub node_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileTreeNode>>,
    #[serde(rename = "inFolder", skip_serializing_if = "Option::is_none")]
    pub in_folder: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence: Option<FolderPresence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<FileProblem>,
}

/// A file that cannot be read in full, by its UI path.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ProblemFile {
    pub path: String,
    pub problem: FileProblem,
}

/// Whether a UI path is a file, a folder, or gone.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PathStat {
    pub path: String,
    #[serde(rename = "type")]
    pub node_type: Option<&'static str>,
}

const FOLDER: &str = "folder";
const FILE: &str = "file";

/// The listed node, skipping what the vault keeps for itself.
fn listed_nodes(index: &VaultIndex) -> impl Iterator<Item = &VaultNode> {
    index
        .nodes()
        .iter()
        .filter(|node| !is_reserved_logical(&node.path))
}

/// Each folder above `path`, from the root (`""`) down to its parent.
fn ancestors(path: &str) -> impl Iterator<Item = &str> {
    std::iter::once("").chain(path.match_indices('/').map(move |(at, _)| &path[..at]))
}

/// Explorer order among siblings: folders first, then by name in any case.
fn sibling_order(a_folder: bool, a: &str, b_folder: bool, b: &str) -> Ordering {
    b_folder
        .cmp(&a_folder)
        .then_with(|| a.to_lowercase().cmp(&b.to_lowercase()))
        .then_with(|| a.cmp(b))
}

/// Explorer order of two whole paths: by their first differing part, where a
/// part that is not the last, or the last of a folder, is a folder.
fn tree_order(a: &str, a_folder: bool, b: &str, b_folder: bool) -> Ordering {
    let a_parts: Vec<&str> = a.split('/').collect();
    let b_parts: Vec<&str> = b.split('/').collect();
    for (at, (pa, pb)) in a_parts.iter().zip(&b_parts).enumerate() {
        if pa == pb {
            continue;
        }
        let fa = at + 1 < a_parts.len() || a_folder;
        let fb = at + 1 < b_parts.len() || b_folder;
        return sibling_order(fa, pa, fb, pb);
    }
    a_parts.len().cmp(&b_parts.len())
}

/// What each path of one call is: its own node, or, for a folder with no node
/// of its own, the nodes under it. The folders above every node are gathered
/// once, on the first path the index does not hold, so asking for many paths
/// that are gone (an import's folders) walks the index once, not once each.
struct PathKinds<'a> {
    index: &'a VaultIndex,
    above_nodes: std::cell::OnceCell<HashSet<&'a str>>,
}

impl<'a> PathKinds<'a> {
    fn new(index: &'a VaultIndex) -> Self {
        Self {
            index,
            above_nodes: std::cell::OnceCell::new(),
        }
    }

    /// `""` is the root. `None` when nothing is there.
    fn of(&self, path: &str) -> Option<&'static str> {
        if path.is_empty() {
            return Some(FOLDER);
        }
        if is_reserved_logical(path) {
            return None;
        }
        match self.index.find(path) {
            Some(node) if node.is_dir() => Some(FOLDER),
            Some(_) => Some(FILE),
            None => self
                .above_nodes
                .get_or_init(|| {
                    listed_nodes(self.index)
                        .flat_map(|node| ancestors(&node.path))
                        .collect()
                })
                .contains(path)
                .then_some(FOLDER),
        }
    }
}

/// Presence of each folder in `wanted`, counted over the files under it, as
/// the explorer shows it: a folder with files is `all`, `some`, or `none` of
/// them; a folder with none takes its own mark; the root with none has no
/// entry.
fn presence_of(
    index: &VaultIndex,
    wanted: &HashSet<String>,
    in_folder: &dyn Fn(&str) -> bool,
) -> HashMap<String, FolderPresence> {
    let mut counts: HashMap<&str, (u64, u64)> = HashMap::new();
    for node in listed_nodes(index).filter(|node| !node.is_dir()) {
        let held = in_folder(&node.path);
        for folder in ancestors(&node.path) {
            if wanted.contains(folder) {
                let count = counts.entry(folder).or_default();
                count.0 += u64::from(held);
                count.1 += 1;
            }
        }
    }
    let mut presence = HashMap::new();
    for folder in wanted {
        let (held, total) = counts.get(folder.as_str()).copied().unwrap_or((0, 0));
        let mark = if total > 0 {
            Some(if held == 0 {
                FolderPresence::None
            } else if held == total {
                FolderPresence::All
            } else {
                FolderPresence::Some
            })
        } else if folder.is_empty() {
            None
        } else if in_folder(folder) {
            Some(FolderPresence::All)
        } else {
            Some(FolderPresence::None)
        };
        if let Some(mark) = mark {
            presence.insert(folder.clone(), mark);
        }
    }
    presence
}

fn root_mark(path: &str, in_folder: &dyn Fn(&str) -> bool) -> bool {
    path.is_empty() || in_folder(path)
}

/// One child of a listed folder while the index is walked.
#[derive(Default)]
struct Child {
    folder: bool,
    /// Something the explorer shows is under it.
    holds: bool,
    problem: Option<FileProblem>,
}

/// The direct children of each folder of `ui_paths`, from one pass over the
/// index. A path that does not parse, is gone, or is a file answers `None`.
pub fn list_folders(
    index: &VaultIndex,
    root_name: &str,
    ui_paths: &[String],
    marks: FolderMarks<'_>,
) -> Vec<FolderListing> {
    let kinds = PathKinds::new(index);
    let asked: Vec<(String, Option<String>)> = ui_paths
        .iter()
        .map(|ui| {
            let logical = from_ui_path(ui)
                .ok()
                .filter(|path| kinds.of(path) == Some(FOLDER));
            (ui.clone(), logical)
        })
        .collect();
    let wanted: HashSet<&str> = asked
        .iter()
        .filter_map(|(_, logical)| logical.as_deref())
        .collect();

    // Name → what the explorer shows of it, per wanted folder.
    let mut children: HashMap<&str, BTreeMap<String, Child>> = HashMap::new();
    for node in listed_nodes(index) {
        let path = node.path.as_str();
        for folder in ancestors(path) {
            if !wanted.contains(folder) {
                continue;
            }
            let rest = if folder.is_empty() {
                path
            } else {
                &path[folder.len() + 1..]
            };
            let (name, below) = match rest.split_once('/') {
                Some((name, _)) => (name, true),
                None => (rest, false),
            };
            let entry = children
                .entry(folder)
                .or_default()
                .entry(name.to_string())
                .or_default();
            entry.folder |= below || node.is_dir();
            entry.holds |= below;
            if !below && !node.is_dir() {
                entry.problem = node.problem;
            }
        }
    }

    let presence = marks.map(|in_folder| {
        let mut folders: HashSet<String> = wanted.iter().map(|path| path.to_string()).collect();
        for (folder, names) in &children {
            for (name, child) in names {
                if child.folder {
                    folders.insert(join(folder, name));
                }
            }
        }
        presence_of(index, &folders, in_folder)
    });

    asked
        .into_iter()
        .map(|(ui, logical)| {
            let name = match logical.as_deref() {
                Some("") => root_name.to_string(),
                Some(path) => file_name(path).to_string(),
                None => from_ui_path(&ui)
                    .ok()
                    .map(|path| {
                        if path.is_empty() {
                            root_name.to_string()
                        } else {
                            file_name(&path).to_string()
                        }
                    })
                    .unwrap_or_default(),
            };
            let Some(folder) = logical else {
                return FolderListing {
                    path: ui,
                    name,
                    children: None,
                    in_folder: None,
                    presence: None,
                };
            };
            let mut entries: Vec<TreeEntry> = children
                .get(folder.as_str())
                .into_iter()
                .flatten()
                .map(|(name, child)| {
                    let path = join(&folder, name);
                    TreeEntry {
                        name: name.clone(),
                        node_type: if child.folder { FOLDER } else { FILE },
                        in_folder: marks.map(|in_folder| in_folder(&path)),
                        presence: if child.folder {
                            presence.as_ref().and_then(|p| p.get(&path).copied())
                        } else {
                            None
                        },
                        problem: if child.folder { None } else { child.problem },
                        empty: child.folder && !child.holds,
                    }
                })
                .collect();
            entries.sort_by(|a, b| {
                sibling_order(
                    a.node_type == FOLDER,
                    &a.name,
                    b.node_type == FOLDER,
                    &b.name,
                )
            });
            FolderListing {
                path: ui,
                name,
                children: Some(entries),
                in_folder: marks.map(|in_folder| root_mark(&folder, in_folder)),
                presence: presence.as_ref().and_then(|p| p.get(&folder).copied()),
            }
        })
        .collect()
}

fn join(folder: &str, name: &str) -> String {
    if folder.is_empty() {
        name.to_string()
    } else {
        format!("{folder}/{name}")
    }
}

/// The entries whose name holds `query`, in any case, and the folders that
/// lead to them; under a matching folder only what matches too. At most
/// [`SEARCH_MATCH_LIMIT`] matches, the first in explorer order; the flag says
/// more matched. A blank query matches nothing.
pub fn search_tree(
    index: &VaultIndex,
    root_name: &str,
    query: &str,
    marks: FolderMarks<'_>,
) -> (FileTreeNode, bool) {
    let needle = query.trim().to_lowercase();
    let mut matches: Vec<&VaultNode> = if needle.is_empty() {
        Vec::new()
    } else {
        listed_nodes(index)
            .filter(|node| file_name(&node.path).to_lowercase().contains(&needle))
            .collect()
    };
    matches.sort_by(|a, b| tree_order(&a.path, a.is_dir(), &b.path, b.is_dir()));
    let truncated = matches.len() > SEARCH_MATCH_LIMIT;
    matches.truncate(SEARCH_MATCH_LIMIT);

    #[derive(Default)]
    struct Acc {
        folder: bool,
        problem: Option<FileProblem>,
        children: BTreeMap<String, Acc>,
    }
    let mut root = Acc {
        folder: true,
        ..Acc::default()
    };
    let mut folders: HashSet<String> = HashSet::from([String::new()]);
    for node in &matches {
        let mut cur = &mut root;
        let parts: Vec<&str> = node.path.split('/').collect();
        for (at, part) in parts.iter().enumerate() {
            let last = at + 1 == parts.len();
            cur = cur.children.entry((*part).to_string()).or_default();
            if !last || node.is_dir() {
                cur.folder = true;
                folders.insert(parts[..=at].join("/"));
            } else {
                cur.problem = node.problem;
            }
        }
    }
    let presence = marks.map(|in_folder| presence_of(index, &folders, in_folder));

    fn into_node(
        name: String,
        path: &str,
        acc: Acc,
        marks: FolderMarks<'_>,
        presence: Option<&HashMap<String, FolderPresence>>,
    ) -> FileTreeNode {
        let mut children: Option<Vec<FileTreeNode>> = acc.folder.then(|| {
            acc.children
                .into_iter()
                .map(|(child, sub)| {
                    let child_path = join(path, &child);
                    into_node(child, &child_path, sub, marks, presence)
                })
                .collect()
        });
        if let Some(children) = children.as_mut() {
            children.sort_by(|a, b| {
                sibling_order(
                    a.node_type == FOLDER,
                    &a.name,
                    b.node_type == FOLDER,
                    &b.name,
                )
            });
        }
        FileTreeNode {
            name,
            node_type: if acc.folder { FOLDER } else { FILE },
            children,
            in_folder: marks.map(|in_folder| root_mark(path, in_folder)),
            presence: if acc.folder {
                presence.and_then(|p| p.get(path).copied())
            } else {
                None
            },
            problem: if acc.folder { None } else { acc.problem },
        }
    }
    (
        into_node(root_name.to_string(), "", root, marks, presence.as_ref()),
        truncated,
    )
}

/// Every file that cannot be read in full, in explorer order.
pub fn problem_files(index: &VaultIndex) -> Vec<ProblemFile> {
    let mut files: Vec<(&str, FileProblem)> = listed_nodes(index)
        .filter_map(|node| node.problem.map(|problem| (node.path.as_str(), problem)))
        .collect();
    files.sort_by(|a, b| tree_order(a.0, false, b.0, false));
    files
        .into_iter()
        .map(|(path, problem)| ProblemFile {
            path: to_ui_path(path),
            problem,
        })
        .collect()
}

/// How many files cannot be read in full.
pub fn problem_count(index: &VaultIndex) -> usize {
    listed_nodes(index)
        .filter(|node| node.problem.is_some())
        .count()
}

/// Whether each UI path is a file, a folder, or gone.
pub fn stat_paths(index: &VaultIndex, ui_paths: &[String]) -> Vec<PathStat> {
    let kinds = PathKinds::new(index);
    ui_paths
        .iter()
        .map(|ui| PathStat {
            path: ui.clone(),
            node_type: from_ui_path(ui).ok().and_then(|path| kinds.of(&path)),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index_of(nodes: &[(&str, bool)]) -> VaultIndex {
        let mut index = VaultIndex::empty();
        for (at, (path, dir)) in nodes.iter().enumerate() {
            if *dir {
                index.push(VaultNode::dir(path));
            } else {
                let id = format!("file-{at}");
                index.push(VaultNode::file(
                    path,
                    id,
                    0,
                    super::super::index::ChunkList::default(),
                ));
            }
        }
        index
    }

    fn sample() -> VaultIndex {
        index_of(&[
            ("docs", true),
            ("docs/b.txt", false),
            ("docs/A.txt", false),
            ("docs/inner", true),
            ("docs/inner/deep.md", false),
            ("Zeta", true),
            ("alpha.md", false),
            ("empty", true),
            (".upriv-workspace.json", false),
            ("docs/.upriv-workspace.json", false),
        ])
    }

    fn names(listing: &FolderListing) -> Vec<(String, &'static str)> {
        listing
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|entry| (entry.name.clone(), entry.node_type))
            .collect()
    }

    #[test]
    fn a_listing_holds_only_the_direct_children_in_explorer_order() {
        let index = sample();
        let listed = list_folders(&index, "Vault", &["/".into(), "/docs".into()], None);
        assert_eq!(listed[0].name, "Vault");
        assert_eq!(
            names(&listed[0]),
            [
                ("docs".to_string(), FOLDER),
                ("empty".to_string(), FOLDER),
                ("Zeta".to_string(), FOLDER),
                ("alpha.md".to_string(), FILE),
            ]
        );
        assert_eq!(listed[1].name, "docs");
        assert_eq!(
            names(&listed[1]),
            [
                ("inner".to_string(), FOLDER),
                ("A.txt".to_string(), FILE),
                ("b.txt".to_string(), FILE),
            ]
        );
        assert!(listed[0].in_folder.is_none() && listed[0].presence.is_none());
    }

    #[test]
    fn a_listing_says_which_child_folders_hold_nothing_to_show() {
        let index = index_of(&[
            ("full", true),
            ("full/a.txt", false),
            ("deep", true),
            ("deep/inner", true),
            ("bare", true),
            ("layout-only", true),
            ("layout-only/.upriv-workspace.json", false),
            ("b.txt", false),
        ]);
        let listed = list_folders(&index, "Vault", &["/".into()], None);
        let empty: Vec<(String, bool)> = listed[0]
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|entry| (entry.name.clone(), entry.empty))
            .collect();
        assert_eq!(
            empty,
            [
                ("bare".to_string(), true),
                ("deep".to_string(), false),
                ("full".to_string(), false),
                ("layout-only".to_string(), true),
                ("b.txt".to_string(), false),
            ]
        );
        let json = serde_json::to_string(&listed[0]).unwrap();
        assert!(
            json.contains(r#"{"name":"bare","type":"folder","empty":true}"#),
            "{json}"
        );
        assert!(
            json.contains(r#"{"name":"full","type":"folder"}"#),
            "{json}"
        );
    }

    #[test]
    fn a_gone_path_a_file_and_a_path_that_does_not_parse_list_nothing() {
        let index = sample();
        let listed = list_folders(
            &index,
            "Vault",
            &[
                "/gone".into(),
                "/alpha.md".into(),
                "/../x".into(),
                "/empty".into(),
            ],
            None,
        );
        assert!(listed[0].children.is_none());
        assert_eq!(listed[0].name, "gone");
        assert!(listed[1].children.is_none());
        assert!(listed[2].children.is_none());
        assert_eq!(listed[3].children.as_deref(), Some(&[][..]));
    }

    #[test]
    fn a_folder_with_no_node_of_its_own_still_lists() {
        let index = index_of(&[("loose/a.txt", false)]);
        let listed = list_folders(&index, "Vault", &["/".into(), "/loose".into()], None);
        assert_eq!(names(&listed[0]), [("loose".to_string(), FOLDER)]);
        assert_eq!(names(&listed[1]), [("a.txt".to_string(), FILE)]);
    }

    #[test]
    fn a_listing_marks_the_files_that_cannot_be_read() {
        let mut index = sample();
        index.find_mut("docs/b.txt").unwrap().problem = Some(FileProblem::Missing);
        let listed = list_folders(&index, "Vault", &["/docs".into()], None);
        let b = listed[0].children.as_ref().unwrap();
        assert_eq!(b[2].problem, Some(FileProblem::Missing));
        assert_eq!(b[1].problem, None);
        assert_eq!(problem_count(&index), 1);
        assert_eq!(
            problem_files(&index),
            [ProblemFile {
                path: "/docs/b.txt".into(),
                problem: FileProblem::Missing
            }]
        );
    }

    #[test]
    fn problems_come_in_explorer_order() {
        let mut index = index_of(&[
            ("b.txt", false),
            ("a", true),
            ("a/z.txt", false),
            ("A.txt", false),
        ]);
        for path in ["b.txt", "a/z.txt", "A.txt"] {
            index.find_mut(path).unwrap().problem = Some(FileProblem::Damaged);
        }
        let paths: Vec<String> = problem_files(&index).into_iter().map(|f| f.path).collect();
        assert_eq!(paths, ["/a/z.txt", "/A.txt", "/b.txt"]);
    }

    #[test]
    fn presence_counts_the_files_under_each_folder() {
        let index = sample();
        let held: HashSet<&str> = ["docs/b.txt", "docs/inner/deep.md", "empty"].into();
        let in_folder = |path: &str| held.contains(path);
        let listed = list_folders(
            &index,
            "Vault",
            &["/".into(), "/docs".into()],
            Some(&in_folder),
        );
        let root = &listed[0];
        assert_eq!(root.in_folder, Some(true));
        assert_eq!(root.presence, Some(FolderPresence::Some));
        let entries = root.children.as_ref().unwrap();
        let by_name = |name: &str| entries.iter().find(|e| e.name == name).unwrap();
        assert_eq!(by_name("docs").presence, Some(FolderPresence::Some));
        assert_eq!(by_name("empty").presence, Some(FolderPresence::All));
        assert_eq!(by_name("Zeta").presence, Some(FolderPresence::None));
        assert_eq!(by_name("alpha.md").in_folder, Some(false));
        assert_eq!(by_name("alpha.md").presence, None);
        let docs = listed[1].children.as_ref().unwrap();
        let inner = docs.iter().find(|e| e.name == "inner").unwrap();
        assert_eq!(inner.presence, Some(FolderPresence::All));
    }

    #[test]
    fn an_empty_root_has_no_presence() {
        let index = index_of(&[]);
        let none = |_: &str| false;
        let listed = list_folders(&index, "Vault", &["/".into()], Some(&none));
        assert_eq!(listed[0].presence, None);
        assert_eq!(listed[0].in_folder, Some(true));
    }

    #[test]
    fn stat_tells_files_folders_and_gone_paths() {
        let index = sample();
        let stats = stat_paths(
            &index,
            &[
                "/".into(),
                "/docs".into(),
                "/docs/A.txt".into(),
                "/gone".into(),
                "/.upriv-workspace.json".into(),
            ],
        );
        let kinds: Vec<Option<&str>> = stats.iter().map(|s| s.node_type).collect();
        assert_eq!(kinds, [Some(FOLDER), Some(FOLDER), Some(FILE), None, None]);
    }

    #[test]
    fn search_keeps_matches_and_the_folders_that_lead_to_them() {
        let index = sample();
        let (tree, truncated) = search_tree(&index, "Vault", "DEEP", None);
        assert!(!truncated);
        assert_eq!(tree.name, "Vault");
        let docs = &tree.children.as_ref().unwrap()[0];
        assert_eq!(docs.name, "docs");
        let inner = &docs.children.as_ref().unwrap()[0];
        assert_eq!(inner.name, "inner");
        let deep = &inner.children.as_ref().unwrap()[0];
        assert_eq!((deep.name.as_str(), deep.node_type), ("deep.md", FILE));
        assert_eq!(docs.children.as_ref().unwrap().len(), 1);
    }

    #[test]
    fn search_under_a_matching_folder_keeps_only_matches() {
        let index = sample();
        let (tree, _) = search_tree(&index, "Vault", "docs", None);
        let docs = &tree.children.as_ref().unwrap()[0];
        assert_eq!(docs.name, "docs");
        assert_eq!(docs.children.as_deref(), Some(&[][..]));
    }

    #[test]
    fn a_blank_search_matches_nothing() {
        let (tree, truncated) = search_tree(&sample(), "Vault", "  ", None);
        assert_eq!(tree.children.as_deref(), Some(&[][..]));
        assert!(!truncated);
    }

    #[test]
    fn search_stops_at_its_limit_in_explorer_order() {
        let mut nodes: Vec<(String, bool)> = vec![("b".into(), true), ("a".into(), true)];
        for i in 0..SEARCH_MATCH_LIMIT {
            nodes.push((format!("b/hit-{i:05}.txt"), false));
        }
        nodes.push(("a/hit-last.txt".into(), false));
        let refs: Vec<(&str, bool)> = nodes.iter().map(|(p, d)| (p.as_str(), *d)).collect();
        let index = index_of(&refs);
        let (tree, truncated) = search_tree(&index, "Vault", "hit", None);
        assert!(truncated);
        let top = tree.children.as_ref().unwrap();
        assert_eq!(top[0].name, "a");
        assert_eq!(top[0].children.as_ref().unwrap()[0].name, "hit-last.txt");
        let in_b = top[1].children.as_ref().unwrap();
        assert_eq!(in_b.len(), SEARCH_MATCH_LIMIT - 1);
        assert_eq!(in_b.last().unwrap().name, "hit-01998.txt");
    }

    #[test]
    fn search_follows_the_shared_contract() {
        #[derive(serde::Deserialize)]
        struct Case {
            name: String,
            folders: Vec<String>,
            files: Vec<String>,
            query: String,
            paths: Vec<String>,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/file-tree/tree-search-cases.json"
        ))
        .expect("tree-search-cases.json");
        for case in cases {
            let mut nodes: Vec<(&str, bool)> = Vec::new();
            nodes.extend(case.folders.iter().map(|p| (p.as_str(), true)));
            nodes.extend(case.files.iter().map(|p| (p.as_str(), false)));
            let index = index_of(&nodes);
            let (tree, _) = search_tree(&index, "Vault", &case.query, None);
            let mut paths = Vec::new();
            fn walk(node: &FileTreeNode, base: &str, out: &mut Vec<String>) {
                for child in node.children.iter().flatten() {
                    let path = format!("{base}/{}", child.name);
                    out.push(path.clone());
                    walk(child, &path, out);
                }
            }
            walk(&tree, "", &mut paths);
            assert_eq!(paths, case.paths, "case {}", case.name);
        }
    }
}

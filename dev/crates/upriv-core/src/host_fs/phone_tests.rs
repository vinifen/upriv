//! The storage-access roots of a phone, over a bridge of the disk. Their paths
//! (`/upriv-saf-root`) are absolute where the phone is, and name nothing on
//! Windows.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use super::test_bridge::{TempBridge, TreeMounted, MOUNT_LOCK as TEST_MOUNT};
use super::{free_bytes, mount_bridge, tree_key, unmount, SafBridge, SAF_DATA_FOLDER};

/// A tree is reached at the folder its key names, and `state.json` keeps
/// such paths across launches (an unfinished export's file), so the key
/// is pinned to a value computed apart from this code.
#[test]
fn a_tree_key_is_the_start_of_sha256_of_its_trimmed_uri() {
    let uri = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";
    assert_eq!(tree_key(uri), "8794949a00b779d72d48b1b1d78ad769");
    assert_eq!(tree_key(&format!(" {uri}\n")), tree_key(uri));
}

struct Mounted {
    dir: tempfile::TempDir,
    bridge: Arc<TempBridge>,
}

impl Mounted {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(TempBridge::new(dir.path()));
        mount_bridge(bridge.clone());
        Self { dir, bridge }
    }

    fn root(&self) -> &Path {
        self.dir.path()
    }
}

impl Drop for Mounted {
    fn drop(&mut self) {
        unmount();
    }
}

/// A bridge whose `mkdir` finds the folder another worker made since its
/// stat said missing, or whose `mkdir` fails outright.
struct RacingMkdir {
    inner: TempBridge,
    fails: bool,
}

impl SafBridge for RacingMkdir {
    fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
        if op == "mkdir" {
            if self.fails {
                return Ok(
                    serde_json::json!({ "ok": false, "err": "denied", "message": "denied" })
                        .to_string(),
                );
            }
            let value: serde_json::Value = serde_json::from_str(payload).unwrap();
            let rel = value["rel"].as_str().unwrap();
            std::fs::create_dir(self.inner.path(rel)).unwrap();
        }
        self.inner.dispatch(op, payload)
    }
}

#[test]
fn making_folders_takes_one_another_worker_made_and_reports_a_real_failure() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    for fails in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        mount_bridge(Arc::new(RacingMkdir {
            inner: TempBridge::new(dir.path()),
            fails,
        }));
        let made = super::create_dir_all(Path::new(SAF_DATA_FOLDER).join("store/data/ab"));
        unmount();
        if fails {
            assert!(made.is_err(), "a folder that is not there is not made");
            assert!(!dir.path().join("store").exists());
        } else {
            made.unwrap();
            assert!(dir.path().join("store/data/ab").is_dir());
        }
    }
}

#[test]
fn unmounted_saf_root_is_not_created_on_disk() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    unmount();
    let error = super::create_dir_all(SAF_DATA_FOLDER).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    let error = super::probe_mounted().unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    assert!(!Path::new(SAF_DATA_FOLDER).exists());
}

#[test]
fn a_storage_access_folder_is_known_by_its_document() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let data = Mounted::new();
    std::fs::create_dir(data.root().join(".upriv")).unwrap();
    let upriv = Path::new(SAF_DATA_FOLDER).join(".upriv");
    assert_eq!(
        super::directory_identity(&upriv).unwrap(),
        b"content://test/.upriv".to_vec()
    );
    assert!(super::directory_identity(&Path::new(SAF_DATA_FOLDER).join("gone")).is_err());
}

/// Two picked trees lead to one folder by the address of each tree, with
/// the folder's document at its end.
#[test]
fn a_folder_two_trees_lead_to_is_one_folder() {
    let dir = tempfile::tempdir().unwrap();
    for folder in ["shared/notes", "shared/other", "tree/a", "tree/b"] {
        std::fs::create_dir_all(dir.path().join(folder)).unwrap();
    }
    let roots = ["a", "b"].map(|tree| {
        let document = dir.path().join("tree").join(tree).join("document");
        std::os::unix::fs::symlink(dir.path().join("shared"), document).unwrap();
        let bridge = TempBridge::at(dir.path(), &format!("tree/{tree}/document"));
        super::mount_tree(
            &format!("content://test/one-folder/{tree}"),
            Arc::new(bridge),
        )
    });
    let [by_a, by_b] = roots.each_ref().map(|root| root.join("notes"));
    assert_ne!(
        super::directory_identity(&by_a).unwrap(),
        super::directory_identity(&by_b).unwrap()
    );
    let notes = super::folder_identity(&by_a).unwrap();
    assert_eq!(notes, super::folder_identity(&by_b).unwrap());
    assert_ne!(
        notes,
        super::folder_identity(&roots[1].join("other")).unwrap()
    );
    for tree in ["a", "b"] {
        super::unmount_tree(&format!("content://test/one-folder/{tree}"));
    }
}

#[test]
fn bridge_partial_identity_reopens_without_truncating_and_rejects_replacement() {
    use crate::paths::{open_nofollow, NofollowMode};
    use crate::runtime_state::PartialIdentity;

    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    let path = Path::new(SAF_DATA_FOLDER).join("backup.zip.partial");
    let local = mounted.root().join("backup.zip.partial");
    assert!(matches!(
        PartialIdentity::identity_mode(&local),
        NofollowMode::Read
    ));
    assert!(matches!(
        PartialIdentity::identity_mode(&path),
        NofollowMode::ReadWrite
    ));
    let file = open_nofollow(&path, NofollowMode::CreateNew).unwrap();
    let proof = PartialIdentity::capture(&path, &file).unwrap();
    drop(file);
    std::fs::write(&local, b"original").unwrap();
    assert!(proof.matches(&path));
    assert_eq!(std::fs::read(&local).unwrap(), b"original");
    std::fs::rename(&local, mounted.root().join("aside")).unwrap();
    std::fs::write(&local, b"replaced").unwrap();
    assert!(!proof.matches(&path));
}

#[test]
fn private_folders_in_a_tree_are_made_through_its_bridge() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    let root = Path::new(SAF_DATA_FOLDER);
    super::create_dir_all_private(root.join(".upriv/vaults")).unwrap();
    super::create_dir_private(root.join(".upriv/logs")).unwrap();
    assert!(mounted.root().join(".upriv/vaults").is_dir());
    assert!(mounted.root().join(".upriv/logs").is_dir());
    drop(mounted);
    let error = super::create_dir_private(root.join(".upriv")).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    let error = super::create_dir_all_private(root.join(".upriv")).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    assert!(!root.exists());
}

#[test]
fn a_phone_row_whose_tree_is_not_mounted_fails_and_is_found_once_mounted() {
    use crate::folder_list::data_folder::{save_data_folder_list, DataFolderList};
    use crate::folder_list::{Choice, DeviceGroup, Row};
    use crate::paths::{resolve_data_folder, ResolveDataFolder, ResolveDataFolderOptions};

    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _vars = crate::paths::EnvGuard::capture(&["APPIMAGE", "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR"]);
    unmount();
    let home = tempfile::tempdir().unwrap();
    std::env::remove_var("APPIMAGE");
    std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.path());
    let device = crate::device::this_device();
    let mut list = DataFolderList::default();
    list.devices.0.insert(
        device.id.clone().expect("tests need this device's ID"),
        DeviceGroup {
            membership: None,
            rows: vec![Row {
                number: 1,
                name: String::new(),
                path: "content://com.android.externalstorage.documents/tree/1234-5678%3AUpriv"
                    .into(),
                id: None,
            }],
            order: vec![Choice::Row(1)],
            first: None,
            next_number: 2,
            system: crate::device::DeviceSystem::Android,
        },
    );
    save_data_folder_list(home.path(), &list).unwrap();

    assert!(crate::paths::chosen_data_folder().unwrap().is_none());
    assert!(matches!(
        resolve_data_folder(ResolveDataFolderOptions::default()).unwrap(),
        ResolveDataFolder::ChoiceFailed { .. }
    ));

    let _mounted = Mounted::new();
    let logical = Path::new(SAF_DATA_FOLDER);
    crate::paths::initialize_data_folder(logical).unwrap();
    let found = crate::paths::chosen_data_folder().unwrap().unwrap();
    assert_eq!(found.root(), logical);
    std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");
}

/// A pulled drive keeps the old bytes only if the live document is never
/// truncated: every rewrite goes to a new document that replaces it.
#[test]
fn bridge_rewrite_never_truncates_the_live_file() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    let logical = Path::new(SAF_DATA_FOLDER).join(".upriv/app_settings.toml");
    crate::paths::write_bytes_atomic(&logical, b"theme = \"dark\"\nlocale = \"en\"\n").unwrap();
    crate::paths::write_bytes_atomic(&logical, b"theme = \"light\"\n").unwrap();
    assert_eq!(super::read(&logical).unwrap(), b"theme = \"light\"\n");
    assert_eq!(mounted.bridge.truncated_in_place.load(Ordering::Relaxed), 0);
    let names: Vec<_> = std::fs::read_dir(mounted.root().join(".upriv"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec!["app_settings.toml".to_string()]);
}

/// A removed drive is an I/O failure of the data folder, not a deleted `.upriv`.
#[test]
fn unreachable_bridge_is_not_a_missing_data_folder() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    let logical = Path::new(SAF_DATA_FOLDER);
    crate::paths::initialize_data_folder(logical).unwrap();
    mounted.bridge.unreachable.store(true, Ordering::Relaxed);

    match crate::paths::validate_data_folder(logical) {
        Err(crate::UprivError::Io(error)) => assert!(super::is_unreachable(&error)),
        other => panic!("expected an unreachable I/O error, got {other:?}"),
    }
    assert_eq!(
        crate::paths::inspect_data_folder_at(logical),
        crate::paths::DataFolderContent::Unreadable
    );
    match crate::paths::DataFolder::discover(logical) {
        Err(crate::UprivError::Io(error)) => assert!(super::is_unreachable(&error)),
        other => panic!("expected an unreachable I/O error, got {other:?}"),
    }

    mounted.bridge.unreachable.store(false, Ordering::Relaxed);
    assert_eq!(
        crate::paths::inspect_data_folder_at(logical),
        crate::paths::DataFolderContent::Valid
    );
}

/// Like the phone's bridge: a stat of a kind answers what an earlier one
/// found, until an operation misses, which makes every later one ask again.
struct RemembersFound {
    inner: TempBridge,
    found: Mutex<std::collections::HashMap<String, String>>,
}

impl SafBridge for RemembersFound {
    fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
        let value: serde_json::Value = serde_json::from_str(payload).unwrap_or_default();
        let rel = value["rel"].as_str().unwrap_or("").to_string();
        let kind_only = op == "stat" && value["details"] != true;
        if kind_only {
            if let Some(answer) = self.found.lock().unwrap().get(&rel) {
                return Ok(answer.clone());
            }
        }
        let answer = self.inner.dispatch(op, payload)?;
        let parsed: serde_json::Value = serde_json::from_str(&answer).unwrap_or_default();
        if parsed["err"] == "not_found" {
            self.found.lock().unwrap().clear();
        } else if kind_only && parsed["kind"] != "missing" {
            self.found.lock().unwrap().insert(rel, answer.clone());
        }
        Ok(answer)
    }
}

/// A vault folder or a whole `.upriv` removed outside Upriv reads as gone
/// (cases C and B), also when the stat before the read still found it.
#[test]
fn a_folder_removed_after_its_stat_reads_as_gone() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let dir = tempfile::tempdir().unwrap();
    mount_bridge(Arc::new(RemembersFound {
        inner: TempBridge::new(dir.path()),
        found: Mutex::default(),
    }));
    struct Unmount;
    impl Drop for Unmount {
        fn drop(&mut self) {
            unmount();
        }
    }
    let _unmount = Unmount;
    let logical = Path::new(SAF_DATA_FOLDER);
    crate::paths::initialize_data_folder(logical).unwrap();
    let vault = logical.join(".upriv/vaults/notes");
    super::create_dir_all(&vault).unwrap();
    let settings =
        crate::settings::vault_settings::default_recovered_settings("notes".into(), "Notes".into());
    crate::settings::save_vault_settings(&vault, &settings).unwrap();
    crate::settings::load_vault_settings(&vault).unwrap();

    std::fs::remove_dir_all(dir.path().join(".upriv/vaults/notes")).unwrap();
    match crate::settings::load_vault_settings(&vault) {
        Err(crate::UprivError::VaultSettingsInvalid { detail, .. }) => {
            assert_eq!(detail, "missing vault_settings.toml");
        }
        other => panic!("expected a missing vault_settings.toml, got {other:?}"),
    }

    crate::paths::validate_data_folder(logical).unwrap();
    std::fs::remove_dir_all(dir.path().join(".upriv")).unwrap();
    match crate::paths::validate_data_folder(logical) {
        Err(crate::UprivError::DataFolderNotFound(_)) => {}
        other => panic!("expected a data folder that is gone, got {other:?}"),
    }
}

#[test]
fn unreachable_marker_is_specific_to_the_bridge() {
    let stale_mount = std::io::Error::from(std::io::ErrorKind::NotConnected);
    assert!(!super::is_unreachable(&stale_mount));
    let bridge = super::bridge_error(
        &serde_json::json!({
            "ok": false,
            "err": "unavailable",
            "message": "data folder is not reachable",
        }),
        true,
    );
    assert!(super::is_unreachable(&bridge));
    assert_eq!(bridge.to_string(), "data folder is not reachable");
}

#[test]
fn mounted_root_stores_vault_bytes_off_the_logical_path() {
    // Vault create logs through the process env. Hold the same lock the
    // logging tests use so those runs do not see this vault's lines.
    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    super::probe_mounted().unwrap();
    let logical = Path::new(SAF_DATA_FOLDER);
    super::create_dir_all(logical.join(".upriv/vaults")).unwrap();
    super::write(logical.join(".upriv/vaults/note.txt"), b"cipher").unwrap();
    assert_eq!(
        super::read(logical.join(".upriv/vaults/note.txt")).unwrap(),
        b"cipher"
    );
    assert!(mounted.root().join(".upriv/vaults/note.txt").is_file());
    assert!(!logical.exists());

    let root = crate::paths::initialize_data_folder(logical).unwrap();
    assert_eq!(root.root(), logical);
    let settings: crate::settings::VaultSettings = toml::from_str(
        r#"
[vault]
id = "notes"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#,
    )
    .unwrap();
    crate::vault::create_vault(
        &root,
        settings,
        b"pass-word-ok",
        crate::test_support::FAST_KDF,
    )
    .unwrap();
    let listed = crate::vault::list_vaults(&root).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "notes");
    let vault_dir = root.vault_dir("notes").unwrap();
    assert!(
        !vault_dir.is_dir(),
        "the logical vault path is not a real directory"
    );
    assert!(crate::host_fs::is_dir(&vault_dir));
    crate::settings::load_vault_settings(&vault_dir).unwrap();
    let store = root.vault_store_dir("notes").unwrap();
    let opened = crate::store::open_store(&store, b"pass-word-ok").unwrap();
    let expected = crate::store::seed_plaintext(opened.header.content_identity);
    let got = crate::store::read_logical_file(
        &store,
        &opened.keys,
        &opened.index,
        crate::store::SEED_LOGICAL_PATH,
    )
    .unwrap();
    assert_eq!(got, expected);
    crate::vault::open_vault(&root, "notes", b"pass-word-ok").unwrap();
    crate::vault::fs_write_file(&root, "notes", "hello.txt", b"hello").unwrap();
    crate::vault::close_vault(&root, "notes").unwrap();
    assert!(mounted
        .root()
        .join(".upriv/vaults/notes/vault_settings.toml")
        .is_file());
    assert!(!logical.exists());
    let _ = mounted;
}

/// Records the path of every call that reaches the bridge.
struct RecordsCalls {
    inner: TempBridge,
    calls: Mutex<Vec<String>>,
}

impl SafBridge for RecordsCalls {
    fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
        let value: serde_json::Value = serde_json::from_str(payload).unwrap_or_default();
        let rel = value["rel"]
            .as_str()
            .or(value["from"].as_str())
            .unwrap_or("");
        self.calls.lock().unwrap().push(rel.to_string());
        self.inner.dispatch(op, payload)
    }
}

/// On a phone each call is a provider query, and each miss one more for
/// the tree's reach. An open looks once for an `unclaimed/` that is not there,
/// and a close once for a waiting folder that is not there.
#[test]
fn an_open_and_a_close_look_once_for_folders_that_are_not_there() {
    const PASSWORD: &[u8] = b"pass-word-ok";
    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let dir = tempfile::tempdir().unwrap();
    let bridge = Arc::new(RecordsCalls {
        inner: TempBridge::new(dir.path()),
        calls: Mutex::default(),
    });
    mount_bridge(bridge.clone());
    struct Unmount;
    impl Drop for Unmount {
        fn drop(&mut self) {
            unmount();
        }
    }
    let _unmount = Unmount;
    let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
    let settings =
        crate::settings::vault_settings::default_recovered_settings("notes".into(), "Notes".into());
    crate::vault::create_vault(&root, settings, PASSWORD, crate::test_support::FAST_KDF).unwrap();
    let looks = |folder: &str| {
        let folder = format!(".upriv/vaults/notes/{folder}");
        let mut calls = bridge.calls.lock().unwrap();
        let count = calls.iter().filter(|rel| rel.starts_with(&folder)).count();
        calls.clear();
        count
    };
    looks("");

    crate::vault::open_vault(&root, "notes", PASSWORD).unwrap();
    assert_eq!(looks(crate::paths::UNCLAIMED_DIR_NAME), 1);
    crate::vault::close_vault(&root, "notes").unwrap();
    assert_eq!(looks(crate::paths::ERASING_DIR_NAME), 1);
}

#[test]
fn file_check_does_not_open_and_parent_dir_still_reaches_the_root() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    let bridge = &mounted.bridge;

    let logical = Path::new(SAF_DATA_FOLDER).join("note.txt");
    super::write(&logical, b"hi").unwrap();
    bridge.opens.store(0, Ordering::Relaxed);
    bridge.stats.store(0, Ordering::Relaxed);

    assert!(super::is_file(&logical));
    assert!(super::exists(&logical));
    assert!(!super::is_dir(&logical));
    assert_eq!(bridge.opens.load(Ordering::Relaxed), 0);
    assert!(bridge.stats.load(Ordering::Relaxed) >= 1);
    assert!(!super::is_bridge_path(Path::new(
        "/tmp/ordinary-vault-path"
    )));
    assert!(!super::is_bridge_path(Path::new(
        "/upriv-saf-root/../tmp/left-the-root"
    )));

    let climbed = Path::new("/var/../upriv-saf-root/note.txt");
    assert_eq!(super::read(climbed).unwrap(), b"hi");
}

#[test]
fn climbing_out_of_the_logical_root_does_not_touch_the_disk() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();

    let spilled = mounted.root().join("left-the-root");
    let mut escaped_logical = PathBuf::from(SAF_DATA_FOLDER);
    escaped_logical.push("..");
    for component in spilled.components() {
        if matches!(
            component,
            std::path::Component::RootDir | std::path::Component::Prefix(_)
        ) {
            continue;
        }
        escaped_logical.push(component);
    }
    let error = super::write(&escaped_logical, b"no").unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    assert!(!spilled.exists());
    assert!(!super::is_bridge_path(&escaped_logical));
}

const DOWNLOAD_TREE: &str =
    "content://com.android.externalstorage.documents/tree/primary%3ADownload";

#[test]
fn an_unmounted_tree_is_not_created_on_disk() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _data = Mounted::new();
    let root = super::tree_root(DOWNLOAD_TREE);
    let error = super::create_dir_all(&root).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::NotConnected);
    let error = super::write(root.join("a.zip"), b"no").unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::NotConnected);
    assert!(!root.exists());
    assert!(super::tree_uri_of(&root).is_none());
    assert!(super::create_dir_all(super::SAF_TREE_PREFIX).is_err());
}

/// A phone's apply binds the data folder to the Upriv folder it landed
/// on, which it names by its document's address.
#[test]
fn the_data_folder_binds_to_a_folder_inside_its_tree_by_address() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let mounted = Mounted::new();
    std::fs::create_dir(mounted.root().join("Upriv")).unwrap();
    std::fs::write(mounted.root().join("Upriv/inside.txt"), b"in").unwrap();
    let landed = Path::new(SAF_DATA_FOLDER).join("Upriv");
    let address = super::document_address(&landed).unwrap();
    assert_eq!(address, "content://test/Upriv");
    super::rebind_data_folder(&address).unwrap();
    assert_eq!(
        super::read(Path::new(SAF_DATA_FOLDER).join("inside.txt")).unwrap(),
        b"in"
    );
    assert!(super::document_address(Path::new("/home")).is_err());
}

#[test]
fn a_tree_is_reached_at_a_root_named_by_its_uri() {
    let root = super::tree_root(DOWNLOAD_TREE);
    assert_eq!(root, super::tree_root(&format!("  {DOWNLOAD_TREE} ")));
    assert_ne!(
        root,
        super::tree_root("content://com.android.externalstorage.documents/tree/primary%3AMusic")
    );
    let key = root.file_name().unwrap().to_str().unwrap();
    assert_eq!(key.len(), 32);
    assert!(root.starts_with(super::SAF_TREE_PREFIX));
}

#[test]
fn a_tree_reports_the_free_space_of_its_storage() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let tree = TreeMounted::new(DOWNLOAD_TREE);
    let reported = free_bytes(&tree.root.join("x")).expect("the tree reports its free space");
    let storage = free_bytes(tree.dir.path()).expect("the folder reports its free space");
    assert!(reported > 0);
    // Tests running beside this one write to the same disk between the two reads.
    assert!(
        reported.abs_diff(storage) <= 64 * 1024 * 1024,
        "{reported} vs {storage}"
    );
}

#[test]
fn a_tree_that_stops_answering_is_not_the_data_folder() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _data = Mounted::new();
    let dir = tempfile::tempdir().unwrap();
    let bridge = Arc::new(TempBridge::new(dir.path()));
    bridge.unreachable.store(true, Ordering::Relaxed);
    let root = super::mount_tree(DOWNLOAD_TREE, bridge);
    let error = super::read(root.join("a.txt")).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::NotConnected);
    assert!(!super::is_unreachable(&error));
    super::unmount_tree(DOWNLOAD_TREE);
}

#[test]
fn a_tree_is_its_own_folder() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let data = Mounted::new();
    let export = TreeMounted::new(DOWNLOAD_TREE);
    let in_data = Path::new(SAF_DATA_FOLDER).join("note.txt");
    let in_export = export.root.join("note.txt");
    super::write(&in_data, b"data").unwrap();
    super::write(&in_export, b"export").unwrap();
    assert_eq!(
        std::fs::read(data.root().join("note.txt")).unwrap(),
        b"data"
    );
    assert_eq!(
        std::fs::read(export.dir.path().join("note.txt")).unwrap(),
        b"export"
    );
    assert!(super::is_dir(&export.root));
    assert_eq!(
        super::tree_uri_of(&export.root).as_deref(),
        Some(DOWNLOAD_TREE)
    );
    assert!(super::tree_uri_of(Path::new(SAF_DATA_FOLDER)).is_none());

    // One tree's provider cannot move a document into the other tree.
    let error = super::replace_unflushed(&in_data, export.root.join("moved.txt")).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    let error = super::rename_unflushed(&in_export, Path::new(SAF_DATA_FOLDER).join("moved.txt"))
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    assert!(data.root().join("note.txt").is_file());
    assert_eq!(export.names(), vec!["note.txt".to_string()]);

    // Unmounting the data folder leaves the other tree mounted.
    drop(data);
    assert_eq!(super::read(&in_export).unwrap(), b"export");
}

#[test]
fn data_folder_zip_lands_in_the_picked_tree() {
    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _job_slot = crate::test_support::data_folder_job_lock();
    let data = Mounted::new();
    let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
    let job = crate::test_support::test_job_id();
    let export = TreeMounted::new(DOWNLOAD_TREE);

    let written = crate::vault::export_data_folder_at(
        &root,
        false,
        &export.root,
        "phone-copy",
        crate::vault::DataFolderExportInclude {
            backups: crate::BackupScope::InUse,
            logs: false,
        },
        &job,
    )
    .unwrap();
    let name = "phone-copy.zip";
    assert_eq!(written.path, export.root.join(name));
    assert_eq!(export.names(), vec![name.to_string()]);
    let zip_path = export.dir.path().join(name);
    assert_eq!(written.size, std::fs::metadata(&zip_path).unwrap().len());
    let archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
    // A phone's data folder has no path: inside the zip it is `Upriv`.
    assert!(archive
        .file_names()
        .any(|entry| entry == "phone-copy/Upriv/.upriv/app_settings.toml"));
    // Nothing was written beside the data folder.
    assert!(!data.root().join(name).exists());
    assert!(!export.root.exists());
}

#[test]
fn a_name_already_in_the_picked_tree_is_refused() {
    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _job_slot = crate::test_support::data_folder_job_lock();
    let _data = Mounted::new();
    let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
    let job = crate::test_support::test_job_id();
    let export = TreeMounted::new(DOWNLOAD_TREE);
    std::fs::write(export.dir.path().join("phone-copy.zip"), b"kept").unwrap();

    assert!(matches!(
        crate::vault::export_data_folder_at(
            &root,
            false,
            &export.root,
            "phone-copy",
            crate::vault::DataFolderExportInclude {
                backups: crate::BackupScope::InUse,
                logs: false,
            },
            &job,
        ),
        Err(crate::UprivError::DataFolderExportNameTaken(_))
    ));
    assert_eq!(
        std::fs::read(export.dir.path().join("phone-copy.zip")).unwrap(),
        b"kept"
    );
    assert_eq!(export.names(), vec!["phone-copy.zip".to_string()]);
}

#[test]
fn a_picked_tree_inside_a_upriv_is_refused() {
    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _job_slot = crate::test_support::data_folder_job_lock();
    let _data = Mounted::new();
    let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
    let job = crate::test_support::test_job_id();
    let export = TreeMounted::new(
        "content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FUpriv%2F.upriv",
    );
    assert!(matches!(
        crate::vault::export_data_folder_at(
            &root,
            false,
            &export.root,
            "phone-copy",
            crate::vault::DataFolderExportInclude {
                backups: crate::BackupScope::InUse,
                logs: false,
            },
            &job,
        ),
        Err(crate::UprivError::ExportDestinationReserved(_))
    ));
    assert!(export.names().is_empty());
}

/// A pulled card under the export folder fails the export. It must not
/// send the person to reconnect a data folder that still answers.
#[test]
fn an_unreachable_export_folder_is_not_an_unreachable_data_folder() {
    let _env = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    let _job_slot = crate::test_support::data_folder_job_lock();
    let _data = Mounted::new();
    let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
    let job = crate::test_support::test_job_id();

    /// Answers until the zip is created, then stops answering.
    struct GoneOnOpen(TempBridge);
    impl SafBridge for GoneOnOpen {
        fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
            if op == "open" {
                return Ok(r#"{"ok":false,"err":"unavailable","message":"gone"}"#.into());
            }
            self.0.dispatch(op, payload)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let tree = super::mount_tree(
        DOWNLOAD_TREE,
        Arc::new(GoneOnOpen(TempBridge::new(dir.path()))),
    );
    struct Unmount;
    impl Drop for Unmount {
        fn drop(&mut self) {
            super::unmount_tree(DOWNLOAD_TREE);
        }
    }
    let _unmount = Unmount;

    match crate::vault::export_data_folder_at(
        &root,
        false,
        &tree,
        "phone-copy",
        crate::vault::DataFolderExportInclude {
            backups: crate::BackupScope::InUse,
            logs: false,
        },
        &job,
    ) {
        Err(crate::UprivError::Io(error)) => {
            assert_eq!(error.to_string(), "gone");
            assert!(!super::is_unreachable(&error));
        }
        other => panic!("expected an I/O error, got {other:?}"),
    }
    assert!(crate::job_status(&job).is_none());
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

struct DotDotList;

impl SafBridge for DotDotList {
    fn dispatch(&self, op: &str, _payload: &str) -> std::io::Result<String> {
        if op != "list" {
            return Err(std::io::Error::other(op));
        }
        Ok(r#"{"ok":true,"entries":[{"name":".","kind":"dir"},{"name":"..","kind":"dir"},{"name":"note.txt","kind":"file","len":1}]}"#.into())
    }
}

#[test]
fn listing_skips_dot_and_dot_dot() {
    let _guard = crate::session::lock_table(&TEST_MOUNT);
    mount_bridge(Arc::new(DotDotList));
    struct Unmount;
    impl Drop for Unmount {
        fn drop(&mut self) {
            unmount();
        }
    }
    let _unmount = Unmount;
    let names: Vec<_> = super::read_dir(SAF_DATA_FOLDER)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, vec!["note.txt".to_string()]);
}

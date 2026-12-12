//! On-disk shape of `.upriv/vault_groups.toml`.

use serde::{Deserialize, Serialize};

fn default_vault_sort() -> String {
    "order".into()
}

fn default_vault_sort_direction() -> String {
    "asc".into()
}

/// One vault group — organizational only (not a vault).
///
/// `display_name` is the list title. An omitted name fills from `id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultGroup {
    pub id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub order: i64,
    #[serde(default)]
    pub collapsed: bool,
    /// Hide this group (and cascade `[vault].hidden` on members; unhide restores). Default false.
    #[serde(default)]
    pub hidden: bool,
    /// Vault ids in this group — array order is the manual in-group order
    /// (`vault_sort = "order"`).
    #[serde(default)]
    pub vaults: Vec<String>,
    /// In-group vault sort mode: `order` | `name` | `state` | `last_accessed`.
    #[serde(default = "default_vault_sort")]
    pub vault_sort: String,
    #[serde(default = "default_vault_sort_direction")]
    pub vault_sort_direction: String,
}

impl VaultGroup {
    /// Trim `id`; empty / omitted `display_name` → `id`. Collapse internal spaces.
    pub fn resolve_identity(&mut self) {
        self.id = self.id.trim().to_string();
        let name = crate::paths::normalize_stored_name(&self.display_name);
        self.display_name = if name.is_empty() {
            self.id.clone()
        } else {
            name
        };
    }
}

/// Root document: list of `[[group]]` tables.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct VaultGroupsFile {
    #[serde(rename = "group")]
    pub groups: Vec<VaultGroup>,
}

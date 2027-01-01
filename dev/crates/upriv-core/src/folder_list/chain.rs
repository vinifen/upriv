//! The walk down a list's choices to the first folder that works, and what
//! the person is told about it. Pure: the caller tries each folder.
//!
//! Each list builds its own chain from its order. The first folder that
//! works is used for this one time; the order stays as the person left it,
//! so a folder that was away is used again once it is back. Only a failure
//! of the folder itself moves the walk on; anything else stops it where it
//! is.

use serde::{Deserialize, Serialize};

use super::model::PlacedRow;
use super::path_rules::ListKind;
use crate::folder_probe::FolderState;
use crate::logging::{log_event, LogLevel};

/// A choice as the UI names it. A row with no name goes by its place and its
/// path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChoiceName {
    Row {
        number: u32,
        /// Its place in the order its list saves, from 1.
        place: u32,
        name: String,
        path: String,
    },
    Fixed {
        choice: &'static str,
    },
}

impl ChoiceName {
    pub(crate) fn of_row(PlacedRow { row, place }: &PlacedRow) -> Self {
        Self::Row {
            number: row.number,
            place: *place,
            name: row.name.clone(),
            path: row.path.clone(),
        }
    }

    /// The row number or the fixed choice, as the log names it: names and
    /// paths are the person's and stay out of the log.
    fn log_value(&self) -> String {
        match self {
            Self::Row { number, .. } => number.to_string(),
            Self::Fixed { choice } => (*choice).to_string(),
        }
    }
}

/// The first choice of a list, and why its folder is not the one used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub choice: ChoiceName,
    pub reason: FolderState,
}

/// The folder in use is not the one used last time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Switch {
    pub list: ListKind,
    /// The vault, for a folder of one vault.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault: Option<String>,
    /// The choice in use now.
    pub to: ChoiceName,
    /// `None` when `to` is the first choice, in use again.
    pub skipped: Option<Skipped>,
    /// Where the folder of `to` is, when its drive has another letter or
    /// mount point than the path saved for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub found_at: Option<String>,
}

impl Switch {
    /// `folder_switched`, one line per switch.
    pub(crate) fn log(&self) {
        let to = self.to.log_value();
        let first = self.skipped.as_ref().map(|s| s.choice.log_value());
        let mut fields = vec![("list", self.list.as_str())];
        if let Some(vault) = self.vault.as_deref() {
            fields.push(("id", vault));
        }
        fields.push(("to", to.as_str()));
        if let (Some(first), Some(skipped)) = (first.as_deref(), &self.skipped) {
            fields.extend([("first", first), ("reason", skipped.reason.as_str())]);
        }
        if self.found_at.is_some() {
            fields.push(("found", "elsewhere"));
        }
        let level = if self.skipped.is_some() {
            LogLevel::Warn
        } else {
            LogLevel::Info
        };
        log_event(level, "folder_switched", &fields);
    }
}

/// The choice in use while the first one is away, as a record keeps it to
/// tell a change from what the person already knows. The two name choices
/// across the lists of one feature (`app-2`, `vault-1`, `default`), and
/// no folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StandIn {
    pub first: String,
    pub used: String,
}

impl StandIn {
    /// `None` when the first choice is the one used.
    pub fn between(first: &str, used: &str) -> Option<Self> {
        (first != used).then(|| Self {
            first: first.to_string(),
            used: used.to_string(),
        })
    }

    /// Whether the person is told, going from `before` to `now`: a choice
    /// stands in for the first one and did not last time, or the first one
    /// is back. A new order is the person's own change, not news.
    pub fn is_news(before: Option<&Self>, now: Option<&Self>, first: &str) -> bool {
        match (before, now) {
            (before, Some(now)) => before != Some(now),
            (Some(before), None) => before.first == first,
            (None, None) => false,
        }
    }
}

/// What trying one folder of a chain gave.
pub enum Try<T, E> {
    /// The folder works, and this is what using it produced.
    Works(T),
    /// The folder itself failed: the walk goes on.
    Fails(FolderState),
    /// Something that is not the folder's failed (a vault read error, a
    /// missing driver, a stop): the walk ends.
    Stop(E),
}

/// Where a walk ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Walk<T, E> {
    /// The folder of the choice at `at` works. `skipped` is why the first
    /// choice does not, when this is another one.
    Works {
        at: usize,
        value: T,
        skipped: Option<FolderState>,
    },
    Stopped(E),
    /// No folder works: why the first choice does not, or `None` when the
    /// chain names no folder.
    Unavailable(Option<FolderState>),
}

/// Try each folder of `chain` from the top until one works.
pub fn first_that_works<L, T, E>(
    chain: &[L],
    mut attempt: impl FnMut(&L) -> Try<T, E>,
) -> Walk<T, E> {
    let mut skipped = None;
    for (at, link) in chain.iter().enumerate() {
        match attempt(link) {
            Try::Works(value) => return Walk::Works { at, value, skipped },
            Try::Fails(reason) => {
                skipped.get_or_insert(reason);
            }
            Try::Stop(error) => return Walk::Stopped(error),
        }
    }
    Walk::Unavailable(skipped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::Row;

    #[test]
    fn the_log_names_a_row_by_its_number_alone() {
        let row = Row {
            number: 7,
            name: "Alice's card".into(),
            path: "/media/alice/card".into(),
            id: None,
        };
        let choice = ChoiceName::of_row(&PlacedRow { row, place: 2 });
        assert_eq!(choice.log_value(), "7");
    }

    fn walk(works: &[u32], stops: &[u32]) -> (Walk<u32, &'static str>, Vec<u32>) {
        let mut tried = Vec::new();
        let walked = first_that_works(&[1, 2, 3], |link| {
            tried.push(*link);
            if stops.contains(link) {
                Try::Stop("driver")
            } else if works.contains(link) {
                Try::Works(link * 10)
            } else if *link == 1 {
                Try::Fails(FolderState::Missing)
            } else {
                Try::Fails(FolderState::NoRoom)
            }
        });
        (walked, tried)
    }

    #[test]
    fn the_first_folder_is_used_while_it_works() {
        let (walked, tried) = walk(&[1, 2, 3], &[]);
        assert_eq!(
            walked,
            Walk::Works {
                at: 0,
                value: 10,
                skipped: None
            }
        );
        assert_eq!(tried, [1]);
    }

    #[test]
    fn the_walk_goes_down_the_list_and_says_why_the_first_is_not_used() {
        let (walked, tried) = walk(&[3], &[]);
        assert_eq!(
            walked,
            Walk::Works {
                at: 2,
                value: 30,
                skipped: Some(FolderState::Missing)
            }
        );
        assert_eq!(tried, [1, 2, 3]);
    }

    #[test]
    fn a_failure_that_is_not_the_folders_ends_the_walk() {
        let (walked, tried) = walk(&[3], &[2]);
        assert_eq!(walked, Walk::Stopped("driver"));
        assert_eq!(tried, [1, 2]);
    }

    #[test]
    fn nothing_that_works_gives_the_reason_of_the_first() {
        assert_eq!(
            walk(&[], &[]).0,
            Walk::Unavailable(Some(FolderState::Missing))
        );
        let none: [u32; 0] = [];
        let walked: Walk<u32, ()> = first_that_works(&none, |_| Try::Stop(()));
        assert_eq!(walked, Walk::Unavailable(None));
    }

    #[test]
    fn a_stand_in_is_news_once_and_so_is_the_first_folder_coming_back() {
        let news = |before: Option<&StandIn>, first: &str, used: &str| {
            StandIn::is_news(before, StandIn::between(first, used).as_ref(), first)
        };
        assert!(!news(None, "app-1", "app-1"));
        assert!(news(None, "app-1", "app-2"));
        let second = StandIn::between("app-1", "app-2");
        assert!(!news(second.as_ref(), "app-1", "app-2"));
        assert!(news(second.as_ref(), "app-1", "default"));
        assert!(news(second.as_ref(), "app-1", "app-1"));
        assert!(
            !news(second.as_ref(), "app-2", "app-2"),
            "the person moved it to the top"
        );
        assert!(news(second.as_ref(), "app-3", "app-2"));
    }
}

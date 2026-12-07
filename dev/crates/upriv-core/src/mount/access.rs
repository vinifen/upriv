//! Who may open the files of an encrypted vault's unlocked folder on Windows.
//!
//! WinFsp checks every open against the security descriptor the file system
//! answers, and lets every account in when it answers none. The mount answers
//! one descriptor for every file and folder: the account that opened the vault
//! owns it, and that account, SYSTEM, and Administrators have full access, as
//! in that account's Documents. The DACL is protected, so nothing is
//! inherited. Linux needs none of this: FUSE lets in only the user who
//! mounted the folder.

/// The mount's descriptor, as SDDL, for the account whose SID reads `user_sid`
/// (`S-1-5-21-…`). `None` for any other text, so nothing but a SID reaches the
/// descriptor.
pub(super) fn owner_only_sddl(user_sid: &str) -> Option<String> {
    is_sid_text(user_sid)
        .then(|| format!("O:{user_sid}G:{user_sid}D:P(A;;FA;;;{user_sid})(A;;FA;;;SY)(A;;FA;;;BA)"))
}

/// `S-` and then letters, digits, and `-` only, as Windows writes a SID: no
/// character SDDL reads as syntax.
fn is_sid_text(text: &str) -> bool {
    text.strip_prefix("S-").is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_account_system_and_administrators_get_full_access_and_no_one_else() {
        assert_eq!(
            owner_only_sddl("S-1-5-21-1004336348-1177238915-682003330-1001").as_deref(),
            Some(
                "O:S-1-5-21-1004336348-1177238915-682003330-1001\
                 G:S-1-5-21-1004336348-1177238915-682003330-1001\
                 D:P(A;;FA;;;S-1-5-21-1004336348-1177238915-682003330-1001)\
                 (A;;FA;;;SY)(A;;FA;;;BA)"
            )
        );
    }

    #[test]
    fn an_account_of_entra_id_is_a_sid_too() {
        assert!(owner_only_sddl("S-1-12-1-3473215238-1137565916-2143423641-2347548012").is_some());
    }

    #[test]
    fn text_that_is_not_a_sid_makes_no_descriptor() {
        for text in [
            "",
            "S-",
            "WD",
            "BA",
            "s-1-5-18",
            "S-1-5-21-1-2-3-1001)(A;;FA;;;WD",
            "S-1-5-18;",
            "S-1-5-18 ",
        ] {
            assert_eq!(owner_only_sddl(text), None, "{text:?}");
        }
    }
}

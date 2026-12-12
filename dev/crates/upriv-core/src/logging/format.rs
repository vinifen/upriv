use super::LogLevel;

/// Format one log line — must stay in sync with `@upriv/shared` `domain/logs/format.ts`.
///
/// Sanitizes tokens at runtime so release builds never emit whitespace in
/// `event`/`key` or newlines in `value` (would break the shared line parser).
pub fn format_log_line(
    index: u32,
    timestamp_iso: &str,
    level: LogLevel,
    event: &str,
    fields: &[(&str, &str)],
) -> String {
    let event = sanitize_token(event);

    let mut line = format!(
        "{index:04} {timestamp_iso} {level:<5} {event:<18}",
        level = level.as_str(),
        event = event,
    );

    for (key, value) in fields {
        let key = sanitize_token(key);
        let value = sanitize_value(value);
        line.push(' ');
        line.push_str(&key);
        line.push('=');
        line.push_str(&value);
    }

    line
}

fn sanitize_token(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "_".to_string();
    }
    trimmed
        .chars()
        .map(|c| if c.is_whitespace() { '_' } else { c })
        .collect()
}

/// A value on one line, as logfmt writes it: a line break becomes a space,
/// and a value that holds whitespace, `=`, `"`, or `\` is written in double
/// quotes, with `\"` and `\\`. An empty value stays empty (`key=`).
fn sanitize_value(raw: &str) -> String {
    let value: String = raw
        .chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .collect();
    if !value
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '=' | '"' | '\\'))
    {
        return value;
    }
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for c in value.chars() {
        if matches!(c, '"' | '\\') {
            quoted.push('\\');
        }
        quoted.push(c);
    }
    quoted.push('"');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_matches_shared_parser_sample() {
        let line = format_log_line(
            1,
            "2026-05-29T12:00:00.010Z",
            LogLevel::Info,
            "app_started",
            &[("version", "0.2.0-demo"), ("vaults", "4")],
        );
        assert!(line.starts_with("0001 2026-05-29T12:00:00.010Z INFO  app_started"));
        assert!(line.contains("version=0.2.0-demo"));
        assert!(line.contains("vaults=4"));
    }

    #[test]
    fn a_line_break_becomes_a_space_and_the_value_is_quoted() {
        let line = format_log_line(
            1,
            "2026-05-29T12:00:00.010Z",
            LogLevel::Info,
            "bad event",
            &[("path key", "line1\nline2")],
        );
        assert!(line.contains("bad_event"));
        assert!(line.ends_with(r#"path_key="line1 line2""#), "{line}");
        assert!(!line.contains('\n'));
    }

    #[test]
    fn a_plain_value_stays_bare_and_an_empty_one_stays_empty() {
        assert_eq!(
            sanitize_value("upriv-core/src/x.rs:12"),
            "upriv-core/src/x.rs:12"
        );
        assert_eq!(sanitize_value(""), "");
    }

    #[test]
    fn a_value_with_a_space_an_equals_a_quote_or_a_backslash_is_quoted_and_escaped() {
        assert_eq!(sanitize_value("My notes"), r#""My notes""#);
        assert_eq!(sanitize_value("a=b"), r#""a=b""#);
        assert_eq!(sanitize_value(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(sanitize_value(r"C:\Users"), r#""C:\\Users""#);
        assert_eq!(sanitize_value("tab\there"), "\"tab\there\"");
    }
}

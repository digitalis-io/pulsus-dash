//! Labels are glyph runs only (T02-019): user text is drawn literally, never interpreted.

/// Control characters and the bidi controls: dropped, so text can neither reorder nor hide.
fn dropped(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

/// `text` with every control and bidi-control code point removed; nothing else changes.
pub fn sanitise(text: &str) -> String {
    text.chars().filter(|c| !dropped(*c)).collect()
}

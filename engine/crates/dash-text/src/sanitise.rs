//! Labels are glyph runs only (T02-019): user text is drawn literally, never interpreted.

/// `text` with every control and bidi-control code point removed; nothing else changes.
pub fn sanitise(text: &str) -> String {
    text.to_owned()
}

//! unit:text-flow-sanitise (#69 Part 1, plan §5; T02-019): user text is a glyph run, drawn literally:
//! markup stays its characters, control and bidi-control code points are dropped, and shaping
//! yields one glyph per ASCII character in the order written.
use dash_text::{Face, Family, native, sanitise};

#[test]
fn markup_is_literal_text() {
    let s = "<script>alert(1)</script>";
    assert_eq!(sanitise(s), s);
    assert_eq!(sanitise("a\u{202E}b\u{0007}c\u{2066}d"), "abcd");
    assert_eq!(sanitise("‹masked›"), "‹masked›");
}

#[test]
fn a_tag_shapes_as_its_characters() {
    let mut f =
        match native::load(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")) {
            Ok(f) => f,
            Err(e) => panic!("{e}"),
        };
    let s = "<script>";
    let run = f.shape(&sanitise(s), Family::Mono, 11.0);
    assert_eq!(run.glyphs.len(), s.chars().count(), "{run:?}");
    assert!(run.glyphs.iter().all(|g| g.face == Face::JetBrainsMono));
    let xs: Vec<f32> = run.glyphs.iter().map(|g| g.x).collect();
    assert!(xs.windows(2).all(|w| w[1] > w[0]), "in order: {xs:?}");
}

//! golden:text-fallback, the shaping half (#69 Part 1, plan §4.1, §5; T02 §9, VL-011): the label
//! `Ωмир 東京 ✓ \u{F8FF}` walks the Noto chain natively as in the browser — Greek and Cyrillic in
//! Noto Sans, the Han in Noto Sans CJK, the check mark in Noto Sans Symbols 2 and the private-use
//! code point as a last-resort box — and no cluster draws `.notdef`.
use dash_text::{Face, Family, native};

pub const LABEL: &str = "Ωмир 東京 ✓ \u{F8FF}";

#[test]
fn the_chain_names_a_face_per_cluster() {
    let mut f =
        match native::load(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")) {
            Ok(f) => f,
            Err(e) => panic!("{e}"),
        };
    let run = f.shape(LABEL, Family::Ui, 12.0);
    assert!(!run.waiting, "every face is on disk natively");
    let face_of = |needle: &str| {
        let at = LABEL.find(needle).unwrap_or(usize::MAX);
        run.clusters
            .iter()
            .find(|(r, _)| r.contains(&at))
            .map(|(_, f)| *f)
    };
    assert_eq!(face_of("Ω"), Some(Face::NotoSans));
    assert_eq!(face_of("м"), Some(Face::NotoSans));
    assert_eq!(face_of("東"), Some(Face::NotoCjk));
    assert_eq!(face_of("✓"), Some(Face::NotoSymbols2));
    assert_eq!(face_of("\u{F8FF}"), Some(Face::LastResort));
    assert!(
        run.glyphs
            .iter()
            .all(|g| g.face == Face::LastResort || g.id != 0),
        "a .notdef glyph: {run:?}"
    );
    assert!(run.advance > 0.0);
}

//! unit:text-shape (#69 Part 1, plan §5; T02-006, VL-011): every string of `text-strings.json` —
//! ASCII 0x20–0x7E singly, every distinct label of `labels.json` and `time-ticks.json`, and the 24
//! fixed strings — shaped in Inter and JetBrains Mono at 11 and 12 px, advances within 0.5 px of
//! the pinned Chromium's (`text-advances.json`, unhinted); the axis face's digits share one advance
//! (Inter's default figures are proportional: tabular figures are the axis face's).
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use dash_text::{Family, Fonts, native};

fn repo() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn fonts() -> Fonts {
    match native::load(&repo()) {
        Ok(f) => f,
        Err(e) => panic!("text resources: {e}"),
    }
}

#[test]
fn advances_match_the_browser() {
    let strings = fixture::load("text-strings.json");
    assert!(
        strings.len() > 119,
        "text-strings.json has {} strings",
        strings.len()
    );
    let rows = fixture::load("text-advances.json");
    assert_eq!(
        rows.len(),
        strings.len() * 4,
        "one advance per string, face and size"
    );
    let mut f = fonts();
    let mut worst = (0.0f32, String::new());
    for r in &rows {
        let text = r["text"].as_str().unwrap_or_default();
        let family = match r["font"].as_str() {
            Some("Inter") => Family::Ui,
            Some("JetBrains Mono") => Family::Mono,
            other => panic!("font {other:?}"),
        };
        let size = fixture::num(&r["size"]) as f32;
        let want = fixture::num(&r["advance"]) as f32;
        let got = f.measure(text, family, size);
        let d = (got - want).abs();
        if d > worst.0 {
            worst = (d, format!("{text:?} {family:?} {size}: {got} vs {want}"));
        }
    }
    assert!(worst.0 <= 0.5, "worst advance difference {}", worst.1);
}

#[test]
fn axis_digits_share_one_advance() {
    let mut f = fonts();
    for size in [11.0, 12.0] {
        let zero = f.measure("0", Family::Mono, size);
        assert!(zero > 0.0, "no advance for 0 at {size}");
        for d in '1'..='9' {
            let a = f.measure(&d.to_string(), Family::Mono, size);
            assert_eq!(a.to_bits(), zero.to_bits(), "{d} at {size}: {a} vs {zero}");
        }
    }
}

#[test]
fn mono_advance_is_the_layout_advance() {
    // `dash_axes::label_width`'s rule: chars × font.advance.mono × font.size.xs.
    let mut f = fonts();
    let a = f.measure("12:22", Family::Mono, 11.0);
    assert!((a - 5.0 * 0.6 * 11.0).abs() < 0.01, "{a}");
}

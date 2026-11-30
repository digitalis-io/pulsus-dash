//! unit:time-ticks-parity (#69 Part 1, plan §5; T02-018): `time_ticks` equals the TS `timeTicks`
//! on `time-ticks.json` — widths {40, 200, 1 118, 8 000} × spans {1 s, 5 min, 6 h, 7 d, 5 y} ×
//! {UTC, Europe/London, America/New_York, Australia/Lord_Howe, Asia/Kolkata}, plus the 2026 DST
//! days — over the zone table the main thread sends (window ± 1 span), with the axis face's
//! advance as the measure: every tick's instant, x (bits), label and major flag.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use dash_axes::labels::measure;
use dash_axes::{ZoneTable, time_ticks};

#[test]
fn time_ticks_match_ts() {
    let rows = fixture::load("time-ticks.json");
    assert!(rows.len() >= 100, "time-ticks.json has {} rows", rows.len());
    let mut ticks = 0;
    for (i, r) in rows.iter().enumerate() {
        let table = ZoneTable {
            transitions: r["table"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|p| (fixture::num(&p[0]), fixture::num(&p[1])))
                        .collect()
                })
                .unwrap_or_default(),
        };
        assert!(table.transitions.len() <= 64, "row {i}: table too long");
        let got = time_ticks(
            fixture::num(&r["fromMs"]),
            fixture::num(&r["toMs"]),
            fixture::num(&r["widthPx"]),
            &table,
            &measure,
            fixture::num(&r["minGap"]),
        );
        let want = r["ticks"].as_array().cloned().unwrap_or_default();
        let zone = r["zone"].as_str().unwrap_or_default();
        assert_eq!(
            got.len(),
            want.len(),
            "row {i} ({zone}): {got:?} vs {want:?}"
        );
        for (g, w) in got.iter().zip(&want) {
            assert!(
                fixture::same(g.ms, fixture::num(&w["ms"])),
                "row {i}: ms {g:?} vs {w}"
            );
            assert!(
                fixture::same(g.x, fixture::num(&w["x"])),
                "row {i}: x {g:?} vs {w}"
            );
            assert_eq!(
                Some(g.label.as_str()),
                w["label"].as_str(),
                "row {i} ({zone})"
            );
            assert_eq!(Some(g.major), w["major"].as_bool(), "row {i}: major");
            ticks += 1;
        }
    }
    assert!(ticks > 1_000, "only {ticks} ticks compared");
}

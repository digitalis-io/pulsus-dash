//! unit:ticks-prop (#69 Part 1, plan §5; T02-011): on 10⁴ seeded axes from 40 to 8 000 px, no two
//! time labels overlap (with the minimum gap) and none leaves the plot; held value labels never
//! leave their band or the plot; a plot too narrow for any form draws no label but keeps every
//! gridline.
use dash_axes::labels::{held_labels, measure};
use dash_axes::{ZoneTable, time_ticks};
use dash_units::Unit;

/// A small LCG (seed 69).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> f64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }
}

const T0: f64 = 1_795_089_600_000.0;

#[test]
fn time_labels_never_overlap_or_leave_the_plot() {
    let mut rng = Rng(69);
    let zones = [
        ZoneTable::utc(),
        ZoneTable {
            transitions: vec![(0.0, 3_600_000.0)],
        },
        ZoneTable {
            transitions: vec![(0.0, 19_800_000.0)],
        },
    ];
    let mut labelled = 0;
    for k in 0..10_000 {
        let width = 40.0 + rng.next() * 7_960.0;
        let span = 10f64.powf(3.0 + rng.next() * 8.0);
        let from = T0 + rng.next() * 1e10;
        let zone = &zones[k % zones.len()];
        let ticks = time_ticks(from, from + span, width, zone, &measure, 8.0);
        let mut right = f64::NEG_INFINITY;
        for t in &ticks {
            let w = measure(&t.label);
            assert!(
                t.x - w / 2.0 >= 0.0 && t.x + w / 2.0 <= width,
                "axis {k}: {t:?} outside {width}"
            );
            assert!(t.x - w / 2.0 - right >= 8.0, "axis {k}: {t:?} overlaps");
            right = t.x + w / 2.0;
        }
        labelled += usize::from(!ticks.is_empty());
    }
    assert!(labelled > 9_000, "only {labelled} axes have labels");
}

#[test]
fn held_value_labels_stay_in_their_band_or_the_plot() {
    let mut rng = Rng(69);
    let units = [Unit::None, Unit::bytes(), Unit::Percent];
    for k in 0..10_000 {
        let band = rng.next() * 60.0;
        let room = 40.0 + rng.next() * 7_960.0;
        let scale = 10f64.powf(rng.next() * 12.0 - 3.0);
        let ticks: Vec<f64> = (0..6).map(|i| f64::from(i) * scale).collect();
        let unit = &units[k % units.len()];
        let labels = held_labels(&ticks, unit, band, room);
        assert_eq!(
            labels.len(),
            ticks.len(),
            "axis {k}: one label per tick (gridlines kept)"
        );
        for l in &labels {
            let w = measure(&l.text);
            if l.chip {
                assert!(w <= room, "axis {k}: chip {l:?} wider than the plot");
            } else {
                assert!(w <= band, "axis {k}: {l:?} wider than the band {band}");
            }
        }
    }
}

#[test]
fn too_narrow_draws_no_label() {
    let labels = held_labels(&[0.0, 1e9, 2e9], &Unit::bytes(), 0.0, 4.0);
    assert_eq!(labels.len(), 3, "the gridlines stay");
    assert!(
        labels.iter().all(|l| l.text.is_empty() && !l.chip),
        "{labels:?}"
    );
    // A wide enough band draws every label.
    let wide = held_labels(&[0.0, 1e9, 2e9], &Unit::bytes(), 200.0, 1000.0);
    assert!(
        wide.iter().all(|l| !l.text.is_empty() && !l.chip),
        "{wide:?}"
    );
}

//! unit:alert-under-parity (#526 part B §3.2; T27-010, T27-013 (b), (c)): the firing tint
//! rasterised per pixel column (the worst state of each column; runs of equal state one rect) and
//! the range areas on the value axis, clamped to the plot, equal the client's
//! (`canvas2d/alertUnder.ts`) on `engine/fixtures/alert-under.json` within ±0.5 px.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use dash_scene::text_layer::{TintRect, UnderKind, UnderRect, alert_under_rects, tint_rects};
use dash_scene::{AlertArea, AlertPaint, AlertTint, PlotRect, Range64, ThresholdState};
use serde_json::Value;

/// 2026-11-19 12:00 UTC, ms.
const H12: f64 = 1_795_089_600_000.0;

fn at(h: f64, m: f64, s: f64) -> f64 {
    H12 + ((h - 12.0) * 3600.0 + m * 60.0 + s) * 1000.0
}

const PLOT: PlotRect = PlotRect {
    x: 40.0,
    y: 10.0,
    width: 360.0,
    height: 200.0,
};

fn tint(from_ms: f64, to_ms: Option<f64>, state: ThresholdState) -> AlertTint {
    AlertTint {
        from_ms,
        to_ms,
        state,
    }
}

/// Each rect as (plot-relative x, width, state).
fn runs(plot: &PlotRect, w: Range64, t: &[AlertTint]) -> Vec<(f64, f64, ThresholdState)> {
    tint_rects(plot, w, t)
        .into_iter()
        .map(|r: TintRect| (r.x - plot.x, r.width, r.state))
        .collect()
}

fn adjacent() -> Vec<AlertTint> {
    use ThresholdState::{Failing, Watch};
    vec![
        tint(at(12.0, 0.0, 0.0), Some(at(12.0, 30.0, 0.0)), Watch),
        tint(at(12.0, 30.0, 0.0), Some(at(12.0, 30.0, 5.0)), Failing),
        tint(at(12.0, 30.0, 5.0), Some(at(13.0, 0.0, 0.0)), Watch),
    ]
}

/// 1 200 disjoint 1 s intervals 1 s apart from 12:00.
fn many(alternate: bool) -> Vec<AlertTint> {
    (0..1200)
        .map(|k| {
            let s = if alternate && k % 2 == 1 {
                ThresholdState::Watch
            } else {
                ThresholdState::Failing
            };
            let from = at(12.0, 0.0, f64::from(2 * k + 1));
            tint(from, Some(from + 1000.0), s)
        })
        .collect()
}

#[test]
fn tint_raster() {
    use ThresholdState::{Degraded, Failing, Watch};
    let hour = Range64 {
        lo: at(12.0, 0.0, 0.0),
        hi: at(13.0, 0.0, 0.0),
    };
    // (a) 10 s a pixel: the 5 s failing interval holds its column.
    assert_eq!(
        runs(&PLOT, hour, &adjacent()),
        vec![
            (0.0, 180.0, Watch),
            (180.0, 1.0, Failing),
            (181.0, 179.0, Watch)
        ]
    );
    // (b) 12 px a second.
    let close = Range64 {
        lo: at(12.0, 29.0, 50.0),
        hi: at(12.0, 30.0, 20.0),
    };
    assert_eq!(
        runs(&PLOT, close, &adjacent()),
        vec![
            (0.0, 120.0, Watch),
            (120.0, 60.0, Failing),
            (180.0, 180.0, Watch)
        ]
    );
    // (c) 40 h on 400 px: one rect.
    let wide = PlotRect {
        width: 400.0,
        ..PLOT
    };
    let r = tint_rects(
        &wide,
        Range64 {
            lo: hour.lo,
            hi: hour.lo + 40.0 * 3_600_000.0,
        },
        &many(false),
    );
    assert_eq!(r.len(), 1, "(c)");
    // (d) 2 400 s on 3 840 px: each interval its own rect (alternating: equal neighbours join).
    let long = PlotRect {
        width: 3840.0,
        ..PLOT
    };
    let w = Range64 {
        lo: hour.lo,
        hi: at(12.0, 40.0, 0.0),
    };
    let m = many(true);
    let r = tint_rects(&long, w, &m);
    assert_eq!(r.len(), 1200, "(d)");
    assert!(
        r.iter().zip(&m).all(|(a, b)| a.state == b.state),
        "(d) states"
    );
    // The last column clipped to the plot; an open end to the right edge.
    let half = PlotRect {
        width: 100.5,
        ..PLOT
    };
    assert_eq!(
        tint_rects(&half, hour, &[tint(at(12.0, 30.0, 0.0), None, Degraded)]),
        vec![TintRect {
            x: half.x + 50.0,
            width: 50.5,
            state: Degraded,
        }]
    );
}

fn linear_y(plot: PlotRect, lo: f64, hi: f64) -> impl Fn(f64) -> f64 {
    move |v| plot.y + (1.0 - (v - lo) / (hi - lo)) * plot.height
}

#[test]
fn alert_under_pinned() {
    use ThresholdState::{Degraded, Failing, Watch};
    let w = Range64 {
        lo: at(12.0, 0.0, 0.0),
        hi: at(13.0, 0.0, 0.0),
    };
    let y = linear_y(PLOT, 0.0, 10.0);
    let area = |lo, hi, state| AlertArea { lo, hi, state };
    let paint = AlertPaint {
        areas: vec![
            area(Some(-5.0), Some(15.0), Degraded),
            area(None, Some(-5.0), Watch),
            area(Some(15.0), None, Watch),
        ],
        ..AlertPaint::default()
    };
    let band = f64::from(dash_tokens::opacity::ALERT_BAND);
    assert_eq!(
        alert_under_rects(&PLOT, w, &y, &paint),
        vec![UnderRect {
            kind: UnderKind::Area,
            x: 40.0,
            y: 10.0,
            width: 360.0,
            height: 200.0,
            state: Degraded,
            alpha: band,
        }]
    );
    let paint = AlertPaint {
        tint: vec![tint(at(12.0, 45.0, 0.0), None, Failing)],
        areas: vec![area(Some(5.0), None, Watch)],
        ..AlertPaint::default()
    };
    let got = alert_under_rects(&PLOT, w, &y, &paint);
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].kind, UnderKind::Area);
    assert_eq!((got[0].y, got[0].height), (10.0, 100.0));
    assert_eq!(got[1].kind, UnderKind::Tint);
    assert_eq!((got[1].x, got[1].width), (310.0, 90.0));
}

fn plot_of(v: &Value) -> PlotRect {
    PlotRect {
        x: fixture::num(&v["x"]),
        y: fixture::num(&v["y"]),
        width: fixture::num(&v["width"]),
        height: fixture::num(&v["height"]),
    }
}

fn state_of(v: &Value) -> ThresholdState {
    serde_json::from_value(v.clone()).unwrap_or(ThresholdState::Watch)
}

#[test]
fn alert_under_parity() {
    let rows = fixture::load("alert-under.json");
    assert!(rows.len() >= 6, "alert-under.json has {} rows", rows.len());
    let mut drawn = 0;
    for r in &rows {
        let what = r["case"].as_str().unwrap_or_default();
        let plot = plot_of(&r["plot"]);
        let w = Range64 {
            lo: fixture::num(&r["window"]["fromMs"]),
            hi: fixture::num(&r["window"]["toMs"]),
        };
        let y = linear_y(
            plot,
            fixture::num(&r["domain"]["min"]),
            fixture::num(&r["domain"]["max"]),
        );
        let paint: AlertPaint = match serde_json::from_value(r["paint"].clone()) {
            Ok(p) => p,
            Err(e) => panic!("{what}: paint: {e}"),
        };
        let got = alert_under_rects(&plot, w, &y, &paint);
        let want = r["rects"].as_array().cloned().unwrap_or_default();
        assert_eq!(got.len(), want.len(), "{what}: rects");
        for (k, (g, e)) in got.iter().zip(&want).enumerate() {
            let kind = if e["kind"] == "area" {
                UnderKind::Area
            } else {
                UnderKind::Tint
            };
            assert_eq!(g.kind, kind, "{what}[{k}] kind");
            assert_eq!(g.state, state_of(&e["state"]), "{what}[{k}] state");
            for (a, b, n) in [
                (g.x, &e["x"], "x"),
                (g.y, &e["y"], "y"),
                (g.width, &e["width"], "width"),
                (g.height, &e["height"], "height"),
                (g.alpha, &e["alpha"], "alpha"),
            ] {
                let b = fixture::num(b);
                assert!((a - b).abs() <= 0.5, "{what}[{k}] {n}: {a} vs {b}");
            }
            drawn += 1;
        }
    }
    assert!(drawn > 0, "no rect in alert-under.json");
}

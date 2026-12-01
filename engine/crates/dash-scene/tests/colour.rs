//! unit:colour-by (T30 §10 C1; T30-001 to T30-003, T30-005): `dash_scene::colour` and
//! `dash_tokens::value_ramp_lut` on `engine/fixtures/colour-by.json`, the same rows the client's
//! `vis/colourBy.test.ts` reads: the resolver table, the ramp coordinate on linear, log and symlog,
//! the band lookup above and below, and the value-ramp LUT bytes (TS = Rust).
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use dash_scene::colour::{AxisScale, ColourOption, band_of, ramp_coord, resolve};
use dash_scene::{
    AxisSide, ColourBy, ColourSource, ThresholdDirection, ThresholdLine, ThresholdState, VisSpec,
};
use dash_tokens::{Theme, value_ramp_lut};
use serde_json::Value;

fn load() -> Value {
    let text = std::fs::read_to_string(fixture::path("colour-by.json")).unwrap_or_default();
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

fn scale_of(v: &Value) -> AxisScale {
    match v["kind"].as_str() {
        Some("log") => AxisScale::Log {
            base: fixture::num(&v["base"]),
        },
        Some("symlog") => AxisScale::Symlog {
            constant: fixture::num(&v["constant"]),
        },
        _ => AxisScale::Linear,
    }
}

fn source(s: &str) -> ColourSource {
    match s {
        "value" => ColourSource::Value,
        "thresholds" => ColourSource::Thresholds,
        "seriesThresholds" => ColourSource::SeriesThresholds,
        _ => ColourSource::Series,
    }
}

fn state(s: &str) -> Option<ThresholdState> {
    match s {
        "watch" => Some(ThresholdState::Watch),
        "degraded" => Some(ThresholdState::Degraded),
        "failing" => Some(ThresholdState::Failing),
        _ => None,
    }
}

#[test]
fn ramp_coord_matches_ts() {
    let fx = load();
    let rows = fx["rampCoord"].as_array().cloned().unwrap_or_default();
    assert!(
        rows.len() >= 8,
        "colour-by.json has {} rampCoord rows",
        rows.len()
    );
    for r in &rows {
        let got = ramp_coord(
            fixture::num(&r["v"]),
            scale_of(&r["scale"]),
            fixture::num(&r["lo"]),
            fixture::num(&r["hi"]),
        );
        let want = fixture::num(&r["t"]);
        assert!((got - want).abs() < 1e-12, "{r}: {got} != {want}");
    }
    assert!(ramp_coord(f64::NAN, AxisScale::Linear, 0.0, 1.0).is_nan());
}

#[test]
fn band_of_matches_ts() {
    let fx = load();
    let rows = fx["bands"].as_array().cloned().unwrap_or_default();
    assert!(
        rows.len() >= 6,
        "colour-by.json has {} band rows",
        rows.len()
    );
    for r in &rows {
        let lines: Vec<ThresholdLine> = r["steps"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|s| ThresholdLine {
                value: Some(fixture::num(&s["value"])),
                state: state(s["state"].as_str().unwrap_or_default())
                    .unwrap_or(ThresholdState::Watch),
                label: String::new(),
            })
            .collect();
        let dir = if r["direction"].as_str() == Some("below") {
            ThresholdDirection::Below
        } else {
            ThresholdDirection::Above
        };
        let want = state(r["state"].as_str().unwrap_or_default());
        assert_eq!(band_of(fixture::num(&r["v"]), &lines, dir), want, "{r}");
    }
}

#[test]
fn resolve_matches_ts() {
    let fx = load();
    let rows = fx["resolve"].as_array().cloned().unwrap_or_default();
    assert!(
        rows.len() >= 80,
        "colour-by.json has {} resolve rows",
        rows.len()
    );
    for r in &rows {
        let stored = match r["colourBy"].as_str() {
            Some("series") => ColourOption::Series,
            Some("value") => ColourOption::Value,
            Some("thresholds") => ColourOption::Thresholds,
            _ => ColourOption::Auto,
        };
        let axes: Vec<AxisSide> = r["axes"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|a| {
                if a["side"].as_str() == Some("right") {
                    AxisSide::Right
                } else {
                    AxisSide::Left
                }
            })
            .collect();
        let (got, patterns) = resolve(
            stored,
            r["steps"].as_bool().unwrap_or(false),
            &axes,
            r["forced"].as_bool().unwrap_or(false),
        );
        let want = ColourBy {
            d2: source(r["want"]["d2"].as_str().unwrap_or_default()),
            d3: source(r["want"]["d3"].as_str().unwrap_or_default()),
            axis: if r["want"]["axis"].as_str() == Some("right") {
                AxisSide::Right
            } else {
                AxisSide::Left
            },
        };
        assert_eq!(got, want, "{r}");
        assert_eq!(
            patterns,
            r["bandPatterns"].as_bool().unwrap_or(false),
            "{r}"
        );
    }
}

#[test]
fn value_ramp_lut_bytes_match_ts() {
    let fx = load();
    for (theme, key) in [(Theme::Dark, "dark"), (Theme::Light, "light")] {
        let want = fx["lut"][key].as_str().unwrap_or_default();
        assert_eq!(want.len(), 2048, "{key}: fixture LUT length");
        let got: String = value_ramp_lut(theme)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(got, want, "{key}");
    }
}

#[test]
fn line_spec_reads_colour_by() {
    let spec = VisSpec::from_json(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},
            "colourBy":{"d2":"value","d3":"thresholds","axis":"right"},
            "colourDomain":{"lo":1,"hi":9},"bandPatterns":true}"#,
    );
    let Ok(VisSpec::Line(l)) = spec else {
        panic!("{spec:?}")
    };
    assert_eq!(
        l.colour_by,
        Some(ColourBy {
            d2: ColourSource::Value,
            d3: ColourSource::Thresholds,
            axis: AxisSide::Right,
        })
    );
    let d = l.colour_domain.map(|d| (d.lo, d.hi));
    assert_eq!(d, Some((1.0, 9.0)));
    assert!(l.band_patterns);
}

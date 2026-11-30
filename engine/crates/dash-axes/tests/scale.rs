//! unit:axis-scales and unit:engine-fixtures (#408; T27 §10 S4 and S7, T27-006, T27-010): the
//! Rust value axes (`dash_axes::scale`) equal the client's (`vis/axes.ts`, `formatTick`) on
//! `engine/fixtures/axes.json`: domains in data units, ticks and labels exactly; scale positions
//! within 1e-12 (each runtime's own logarithm).
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use dash_axes::scale::{
    AxisInput, AxisScale, AxisSpec, plot_units, pow_scale, resolve_axis, to_scale,
};
use dash_scales::Range64;
use dash_units::{Unit, format_tick};
use serde_json::Value;

fn range(v: &Value) -> Option<Range64> {
    (!v.is_null()).then(|| Range64 {
        lo: fixture::num(&v["min"]),
        hi: fixture::num(&v["max"]),
    })
}

fn close(a: f64, b: f64, what: &str) {
    let ok = fixture::same(a, b) || (a - b).abs() <= 1e-12 * a.abs().max(b.abs()).max(1.0);
    assert!(ok, "{what}: {a:?} vs {b:?}");
}

fn rows(kind: &str) -> Vec<Value> {
    fixture::load("axes.json")
        .into_iter()
        .filter(|r| r["kind"] == kind)
        .collect()
}

#[test]
fn axes_equal_the_fixture() {
    let rows = rows("axis");
    assert!(rows.len() >= 20, "axes.json: {} axis rows", rows.len());
    for r in rows {
        let name = r["case"].as_str().unwrap_or_default();
        let i = &r["input"];
        let spec: Option<AxisSpec> = (!i["spec"].is_null()).then(|| {
            serde_json::from_value(i["spec"].clone()).unwrap_or_else(|e| panic!("{name}: {e}"))
        });
        let input = AxisInput {
            spec: spec.as_ref(),
            pin: range(&i["pin"]),
            extent: range(&i["extent"]),
            positive: range(&i["positive"]),
            height: fixture::num(&i["height"]),
            label_height: fixture::num(&i["labelHeight"]),
            base: i["base"].as_u64().unwrap_or(1000) as u32,
        };
        let m = resolve_axis(&input);
        let want = &r["model"];
        assert!(
            fixture::same(m.min, fixture::num(&want["min"])),
            "{name} min {}",
            m.min
        );
        assert!(
            fixture::same(m.max, fixture::num(&want["max"])),
            "{name} max {}",
            m.max
        );
        close(m.lo, fixture::num(&want["lo"]), &format!("{name} lo"));
        close(m.hi, fixture::num(&want["hi"]), &format!("{name} hi"));
        assert_eq!(m.ticks, fixture::nums(&want["ticks"]), "{name} ticks");
        let at = fixture::nums(&want["at"]);
        assert_eq!(m.at.len(), at.len(), "{name} at");
        for (k, (a, b)) in m.at.iter().zip(&at).enumerate() {
            close(*a, *b, &format!("{name} at[{k}]"));
        }
        assert_eq!(
            m.fixed,
            want["fixed"].as_bool().unwrap_or(false),
            "{name} fixed"
        );
        let unit: Unit = serde_json::from_value(r["unit"].clone()).unwrap_or(Unit::None);
        let decimals = spec.as_ref().and_then(|s| s.decimals);
        let labels: Vec<String> = m
            .ticks
            .iter()
            .map(|t| format_tick(*t, &unit, decimals))
            .collect();
        let want_labels: Vec<String> = r["labels"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|l| l.as_str().unwrap_or_default().to_owned())
            .collect();
        assert_eq!(labels, want_labels, "{name} labels");
    }
}

#[test]
fn scales_and_maps_equal_the_fixture() {
    let scales = rows("scale");
    assert_eq!(scales.len(), 5);
    for r in scales {
        let name = r["case"].as_str().unwrap_or_default();
        let s: AxisScale = serde_json::from_value(r["scale"].clone()).unwrap_or_default();
        for (v, u) in fixture::nums(&r["v"]).iter().zip(fixture::nums(&r["u"])) {
            close(to_scale(*v, s), u, &format!("{name} {v}"));
        }
    }
    let maps = rows("map");
    assert_eq!(maps.len(), 1);
    let r = &maps[0];
    let model = |side: &Value| {
        let spec: AxisSpec = serde_json::from_value(side["spec"].clone()).unwrap_or_default();
        resolve_axis(&AxisInput {
            spec: Some(&spec),
            pin: None,
            extent: range(&side["extent"]),
            positive: range(&side["positive"]),
            height: 200.0,
            label_height: 14.0,
            base: 1000,
        })
    };
    let (left, right) = (model(&r["left"]), model(&r["right"]));
    for (v, u) in fixture::nums(&r["v"]).iter().zip(fixture::nums(&r["u"])) {
        close(plot_units(*v, &right, &left), u, &format!("map {v}"));
    }
}

#[test]
fn s4_scales() {
    let log10 = AxisScale::Log { base: 10.0 };
    assert!(to_scale(0.0, log10).is_nan());
    assert!(to_scale(-1.0, log10).is_nan());
    assert_eq!(to_scale(1000.0, log10), 3.0);
    let sym = AxisScale::Symlog {
        linear_threshold: 1.0,
    };
    assert_eq!(to_scale(9.0, sym), 1.0);
    assert_eq!(to_scale(-9.0, sym), -1.0);
    assert_eq!(pow_scale(2.0, 10.0), 1024.0);
    assert_eq!(pow_scale(10.0, -2.0), 0.01);
    assert_eq!(format_tick(2.5, &Unit::None, Some(0.0)), "3");
    assert_eq!(format_tick(1.5, &Unit::None, Some(2.0)), "1.50");
}

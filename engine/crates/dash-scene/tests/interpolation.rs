//! unit:style-geometry and unit:engine-fixtures (#407; T27 §10 S1 and S7, T27-002, T27-010): the
//! Rust interpolation and missing data (`dash_scene::interpolation`, `style::band_polygons_in`)
//! equal the client's (`vis/interpolation.ts`, `canvas2d/fill.ts`) on
//! `engine/fixtures/style-interp.json`, f64 equal by bits; the spec's members parse; and a stepped
//! or smooth line builds its strokes as shapes, `connect` and `gapAboveMs` change the drawn chunk,
//! and `zero` draws 0 with a NaN (no value) in the hover.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use std::sync::Arc;

use dash_marks::desc::OverlayShape;
use dash_scene::draw_style::series_path;
use dash_scene::hover::{HoverAt, hover_at};
use dash_scene::interpolation::{
    Interpolation, Nulls, Seg, interpolate_pieces, missing_data, smooth_tangents, zero_nulls,
};
use dash_scene::style::band_polygons_in;
use dash_scene::{
    Band, Camera, PlotCamera, PlotRect, Range64, Theme, Viewport, VisSpec, build_frame,
};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};
use serde_json::Value;

fn same(a: f64, b: f64, what: &str) {
    assert!(fixture::same(a, b), "{what}: {a:?} vs {b:?}");
}

fn same_vec(a: &[f64], b: &[f64], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: length");
    for (k, (x, y)) in a.iter().zip(b).enumerate() {
        same(*x, *y, &format!("{what}[{k}]"));
    }
}

fn pts(v: &Value) -> Vec<[f64; 2]> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|p| [fixture::num(&p[0]), fixture::num(&p[1])])
        .collect()
}

fn polylines(v: &Value) -> Vec<Vec<[f64; 2]>> {
    v.as_array().into_iter().flatten().map(pts).collect()
}

fn same_lines(a: &[Vec<[f64; 2]>], b: &[Vec<[f64; 2]>], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: count");
    for (k, (x, y)) in a.iter().zip(b).enumerate() {
        assert_eq!(x.len(), y.len(), "{what} {k}: length");
        for (j, (p, q)) in x.iter().zip(y).enumerate() {
            same(p[0], q[0], &format!("{what} {k}[{j}].x"));
            same(p[1], q[1], &format!("{what} {k}[{j}].y"));
        }
    }
}

fn plot_of(v: &Value) -> PlotRect {
    PlotRect {
        x: fixture::num(&v["x"]),
        y: fixture::num(&v["y"]),
        width: fixture::num(&v["width"]),
        height: fixture::num(&v["height"]),
    }
}

fn window_of(v: &Value) -> Range64 {
    Range64 {
        lo: fixture::num(&v["fromMs"]),
        hi: fixture::num(&v["toMs"]),
    }
}

fn domain_of(v: &Value) -> Range64 {
    Range64 {
        lo: fixture::num(&v["min"]),
        hi: fixture::num(&v["max"]),
    }
}

const MODES: [(&str, Interpolation); 4] = [
    ("linear", Interpolation::Linear),
    ("stepAfter", Interpolation::StepAfter),
    ("stepBefore", Interpolation::StepBefore),
    ("smooth", Interpolation::Smooth),
];

fn rows(kind: &str) -> Vec<Value> {
    fixture::load("style-interp.json")
        .into_iter()
        .filter(|r| r["kind"] == kind)
        .collect()
}

#[test]
fn interpolated_paths_equal_the_fixture() {
    let rows = rows("path");
    assert!(
        rows.len() >= 9,
        "style-interp.json: {} path rows",
        rows.len()
    );
    for r in rows {
        let name = r["case"].as_str().unwrap_or_default();
        let (t, v) = (fixture::nums(&r["t"]), fixture::nums(&r["v"]));
        let p = series_path(
            &t,
            &v,
            window_of(&r["window"]),
            &plot_of(&r["plot"]),
            domain_of(&r["domain"]),
        );
        same_lines(
            &p.pieces,
            &polylines(&r["pieces"]),
            &format!("{name} pieces"),
        );
        for (key, mode) in MODES {
            same_lines(
                &interpolate_pieces(&p.pieces, mode),
                &polylines(&r["modes"][key]),
                &format!("{name} {key}"),
            );
        }
    }
}

#[test]
fn interpolated_bands_equal_the_fixture() {
    let rows = rows("band");
    assert!(
        rows.len() >= 5,
        "style-interp.json: {} band rows",
        rows.len()
    );
    for r in rows {
        let name = r["case"].as_str().unwrap_or_default();
        let t = fixture::nums(&r["t"]);
        let top = fixture::nums(&r["top"]);
        let base = r["base"].as_array().map(|_| fixture::nums(&r["base"]));
        for (key, mode) in MODES {
            let polys = band_polygons_in(
                &t,
                &top,
                base.as_deref(),
                window_of(&r["window"]),
                &plot_of(&r["plot"]),
                domain_of(&r["domain"]),
                mode,
                fixture::num(&r["plot"]["y"]) + fixture::num(&r["plot"]["height"]),
            );
            same_lines(
                &polys,
                &polylines(&r["modes"][key]),
                &format!("{name} {key}"),
            );
        }
    }
}

#[test]
fn tangents_and_missing_data_equal_the_fixture() {
    let tangents = rows("tangents");
    assert_eq!(tangents.len(), 2);
    for r in tangents {
        let name = r["case"].as_str().unwrap_or_default();
        let segs: Vec<Seg> = r["segs"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|s| Seg {
                x0: fixture::num(&s["x0"]),
                y0: fixture::num(&s["y0"]),
                x1: fixture::num(&s["x1"]),
                y1: fixture::num(&s["y1"]),
            })
            .collect();
        let linked: Vec<bool> = r["linked"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|b| b.as_bool().unwrap_or(false))
            .collect();
        let (m0, m1) = smooth_tangents(&segs, &linked);
        same_vec(&m0, &fixture::nums(&r["m0"]), &format!("{name} m0"));
        same_vec(&m1, &fixture::nums(&r["m1"]), &format!("{name} m1"));
    }
    let missing = rows("missing");
    assert!(missing.len() >= 7, "{} missing rows", missing.len());
    for r in missing {
        let name = r["case"].as_str().unwrap_or_default();
        let t = fixture::nums(&r["t"]);
        let top = fixture::nums(&r["top"]);
        let base = r["base"].as_array().map(|_| fixture::nums(&r["base"]));
        let Ok(nulls) = serde_json::from_value::<Nulls>(r["nulls"].clone()) else {
            panic!("{name}: nulls")
        };
        let gap = r["gapAboveMs"].as_f64();
        let out = missing_data(&t, &top, base.as_deref(), &top, nulls, gap);
        let o = &r["out"];
        same_vec(&out.ts, &fixture::nums(&o["ts"]), &format!("{name} ts"));
        same_vec(&out.top, &fixture::nums(&o["top"]), &format!("{name} top"));
        same_vec(&out.raw, &fixture::nums(&o["raw"]), &format!("{name} raw"));
        match (&out.base, o["base"].as_array()) {
            (Some(b), Some(_)) => same_vec(b, &fixture::nums(&o["base"]), &format!("{name} base")),
            (None, None) => {}
            _ => panic!("{name}: base presence"),
        }
        same_vec(
            &zero_nulls(&top),
            &fixture::nums(&r["zero"]),
            &format!("{name} zero"),
        );
    }
}

#[test]
fn steps_and_smooth_on_the_s1_fixture() {
    // 0, 10, 0, 10 at 1 min: 1 CSS px per second, values 0–10 on rows 10–0.
    let t = [0.0, 60_000.0, 120_000.0, 180_000.0];
    let v = [0.0, 10.0, 0.0, 10.0];
    let w = Range64 {
        lo: 0.0,
        hi: 240_000.0,
    };
    let plot = PlotRect {
        x: 0.0,
        y: 0.0,
        width: 240.0,
        height: 10.0,
    };
    let d = Range64 { lo: 0.0, hi: 10.0 };
    let p = series_path(&t, &v, w, &plot, d);
    assert_eq!(
        interpolate_pieces(&p.pieces, Interpolation::StepAfter),
        [vec![
            [0.5, 10.0],
            [60.5, 10.0],
            [60.5, 0.0],
            [120.5, 0.0],
            [120.5, 10.0],
            [180.5, 10.0],
            [180.5, 0.0]
        ]]
    );
    assert_eq!(
        interpolate_pieces(&p.pieces, Interpolation::StepBefore)[0][1],
        [0.5, 0.0]
    );
    let smooth = interpolate_pieces(&p.pieces, Interpolation::Smooth);
    let ys: Vec<f64> = smooth[0].iter().map(|q| q[1]).collect();
    assert_eq!(smooth[0].len(), 91);
    assert_eq!(ys.iter().copied().fold(f64::INFINITY, f64::min), 0.0);
    assert_eq!(ys.iter().copied().fold(f64::NEG_INFINITY, f64::max), 10.0);
}

#[test]
fn missing_data_on_the_s1_cases() {
    let s = 1000.0;
    let t = [
        0.0,
        10.0 * s,
        20.0 * s,
        30.0 * s,
        60.0 * s,
        90.0 * s,
        120.0 * s,
        150.0 * s,
    ];
    let n = f64::NAN;
    let v = [1.0, n, n, 2.0, 3.0, n, n, 4.0];
    let out = missing_data(
        &t,
        &v,
        None,
        &v,
        Nulls::Connect {
            below_ms: Some(60_000.0),
        },
        None,
    );
    assert_eq!(
        out.ts,
        [0.0, 30.0 * s, 60.0 * s, 90.0 * s, 120.0 * s, 150.0 * s]
    );
    let g = missing_data(
        &[0.0, 120_000.0, 300_000.0],
        &[1.0, 2.0, 3.0],
        None,
        &[1.0, 2.0, 3.0],
        Nulls::Gap,
        Some(120_000.0),
    );
    assert_eq!(g.ts, [0.0, 120_000.0, 210_000.0, 300_000.0]);
    assert!(g.top[2].is_nan());
    assert_eq!(zero_nulls(&[1.0, n, 2.0]), [1.0, 0.0, 2.0]);
}

#[test]
fn spec_interpolation_members_parse() {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":null,"interpolation":"stepBefore","nulls":{"mode":"connect","belowMs":60000},"gapAboveMs":300000}}"#;
    let Ok(VisSpec::Line(s)) = VisSpec::from_json(json) else {
        panic!("no line spec")
    };
    assert_eq!(s.style.interpolation, Interpolation::StepBefore);
    assert_eq!(
        s.style.nulls,
        Nulls::Connect {
            below_ms: Some(60_000.0)
        }
    );
    assert_eq!(s.style.gap_above_ms, Some(300_000.0));
    let Ok(VisSpec::Line(s)) = VisSpec::from_json(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":null,"nulls":{"mode":"connect","belowMs":null}}}"#,
    ) else {
        panic!("no line spec")
    };
    assert_eq!(s.style.nulls, Nulls::Connect { below_ms: None });
    let Ok(VisSpec::Line(s)) = VisSpec::from_json(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":null,"nulls":{"mode":"zero"},"gapAboveMs":null}}"#,
    ) else {
        panic!("no line spec")
    };
    assert_eq!(s.style.nulls, Nulls::Zero);
    assert_eq!(s.style.gap_above_ms, None);
    let Ok(VisSpec::Line(s)) =
        VisSpec::from_json(r#"{"kind":"line","title":"T","unit":{"kind":"none"}}"#)
    else {
        panic!("no line spec")
    };
    assert_eq!(s.style.interpolation, Interpolation::Linear);
    assert_eq!(s.style.nulls, Nulls::Gap);
}

/// One series at 1 s steps over [0, 9 000] ms with `values`.
fn chunk(t: &[f64], values: &[f64]) -> dash_wire::Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(21));
    let meta = SeriesMeta {
        key_hash: 1,
        labels: Arc::from([("s".to_owned(), "1".to_owned())]),
    };
    assert!(b.push_series(meta, Some(t), values).is_ok());
    b.finish()
}

fn viewport(style: &str, t: &[f64], values: &[f64]) -> Viewport {
    let json = format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{style}}}"#);
    let Ok(spec) = VisSpec::from_json(&json) else {
        panic!("spec {style}")
    };
    let window = Range64 {
        lo: 0.0,
        hi: 9_000.0,
    };
    Viewport {
        id: 0,
        frame_id: None,
        css: dash_scene::Size64 { w: 600.0, h: 240.0 },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(window, &spec)),
        spec,
        data: Some(Arc::new(chunk(t, values))),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    }
}

fn kinds(v: &Viewport) -> Vec<&'static str> {
    build_frame(v)
        .list
        .items
        .iter()
        .map(|i| match i {
            dash_marks::MarkItem::Guides { .. } => "Guides",
            dash_marks::MarkItem::Fill { .. } => "Fill",
            dash_marks::MarkItem::Marks { .. } => "Marks",
            dash_marks::MarkItem::Sweep => "Sweep",
            dash_marks::MarkItem::Line { .. } => "Line",
            dash_marks::MarkItem::Overlay { .. } => "Overlay",
            dash_marks::MarkItem::Text { .. } => "Text",
            dash_marks::MarkItem::Planes { .. } => "Planes",
        })
        .collect()
}

const T10: [f64; 10] = [
    0.0, 1000.0, 2000.0, 3000.0, 4000.0, 5000.0, 6000.0, 7000.0, 8000.0, 9000.0,
];

#[test]
fn a_step_or_smooth_line_draws_its_strokes_as_segments() {
    let zig = [0.0, 10.0, 0.0, 10.0, 0.0, 10.0, 0.0, 10.0, 0.0, 10.0];
    for style in [
        r#"{"fill":"auto","stack":null,"interpolation":"stepAfter"}"#,
        r#"{"fill":"auto","stack":null,"interpolation":"smooth"}"#,
    ] {
        let v = viewport(style, &T10, &zig);
        assert_eq!(kinds(&v), ["Guides", "Marks", "Text"], "{style}");
        let built = build_frame(&v);
        let Some(dash_marks::MarkItem::Marks { series, shapes, .. }) = built.list.items.get(1)
        else {
            panic!("no marks")
        };
        assert_eq!(*series, 1);
        assert!(shapes.len() >= 18, "{style}: {}", shapes.len());
        assert!(
            shapes
                .iter()
                .all(|s| matches!(s, OverlayShape::Segment { .. }))
        );
    }
    // A stepped fill: its band, then the strokes.
    let v = viewport(
        r#"{"fill":{"opacity":40,"gradient":"none"},"stack":null,"interpolation":"stepAfter"}"#,
        &T10,
        &zig,
    );
    assert_eq!(kinds(&v), ["Guides", "Fill", "Marks", "Text"]);
}

#[test]
fn connect_and_break_above_change_the_drawn_chunk() {
    let n = f64::NAN;
    let hole = [1.0, 2.0, n, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let v = viewport(
        r#"{"fill":"auto","stack":null,"nulls":{"mode":"connect","belowMs":null}}"#,
        &T10,
        &hole,
    );
    assert_eq!(kinds(&v), ["Guides", "Line", "Text"]);
    let Some(pick) = build_frame(&v).pick else {
        panic!("no pick")
    };
    assert_eq!(pick.chunk.values.len(), 9, "the NaN run is bridged");
    let t = [0.0, 1000.0, 2000.0, 6000.0, 7000.0];
    let v = viewport(
        r#"{"fill":"auto","stack":null,"gapAboveMs":2000}"#,
        &t,
        &[1.0, 2.0, 3.0, 4.0, 5.0],
    );
    let Some(pick) = build_frame(&v).pick else {
        panic!("no pick")
    };
    assert_eq!(pick.chunk.values.len(), 6, "a NaN breaks the long join");
    assert!(pick.chunk.values[3].is_nan());
}

#[test]
fn zero_draws_0_and_hovers_no_value() {
    let n = f64::NAN;
    let hole = [1.0, 2.0, n, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let v = viewport(
        r#"{"fill":"auto","stack":null,"nulls":{"mode":"zero"}}"#,
        &T10,
        &hole,
    );
    let built = build_frame(&v);
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    assert_eq!(s.min, Some(0.0));
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    let p = s.plot;
    let Some(h) = hover_at(
        &pick,
        HoverAt::Pointer {
            x: p.x + p.width * 2.0 / 9.0,
            y: p.y,
        },
    ) else {
        panic!("no hover")
    };
    assert_eq!(h.rows.len(), 1);
    assert!(h.rows[0].value.is_nan(), "{:?}", h.rows[0]);
    assert_eq!(h.rows[0].drawn, Some(0.0));
}

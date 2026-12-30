//! unit:style-geometry and unit:engine-fixtures (#406; T27 §10 S3 and S7, T27-010): the Rust draw
//! styles (`dash_scene::draw_style`) equal the client's (`vis/drawStyle.ts`) on
//! `engine/fixtures/style-draw.json`, f64 equal by bits; the spec's draw members parse; and a
//! styled line builds its shapes in place of the plain line (dash, dot, bars, points only), a
//! solid line its points over it at its width, and negative-Y draws −v with v in the hover.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use std::sync::Arc;

use dash_marks::desc::OverlayShape;
use dash_scene::draw_style::{
    BarAlign, BarStyle, Dash, DrawStyle, PointsMode, auto_points_shown, bar_rects, dash_runs,
    dot_centres, lone_centres, series_path, shows_points,
};
use dash_scene::hover::{HoverAt, hover_at};
use dash_scene::{
    Band, Camera, PlotCamera, PlotRect, Range64, Theme, Viewport, VisSpec, build_frame,
};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};
use serde_json::Value;

fn same(a: f64, b: f64, what: &str) {
    assert!(fixture::same(a, b), "{what}: {a:?} vs {b:?}");
}

fn pts(v: &Value) -> Vec<[f64; 2]> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|p| [fixture::num(&p[0]), fixture::num(&p[1])])
        .collect()
}

fn same_pts(a: &[[f64; 2]], b: &[[f64; 2]], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: length");
    for (k, (x, y)) in a.iter().zip(b).enumerate() {
        same(x[0], y[0], &format!("{what}[{k}].x"));
        same(x[1], y[1], &format!("{what}[{k}].y"));
    }
}

fn polylines(v: &Value) -> Vec<Vec<[f64; 2]>> {
    v.as_array().into_iter().flatten().map(pts).collect()
}

fn same_lines(a: &[Vec<[f64; 2]>], b: &[Vec<[f64; 2]>], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: count");
    for (k, (x, y)) in a.iter().zip(b).enumerate() {
        same_pts(x, y, &format!("{what} {k}"));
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

#[test]
fn paths_dashes_dots_and_points_equal_the_fixture() {
    let rows = fixture::load("style-draw.json");
    let paths: Vec<_> = rows.iter().filter(|r| !r["pieces"].is_null()).collect();
    assert!(
        paths.len() >= 10,
        "style-draw.json: {} path rows",
        paths.len()
    );
    for r in paths {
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
        same_pts(&p.points, &pts(&r["points"]), &format!("{name} points"));
        assert_eq!(
            p.count as u64,
            r["count"].as_u64().unwrap_or(u64::MAX),
            "{name}"
        );
        same(
            p.span_px,
            fixture::num(&r["spanPx"]),
            &format!("{name} spanPx"),
        );
        let dash = fixture::nums(&r["dash"]);
        same_lines(
            &dash_runs(&p.pieces, dash[0], dash[1]),
            &polylines(&r["runs"]),
            &format!("{name} runs"),
        );
        same_pts(
            &dot_centres(&p.pieces, 2.0),
            &pts(&r["dots"]),
            &format!("{name} dots"),
        );
        same_pts(
            &lone_centres(&p.pieces),
            &pts(&r["lone"]),
            &format!("{name} lone"),
        );
        let auto = r["autoPoints"].as_bool().unwrap_or(false);
        assert_eq!(
            shows_points(PointsMode::Auto, &p, 5.0),
            auto,
            "{name} autoPoints"
        );
        // The allocation-free check decides the same.
        assert_eq!(
            auto_points_shown(
                t.len(),
                |k| t[k],
                &v,
                window_of(&r["window"]),
                &plot_of(&r["plot"]),
                5.0
            ),
            auto,
            "{name} auto_points_shown"
        );
    }
}

#[test]
fn bars_equal_the_fixture() {
    let rows = fixture::load("style-draw.json");
    let bars: Vec<_> = rows.iter().filter(|r| !r["rects"].is_null()).collect();
    assert!(bars.len() >= 9, "style-draw.json: {} bar rows", bars.len());
    for r in bars {
        let name = r["case"].as_str().unwrap_or_default();
        let (t, v) = (fixture::nums(&r["t"]), fixture::nums(&r["v"]));
        let base = (!r["base"].is_null()).then(|| fixture::nums(&r["base"]));
        let align = match r["bar"]["align"].as_str() {
            Some("before") => BarAlign::Before,
            Some("after") => BarAlign::After,
            _ => BarAlign::Centre,
        };
        let bar = BarStyle {
            width: fixture::num(&r["bar"]["width"]),
            align,
        };
        let got = bar_rects(
            &t,
            &v,
            base.as_deref(),
            window_of(&r["window"]),
            &plot_of(&r["plot"]),
            domain_of(&r["domain"]),
            bar,
        );
        let want = r["rects"].as_array().cloned().unwrap_or_default();
        assert_eq!(got.len(), want.len(), "{name}: count");
        for (k, (g, w)) in got.iter().zip(&want).enumerate() {
            same(g.x, fixture::num(&w["x"]), &format!("{name}[{k}].x"));
            same(g.y, fixture::num(&w["y"]), &format!("{name}[{k}].y"));
            same(g.w, fixture::num(&w["w"]), &format!("{name}[{k}].w"));
            same(g.h, fixture::num(&w["h"]), &format!("{name}[{k}].h"));
        }
    }
}

#[test]
fn spec_draw_members_parse() {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":null,"draw":"bars","width":2.5,"dash":[6,3],"points":"always","pointSize":6,"negateY":true,"bar":{"width":0.6,"align":"after"}}}"#;
    let Ok(VisSpec::Line(s)) = VisSpec::from_json(json) else {
        panic!("no line spec")
    };
    let st = &s.style;
    assert_eq!(st.draw, DrawStyle::Bars);
    assert_eq!(st.width, Some(2.5));
    assert_eq!(st.dash, Dash::Dash { on: 6.0, off: 3.0 });
    assert_eq!(st.points, PointsMode::Always);
    assert_eq!(st.point_size, Some(6.0));
    assert!(st.negate_y);
    assert_eq!(
        st.bar,
        BarStyle {
            width: 0.6,
            align: BarAlign::After
        }
    );
    let Ok(VisSpec::Line(s)) = VisSpec::from_json(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":null,"dash":"dot"}}"#,
    ) else {
        panic!("no line spec")
    };
    assert_eq!(s.style.dash, Dash::Dot);
    let Ok(VisSpec::Line(s)) =
        VisSpec::from_json(r#"{"kind":"line","title":"T","unit":{"kind":"none"}}"#)
    else {
        panic!("no line spec")
    };
    // Absent: today's picture.
    assert_eq!(s.style.draw, DrawStyle::Line);
    assert_eq!(s.style.dash, Dash::Solid);
    assert_eq!(s.style.points, PointsMode::Never);
    assert!(!s.style.negate_y);
}

/// One series of `n` samples over [0, 59 000] ms at 5.
fn one(n: u32) -> dash_wire::Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(11));
    let t: Vec<f64> = (0..n)
        .map(|k| f64::from(k) * 59_000.0 / f64::from(n - 1))
        .collect();
    let meta = SeriesMeta {
        key_hash: 1,
        labels: Arc::from([("s".to_owned(), "1".to_owned())]),
    };
    assert!(b.push_series(meta, Some(&t), &vec![5.0; t.len()]).is_ok());
    b.finish()
}

fn viewport(style: &str, n: u32) -> Viewport {
    let json = format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{style}}}"#);
    let Ok(spec) = VisSpec::from_json(&json) else {
        panic!("spec {style}")
    };
    let window = Range64 {
        lo: 0.0,
        hi: 59_000.0,
    };
    Viewport {
        id: 0,
        frame_id: None,
        css: dash_scene::Size64 { w: 600.0, h: 240.0 },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(window, &spec)),
        spec,
        data: Some(Arc::new(one(n))),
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

fn marks(v: &Viewport) -> (u32, Vec<OverlayShape>) {
    build_frame(v)
        .list
        .items
        .into_iter()
        .find_map(|i| match i {
            dash_marks::MarkItem::Marks { series, shapes, .. } => Some((series, shapes.to_vec())),
            _ => None,
        })
        .unwrap_or_default()
}

#[test]
fn a_dash_replaces_the_line_with_segments() {
    let v = viewport(r#"{"fill":"auto","stack":null,"dash":[8,4]}"#, 10);
    assert_eq!(kinds(&v), ["Guides", "Marks", "Text"]);
    let (series, shapes) = marks(&v);
    assert_eq!(series, 1);
    assert!(shapes.len() > 20, "{}", shapes.len());
    assert!(shapes.iter().all(|s| matches!(
        s,
        OverlayShape::Segment { half_w_css, .. } if (*half_w_css - 0.75).abs() < 1e-6
    )));
}

#[test]
fn a_solid_line_strokes_at_its_width_with_its_points_over_it() {
    let v = viewport(
        r#"{"fill":"auto","stack":null,"width":3,"points":"auto"}"#,
        10,
    );
    assert_eq!(kinds(&v), ["Guides", "Line", "Marks", "Text"]);
    let built = build_frame(&v);
    let Some(dash_marks::MarkItem::Line { width_css, .. }) = built.list.items.get(1) else {
        panic!("no line")
    };
    assert_eq!(*width_css, 3.0);
    let (series, shapes) = marks(&v);
    assert_eq!(series, 0, "the points stand for no line");
    assert_eq!(shapes.len(), 10);
    // Dense: auto draws no points, and no empty item.
    let dense = viewport(r#"{"fill":"auto","stack":null,"points":"auto"}"#, 400);
    assert_eq!(kinds(&dense), ["Guides", "Line", "Text"]);
}

#[test]
fn bars_points_dots_and_no_stroke() {
    let bars = viewport(
        r#"{"fill":{"opacity":50,"gradient":"none"},"stack":null,"draw":"bars"}"#,
        10,
    );
    assert_eq!(
        kinds(&bars),
        ["Guides", "Marks", "Text"],
        "no band fill under bars"
    );
    let (_, shapes) = marks(&bars);
    assert_eq!(shapes.len(), 10);
    assert!(shapes.iter().all(|s| matches!(
        s,
        OverlayShape::Rect { colour, .. } if colour.0[3] == 128
    )));
    let points = viewport(r#"{"fill":"auto","stack":null,"draw":"points"}"#, 10);
    let (_, shapes) = marks(&points);
    assert_eq!(shapes.len(), 10);
    assert!(
        shapes
            .iter()
            .all(|s| matches!(s, OverlayShape::Disc { r_css, .. } if *r_css == 2.5))
    );
    let dots = viewport(r#"{"fill":"auto","stack":null,"dash":"dot","width":2}"#, 10);
    let (_, shapes) = marks(&dots);
    assert!(shapes.len() > 50);
    let none = viewport(r#"{"fill":"auto","stack":null,"width":0}"#, 10);
    assert_eq!(kinds(&none), ["Guides", "Marks", "Text"]);
    assert!(marks(&none).1.is_empty());
}

/// #883: a line at the top or the bottom of its axis is drawn whole; bars end at the plot, and an axis
/// that a pin fixes cuts everything there.
#[test]
fn marks_at_the_edge_of_the_axis_are_whole() {
    let room = |v: &Viewport| -> (f32, f32) {
        let built = build_frame(v);
        let Some(plot) = built.pick.as_ref().map(|p| p.axis.plot) else {
            panic!("no pick")
        };
        let clip = built.list.items.iter().find_map(|i| match i {
            dash_marks::MarkItem::Marks { clip, .. } => Some(*clip),
            _ => None,
        });
        let Some(clip) = clip else { panic!("no marks") };
        let bottom = (plot.y + plot.height) as f32;
        (plot.y as f32 - clip[1], clip[1] + clip[3] - bottom)
    };
    for style in [
        r#"{"fill":"auto","stack":null,"width":4,"dash":[8,4]}"#,
        r#"{"fill":"auto","stack":null,"width":4,"dash":"dot"}"#,
        r#"{"fill":"auto","stack":null,"width":4,"interpolation":"stepAfter"}"#,
        r#"{"fill":"auto","stack":null,"width":4,"interpolation":"smooth"}"#,
        r#"{"fill":"auto","stack":null,"width":4,"points":"always","pointSize":8}"#,
    ] {
        let mut v = viewport(style, 10);
        let (above, below) = room(&v);
        assert!(above >= 4.0 && below >= 4.0, "{style}: {above}, {below}");
        if let Camera::Plot2D(c) = &mut v.camera {
            c.y = dash_scene::YRange::Manual(Range64 { lo: 0.0, hi: 5.0 });
        }
        let (above, below) = room(&v);
        assert!(above.abs() < 1e-3 && below.abs() < 1e-3, "{style}: pinned");
    }
    let (above, below) = room(&viewport(
        r#"{"fill":"auto","stack":null,"draw":"bars"}"#,
        10,
    ));
    assert!(above.abs() < 1e-3 && below.abs() < 1e-3, "bars");
}

#[test]
fn negative_y_draws_minus_v_and_hovers_v() {
    let v = viewport(r#"{"fill":"auto","stack":null,"negateY":true}"#, 10);
    let built = build_frame(&v);
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    assert_eq!(s.max, Some(-5.0));
    // The axis keeps 0 at its top: the picture hangs from 0.
    assert_eq!(s.value_axis.map(|a| a.max), Some(0.0));
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    let p = s.plot;
    let Some(h) = hover_at(
        &pick,
        HoverAt::Pointer {
            x: p.x + p.width / 2.0,
            y: p.y,
        },
    ) else {
        panic!("no hover")
    };
    let values: Vec<(f64, Option<f64>)> = h.rows.iter().map(|r| (r.value, r.drawn)).collect();
    assert_eq!(values, [(5.0, Some(-5.0))]);
}

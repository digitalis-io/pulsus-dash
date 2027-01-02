//! unit:style-geometry and unit:engine-fixtures (#405; T27 §10 S2 and S7, T27-010): the Rust
//! stacks, band polygons, scheme pieces and hue turns (`dash_scene::style`) equal the client's
//! (`vis/style.ts`, `canvas2d/fill.ts`) on `engine/fixtures/style-stack.json` and
//! `style-bands.json`, f64 equal by bits; the S2 cases by value; the spec's `style` parses; and a
//! stacked, filled line builds its fill before its strokes, on the stacked chunk, with raw hover
//! values.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use std::sync::Arc;

use dash_scene::hover::{HoverAt, hover_at};
use dash_scene::style::{
    Direction, Fill, FillValue, Gradient, StackMode, StackStyle, band_polygons, band_polygons_in,
    fill_floor, fill_paint, hue_shift, paint_triangles, scheme_pieces, stack_chunk, stack_series,
};
use dash_scene::{
    Band, Camera, PlotCamera, PlotRect, Range64, Theme, ThresholdLine, ThresholdState, Viewport,
    VisSpec, build_frame,
};
use dash_tokens::Rgba8;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};
use serde_json::Value;

/// The mode and group of a fixture series on its axis (`"axis": "right"`, absent: left).
fn stack_of(series: &Value) -> Option<(u8, StackStyle)> {
    let v = &series["stack"];
    let axis = u8::from(series["axis"] == "right");
    let mode = match v["mode"].as_str()? {
        "normal" => StackMode::Normal,
        "percent" => StackMode::Percent,
        "band" => StackMode::Band,
        _ => return None,
    };
    let group = v["group"].as_str().unwrap_or_default().to_owned();
    Some((axis, StackStyle { mode, group }))
}

fn same_all(a: &[f64], b: &[f64], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: length");
    for (k, (x, y)) in a.iter().zip(b).enumerate() {
        assert!(fixture::same(*x, *y), "{what}[{k}]: {x:?} vs {y:?}");
    }
}

#[test]
fn stacks_equal_the_fixture() {
    let rows = fixture::load("style-stack.json");
    assert!(rows.len() >= 10, "style-stack.json: {} rows", rows.len());
    for r in &rows {
        let name = r["case"].as_str().unwrap_or_default();
        let input: Vec<_> = r["series"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|s| {
                (
                    fixture::nums(&s["t"]),
                    fixture::nums(&s["v"]),
                    stack_of(s),
                    s["negate"] == true,
                )
            })
            .collect();
        let out = stack_series(&input);
        let want = r["out"].as_array().cloned().unwrap_or_default();
        assert_eq!(out.len(), want.len(), "{name}");
        for (k, (o, w)) in out.iter().zip(&want).enumerate() {
            same_all(&o.times, &fixture::nums(&w["t"]), &format!("{name} {k} t"));
            same_all(
                &o.top,
                &fixture::nums(&w["top"]),
                &format!("{name} {k} top"),
            );
            same_all(
                &o.raw,
                &fixture::nums(&w["raw"]),
                &format!("{name} {k} raw"),
            );
            match (&o.base, w["base"].is_null()) {
                (None, true) => {}
                (Some(b), false) => {
                    same_all(b, &fixture::nums(&w["base"]), &format!("{name} {k} base"));
                }
                _ => panic!("{name} {k}: base presence differs"),
            }
        }
    }
}

/// T27 §10 S2: the values themselves.
#[test]
fn stacks_s2() {
    let a = || {
        let (mode, group) = (StackMode::Normal, "A".into());
        Some((0, StackStyle { mode, group }))
    };
    let p = || {
        let (mode, group) = (StackMode::Percent, "A".into());
        Some((0, StackStyle { mode, group }))
    };
    let (mode, group) = (StackMode::Normal, "B".into());
    let b = Some((0, StackStyle { mode, group }));
    let t = vec![0.0, 1.0];
    let out = stack_series(&[
        (t.clone(), vec![1.0, 2.0], a(), false),
        (t.clone(), vec![10.0, 20.0], b, false),
        (t.clone(), vec![5.0, 5.0], a(), false),
    ]);
    assert_eq!(out[1].top, vec![10.0, 20.0], "group B apart");
    assert_eq!(out[2].top, vec![6.0, 7.0]);
    assert_eq!(out[2].base, Some(vec![1.0, 2.0]));
    // A missing sample adds 0; its own top is NaN.
    let out = stack_series(&[
        (vec![0.0, 2.0], vec![4.0, 6.0], a(), false),
        (vec![0.0, 1.0, 2.0], vec![2.0, 2.0, 2.0], a(), false),
    ]);
    assert_eq!(out[0].times, vec![0.0, 1.0, 2.0]);
    assert!(out[0].top[1].is_nan());
    assert_eq!(out[1].top, vec![6.0, 2.0, 8.0]);
    // Percent of 1 and 3 is 25 % and 75 %; a sum of 0 gives 0.
    let out = stack_series(&[
        (t.clone(), vec![1.0, 0.0], p(), false),
        (t.clone(), vec![3.0, 0.0], p(), false),
    ]);
    assert_eq!(out[0].top, vec![25.0, 0.0]);
    assert_eq!(out[1].top, vec![100.0, 0.0]);
    assert_eq!(out[1].raw, vec![3.0, 0.0]);
    // Negatives pile down from 0.
    let out = stack_series(&[
        (t.clone(), vec![5.0, -2.0], a(), false),
        (t.clone(), vec![-3.0, -4.0], a(), false),
    ]);
    assert_eq!(out[1].top, vec![-3.0, -6.0]);
    assert_eq!(out[1].base, Some(vec![0.0, -2.0]));
}

fn plot_of(v: &Value) -> PlotRect {
    PlotRect {
        x: fixture::num(&v["x"]),
        y: fixture::num(&v["y"]),
        width: fixture::num(&v["width"]),
        height: fixture::num(&v["height"]),
    }
}

fn domain_of(v: &Value) -> Range64 {
    Range64 {
        lo: fixture::num(&v["min"]),
        hi: fixture::num(&v["max"]),
    }
}

fn polys_of(v: &Value) -> Vec<Vec<[f64; 2]>> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|p| {
            p.as_array()
                .into_iter()
                .flatten()
                .map(|q| [fixture::num(&q[0]), fixture::num(&q[1])])
                .collect()
        })
        .collect()
}

fn same_polys(a: &[Vec<[f64; 2]>], b: &[Vec<[f64; 2]>], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: polygons");
    for (k, (p, q)) in a.iter().zip(b).enumerate() {
        assert_eq!(p.len(), q.len(), "{what} {k}: points");
        for (j, (u, v)) in p.iter().zip(q).enumerate() {
            assert!(
                fixture::same(u[0], v[0]) && fixture::same(u[1], v[1]),
                "{what} {k}.{j}: {u:?} vs {v:?}"
            );
        }
    }
}

fn state_of(v: &Value) -> Option<ThresholdState> {
    match v.as_str()? {
        "watch" => Some(ThresholdState::Watch),
        "degraded" => Some(ThresholdState::Degraded),
        "failing" => Some(ThresholdState::Failing),
        _ => None,
    }
}

fn hex(c: Rgba8) -> String {
    format!("#{:02X}{:02X}{:02X}", c.0[0], c.0[1], c.0[2])
}

fn rgba(h: &str) -> Rgba8 {
    let ch = |k: usize| u8::from_str_radix(&h[1 + 2 * k..3 + 2 * k], 16).unwrap_or(0);
    Rgba8([ch(0), ch(1), ch(2), 255])
}

#[test]
fn bands_equal_the_fixture() {
    let rows = fixture::load("style-bands.json");
    assert!(rows.len() >= 10, "style-bands.json: {} rows", rows.len());
    let mut seen = (0, 0, 0, 0);
    for r in &rows {
        let name = r["case"].as_str().unwrap_or_default();
        if name == "hue" {
            for turn in r["turns"].as_array().into_iter().flatten() {
                let c = turn["in"].as_str().unwrap_or_default();
                let deg = fixture::num(&turn["deg"]);
                let got = hex(hue_shift(rgba(c), deg));
                assert_eq!(
                    got,
                    turn["out"].as_str().unwrap_or_default(),
                    "hue {c} {deg}"
                );
            }
            seen.2 += 1;
            continue;
        }
        let plot = plot_of(&r["plot"]);
        let domain = domain_of(&r["domain"]);
        let want = polys_of(&r["polys"]);
        if name.starts_with("scheme-") {
            let lines: Vec<ThresholdLine> = r["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|l| ThresholdLine {
                    value: Some(fixture::num(&l["value"])),
                    state: state_of(&l["state"]).unwrap_or(ThresholdState::Watch),
                    label: String::new(),
                })
                .collect();
            let dir = if r["direction"].as_str() == Some("below") {
                Direction::Below
            } else {
                Direction::Above
            };
            let pieces = scheme_pieces(&want, &lines, dir, &plot, domain);
            let expected = r["pieces"].as_array().cloned().unwrap_or_default();
            assert_eq!(pieces.len(), expected.len(), "{name}: pieces");
            for (k, ((poly, state), e)) in pieces.iter().zip(&expected).enumerate() {
                same_polys(
                    std::slice::from_ref(poly),
                    &polys_of(&Value::Array(vec![e["poly"].clone()])),
                    &format!("{name} piece {k}"),
                );
                assert_eq!(*state, state_of(&e["state"]), "{name} piece {k} state");
            }
            seen.1 += 1;
            continue;
        }
        let w = Range64 {
            lo: fixture::num(&r["window"]["fromMs"]),
            hi: fixture::num(&r["window"]["toMs"]),
        };
        let base = (!r["base"].is_null()).then(|| fixture::nums(&r["base"]));
        let (t, top) = (fixture::nums(&r["t"]), fixture::nums(&r["top"]));
        let got = if let Some(linear) = r["linear"].as_bool() {
            // #888 (T27-003): where the fill of an unstacked series ends.
            let floor = fill_floor(&plot, domain, linear);
            let want = fixture::num(&r["floor"]);
            assert!(fixture::same(floor, want), "{name}: {floor} vs {want}");
            seen.3 += 1;
            let mode = dash_scene::interpolation::Interpolation::Linear;
            band_polygons_in(&t, &top, None, w, &plot, domain, mode, floor)
        } else {
            band_polygons(&t, &top, base.as_deref(), w, &plot, domain)
        };
        same_polys(&got, &want, name);
        seen.0 += 1;
    }
    assert!(
        seen.0 >= 8 && seen.1 == 2 && seen.2 == 1 && seen.3 == 6,
        "{seen:?}"
    );
}

/// #888 (T27-003): the paint of a fill that ends inside the plot is the same above and below that
/// row; with the plot's floor it runs from the top row, as before.
#[test]
fn the_paint_fades_towards_the_fills_floor() {
    let plot = PlotRect {
        x: 0.0,
        y: 0.0,
        width: 10.0,
        height: 100.0,
    };
    let fill = FillValue {
        opacity: 100.0,
        gradient: Gradient::Opacity,
    };
    let paint = fill_paint(fill, Rgba8([10, 20, 30, 255]), 1.0);
    let alpha = |y: f64, floor: f64| {
        let mut out = Vec::new();
        let poly = vec![[0.0, y], [1.0, y], [1.0, y + 1.0]];
        paint_triangles(&[poly], &paint, &plot, floor, &mut out);
        out[0].colour[3]
    };
    assert_eq!([0.0, 50.0, 100.0].map(|y| alpha(y, 100.0)), [1.0, 0.5, 0.0]);
    assert_eq!(
        [0.0, 15.0, 30.0, 45.0, 100.0].map(|y| (alpha(y, 30.0) * 1000.0).round()),
        [429.0, 214.0, 0.0, 214.0, 1000.0]
    );
    assert_eq!([0.0, 100.0].map(|y| alpha(y, 0.0)), [0.0, 1.0]);
}

#[test]
fn spec_style_parses() {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":40,"gradient":"hue"},"stack":{"mode":"percent","group":"B"}},"thresholdDirection":"below"}"#;
    let Ok(VisSpec::Line(s)) = VisSpec::from_json(json) else {
        panic!("no line spec")
    };
    assert_eq!(
        s.style.fill,
        Fill::Value(FillValue {
            opacity: 40.0,
            gradient: Gradient::Hue
        })
    );
    assert_eq!(
        s.style.stack,
        Some(StackStyle {
            mode: StackMode::Percent,
            group: "B".into()
        })
    );
    assert_eq!(s.threshold_direction, Direction::Below);
    for (fill, want) in [(r#""auto""#, Fill::Auto), ("null", Fill::None)] {
        let json = format!(
            r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{{"fill":{fill},"stack":null}}}}"#
        );
        let Ok(VisSpec::Line(s)) = VisSpec::from_json(&json) else {
            panic!("{fill}: no line spec")
        };
        assert_eq!(s.style.fill, want, "{fill}");
        assert_eq!(s.style.stack, None);
    }
    let Ok(VisSpec::Line(s)) =
        VisSpec::from_json(r#"{"kind":"line","title":"T","unit":{"kind":"none"}}"#)
    else {
        panic!("no line spec")
    };
    assert_eq!(s.style.fill, Fill::Auto, "absent = auto");
}

/// Two series on one grid of 60 samples over [0, 60 000] ms: 10 and 20.
fn two_series() -> dash_wire::Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(7));
    let t: Vec<f64> = (0..60).map(|k| f64::from(k) * 1000.0).collect();
    for (k, v) in [(1u64, 10.0), (2, 20.0)] {
        let meta = SeriesMeta {
            key_hash: k,
            labels: Arc::from([("s".to_owned(), k.to_string())]),
        };
        let pushed = b.push_series(meta, Some(&t), &vec![v; t.len()]);
        assert!(pushed.is_ok());
    }
    b.finish()
}

fn viewport(json: &str) -> Viewport {
    let Ok(spec) = VisSpec::from_json(json) else {
        panic!("spec")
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
        data: Some(Arc::new(two_series())),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    }
}

#[test]
fn a_stacked_fill_builds_before_its_strokes_with_raw_hover_values() {
    let v = viewport(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":50,"gradient":"none"},"stack":{"mode":"normal","group":"A"}}}"#,
    );
    let built = build_frame(&v);
    let kinds: Vec<&str> = built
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
        .collect();
    // The fill under the strokes; the axis labels (#69 Part 1) after them.
    assert_eq!(kinds, ["Guides", "Fill", "Line", "Text"]);
    let Some(dash_marks::MarkItem::Fill { vertices, .. }) = built.list.items.get(1) else {
        panic!("no fill")
    };
    assert!(!vertices.is_empty());
    for x in vertices.iter() {
        assert!(
            (x.colour[3] - 0.5).abs() < 0.003,
            "flat alpha 0.5: {:?}",
            x.colour
        );
    }
    let Some(dash_marks::MarkItem::Line { chunk, .. }) = built.list.items.get(2) else {
        panic!("no line")
    };
    // The line strokes the tops: 10, then 30.
    assert!(chunk.series_values(1).iter().all(|v| *v == 30.0));
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    assert_eq!(s.max, Some(30.0));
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
    assert_eq!(values, [(10.0, Some(10.0)), (20.0, Some(30.0))]);
}

#[test]
fn a_percent_stack_draws_on_a_percent_axis() {
    let v = viewport(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":{"mode":"percent","group":"A"}}}"#,
    );
    let built = build_frame(&v);
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    assert!(
        s.max.is_some_and(|m| (m - 100.0).abs() < 1e-9),
        "{:?}",
        s.max
    );
    let Some(axis) = s.value_axis else {
        panic!("no axis")
    };
    assert_eq!((axis.min, axis.max), (0.0, 100.0));
    // No styled fill with the auto fill; the line is drawn.
    assert!(
        !built
            .list
            .items
            .iter()
            .any(|i| matches!(i, dash_marks::MarkItem::Fill { .. }))
    );
}

#[test]
fn stack_chunk_keeps_every_series_and_the_raw_values() {
    let c = two_series();
    let st = dash_scene::style::LineStyle {
        fill: Fill::Auto,
        stack: Some(StackStyle {
            mode: StackMode::Normal,
            group: "A".into(),
        }),
        ..Default::default()
    };
    let Some(s) = stack_chunk(&c, 1, &st, ChunkId(9)) else {
        panic!("no stack")
    };
    assert_eq!(s.chunk.series.len(), 2);
    assert_eq!(s.chunk.id, ChunkId(9));
    assert_eq!(s.source, ChunkId(7));
    // Only the first series is shown and stacked: the second is drawn as it is.
    assert!(s.bases[0].is_some() && s.bases[1].is_none());
    assert!(s.chunk.series_values(1).iter().all(|v| *v == 20.0));
    assert_eq!(s.raw.len(), s.chunk.values.len());
    let none = dash_scene::style::LineStyle::default();
    assert!(stack_chunk(&c, 2, &none, ChunkId(9)).is_none());
}

/// The bands a built Line item carries: each band's bottom row and colour.
fn line_bands(json: &str) -> (Vec<dash_marks::LineBand>, PlotRect, Range64) {
    let built = build_frame(&viewport(json));
    let Some(dash_marks::MarkItem::Line { bands, .. }) = built
        .list
        .items
        .iter()
        .find(|i| matches!(i, dash_marks::MarkItem::Line { .. }))
    else {
        panic!("no line")
    };
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    let Some(a) = s.value_axis else {
        panic!("no value axis")
    };
    (
        bands.clone(),
        s.plot,
        Range64 {
            lo: a.min,
            hi: a.max,
        },
    )
}

#[test]
fn a_scheme_fill_strokes_each_threshold_band_in_its_state_colour() {
    let (bands, plot, domain) = line_bands(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":30,"gradient":"scheme"},"stack":null},"thresholds":[{"value":12,"state":"watch","label":""},{"value":18,"state":"failing","label":""}]}"#,
    );
    let row =
        |v: f64| (plot.y + (1.0 - (v - domain.lo) / (domain.hi - domain.lo)) * plot.height) as f32;
    let colour = |r: dash_tokens::ColourRole| Some(dash_tokens::colour(Theme::Dark, r).to_f32());
    assert_eq!(bands.len(), 3, "{bands:?}");
    // Top to bottom: failing down to the 18 row, watch down to the 12 row, then the series colour.
    assert!((bands[0].y1_css - row(18.0)).abs() < 1e-3, "{bands:?}");
    assert_eq!(bands[0].colour, colour(dash_tokens::ColourRole::Failing));
    assert!((bands[1].y1_css - row(12.0)).abs() < 1e-3, "{bands:?}");
    assert_eq!(bands[1].colour, colour(dash_tokens::ColourRole::Watch));
    assert_eq!(bands[2].colour, None);
}

#[test]
fn a_fill_without_scheme_strokes_in_the_series_colours() {
    let (bands, _, _) = line_bands(
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":30,"gradient":"none"},"stack":null},"thresholds":[{"value":12,"state":"watch","label":""}]}"#,
    );
    assert!(bands.is_empty());
}

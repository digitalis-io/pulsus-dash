//! unit:lane-forms (#410; T27 §4.3, T27-011): the line style's 3D forms per lane. Each lane draws
//! the 2D picture's own curve: its smooth or step joins, width 0 none, as the samples of the lane's
//! Line item, so the shapes the lane draws are the 2D marks' shapes; a dash or dots ride on the
//! Line item as its on-screen pattern (cut by the renderer, never enumerated here, however far
//! apart the samples). Each lane's styled fill is the 2D fill's triangles of its series (the floor
//! or the stack base to the line, the gradient vertical), in its lane, in the 2D order, before its
//! strokes, with the 2D selection's dimming and its distance from the line either way; a single
//! series' comparison layers get theirs. The 3D lanes take ADR-0036's area exactly when 2D does.
//! The pick hits the drawn curve and reads the data.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::{MarkItem, OverlayShape};
use dash_scene::draw_style::{Parts, StyledSeries, style_shapes};
use dash_scene::lane_forms::{LaneFrame, butt_ends, line_dash, stroke_chunk, stroke_lanes};
use dash_scene::style::{LineStyle, Pt};
use dash_scene::{
    Band, Camera, OrbitCamera, PlotCamera, PlotRect, Range64, Size64, Theme, ViewInputs, Viewport,
    VisSpec, build_frame,
};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const STEP_MS: f64 = 30_000.0;
const SAMPLES: usize = 40;

/// `n` series of 40 samples 30 s apart: a wave each, series 0 with a two-sample gap.
fn waves(n: usize) -> Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(410));
    let ts: Vec<f64> = (0..SAMPLES).map(|k| T0 + STEP_MS * k as f64).collect();
    for s in 0..n {
        let vs: Vec<f64> = (0..SAMPLES)
            .map(|k| {
                if s == 0 && (17..19).contains(&k) {
                    f64::NAN
                } else {
                    50.0 + 30.0 * ((k as f64) / 4.0 + s as f64).sin() + 4.0 * s as f64
                }
            })
            .collect();
        let meta = SeriesMeta {
            key_hash: 0x4100 + s as u64,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    b.finish()
}

fn window() -> Range64 {
    Range64 {
        lo: T0,
        hi: T0 + STEP_MS * (SAMPLES - 1) as f64,
    }
}

fn frame() -> LaneFrame {
    LaneFrame {
        window: window(),
        plot: PlotRect {
            x: 40.5,
            y: 8.0,
            width: 600.4,
            height: 200.0,
        },
        domain: Range64 { lo: 0.0, hi: 100.0 },
        floor: 208.0,
    }
}

fn style(json: &str) -> LineStyle {
    match serde_json::from_str(json) {
        Ok(s) => s,
        Err(e) => panic!("{json}: {e}"),
    }
}

/// What a Line item or the 2D marks draw of one series: polylines (round-capped in a lane) and
/// dots (centre, radius), CSS px.
#[derive(Debug, Default)]
struct Drawn {
    runs: Vec<Vec<Pt>>,
    dots: Vec<(Pt, f64)>,
}

fn near(p: Pt, q: Pt) -> bool {
    (p[0] - q[0]).abs() < 1e-3 && (p[1] - q[1]).abs() < 1e-3
}

/// `run` without repeated vertices.
fn dedup(run: Vec<Pt>) -> Vec<Pt> {
    let mut out: Vec<Pt> = Vec::new();
    for p in run {
        if out.last().is_none_or(|q| !near(*q, p)) {
            out.push(p);
        }
    }
    out
}

/// What a Line item draws of `vs` at `ts` (a lone sample: a dot of the full width; a run of a
/// repeated sample: a dot of half the width), in CSS px of the column space.
fn lane_drawn(ts: &[f64], vs: &[f64], f: &LaneFrame, width: f64) -> Drawn {
    let n = f.plot.width.floor();
    let span = f.window.hi - f.window.lo;
    let x = |t: f64| f.plot.x + (t - f.window.lo) / span * n;
    let y = |v: f64| dash_scales::tick_y(v, f.domain.lo, f.domain.hi, f.plot.y, f.plot.height);
    let mut out = Drawn::default();
    let mut run: Vec<Pt> = Vec::new();
    let flush = |run: &mut Vec<Pt>, out: &mut Drawn| {
        let d = dedup(std::mem::take(run));
        match d.len() {
            0 => {}
            1 => out.dots.push((d[0], width / 2.0)),
            _ => out.runs.push(d),
        }
    };
    let mut lone = Vec::new();
    for (t, v) in ts.iter().zip(vs) {
        if v.is_finite() {
            run.push([x(*t), y(*v)]);
        } else {
            if run.len() == 1 {
                lone.push(run[0]);
                run.clear();
            }
            flush(&mut run, &mut out);
        }
    }
    if run.len() == 1 {
        lone.push(run[0]);
        run.clear();
    }
    flush(&mut run, &mut out);
    out.dots.extend(lone.into_iter().map(|p| (p, width)));
    out
}

/// The 2D marks of series `s` of `c` under `st`: their segments chained into runs (butt ends at a
/// run's ends, round joins inside) and their discs.
fn drawn_2d(c: &Chunk, s: usize, st: &LineStyle, f: &LaneFrame) -> Drawn {
    let n = (c.offsets[s + 1] - c.offsets[s]) as usize;
    let ts: Vec<f64> = (0..n).map(|k| c.t_ms(s, k)).collect();
    let mut shapes = Vec::new();
    style_shapes(
        &mut shapes,
        &StyledSeries {
            ts: &ts,
            vs: c.series_values(s),
            base: None,
            colour: dash_tokens::Rgba8([255, 0, 0, 255]),
            alpha: 1.0,
        },
        st,
        f.window,
        &f.plot,
        f.domain,
        Parts {
            strokes: true,
            points: false,
        },
    );
    let p = |q: [f32; 2]| [f64::from(q[0]), f64::from(q[1])];
    let mut out = Drawn::default();
    let mut run: Vec<Pt> = Vec::new();
    for sh in &shapes {
        match *sh {
            OverlayShape::Segment { a, b, round, .. } => {
                if !round[0] {
                    run = vec![p(a)];
                }
                run.push(p(b));
                if !round[1] {
                    out.runs.push(std::mem::take(&mut run));
                }
            }
            OverlayShape::Disc { centre, r_css, .. } => {
                out.dots.push((p(centre), f64::from(r_css)))
            }
            OverlayShape::Rect { .. } => {}
        }
    }
    out
}

fn sort_dots(d: &mut [(Pt, f64)]) {
    d.sort_by(|a, b| a.0[0].total_cmp(&b.0[0]).then(a.0[1].total_cmp(&b.0[1])));
}

/// The lane draws the 2D marks: each 2D run (butt-ended) as a polyline shortened by half the
/// width at each end (its round caps reach the butt ends; a run that short: a dot), each 2D dot
/// as a dot of the same radius, and nothing else.
fn same_drawn(lane: Drawn, d2: Drawn, width: f64, trim: bool, what: &str) {
    let mut want = Drawn {
        runs: Vec::new(),
        dots: d2.dots,
    };
    for r in d2.runs {
        let t = dedup(if trim { butt_ends(&r, width / 2.0) } else { r });
        if t.len() == 1 {
            want.dots.push((t[0], width / 2.0));
        } else {
            want.runs.push(t);
        }
    }
    assert_eq!(lane.runs.len(), want.runs.len(), "{what}: run count");
    for (x, y) in lane.runs.iter().zip(&want.runs) {
        assert_eq!(x.len(), y.len(), "{what}: run {x:?} vs {y:?}");
        assert!(
            x.iter().zip(y).all(|(a, b)| near(*a, *b)),
            "{what}: run {x:?} vs {y:?}"
        );
    }
    let (mut l, mut w) = (lane.dots, want.dots);
    sort_dots(&mut l);
    sort_dots(&mut w);
    assert_eq!(l.len(), w.len(), "{what}: dot count {l:?} vs {w:?}");
    for (x, y) in l.iter().zip(&w) {
        assert!(
            near(x.0, y.0) && (x.1 - y.1).abs() < 1e-6,
            "{what}: dot {x:?} vs {y:?}"
        );
    }
}

#[test]
fn butt_ends_shorten_a_run_by_half_the_width() {
    let run = [[0.0, 0.0], [10.0, 0.0], [10.0, 10.0]];
    assert_eq!(
        butt_ends(&run, 1.0),
        vec![[1.0, 0.0], [10.0, 0.0], [10.0, 9.0]]
    );
    assert_eq!(
        butt_ends(&[[0.0, 0.0], [1.5, 0.0]], 1.0),
        vec![[0.75, 0.0]; 2]
    );
    assert_eq!(
        butt_ends(&[[0.0, 0.0], [4.0, 0.0]], 0.0),
        vec![[0.0, 0.0], [4.0, 0.0]]
    );
}

#[test]
fn each_lane_draws_the_2d_curve_of_its_style() {
    let c = waves(3);
    let f = frame();
    for json in [
        r#"{"interpolation":"smooth"}"#,
        r#"{"interpolation":"stepBefore"}"#,
        r#"{"interpolation":"stepAfter","width":2}"#,
        r#"{"dash":[8,4],"interpolation":"smooth","width":3}"#,
        r#"{"dash":"dot","width":2,"interpolation":"stepAfter"}"#,
    ] {
        let st = style(json);
        let Some(lane) = stroke_chunk(&c, 3, &st, &f, 1) else {
            panic!("{json}: no lane chunk")
        };
        assert_eq!(lane.series.len(), 3, "{json}");
        assert_ne!(lane.id, c.id, "{json}: its own id");
        let width = dash_scene::draw_style::width_of(&st);
        // A pattern is cut on screen by the renderer: the lane is the solid path, untrimmed.
        let patterned = line_dash(&st).is_some();
        let solid = LineStyle {
            dash: dash_scene::draw_style::Dash::Solid,
            ..st.clone()
        };
        for s in 0..3 {
            assert_eq!(
                lane.series[s], c.series[s],
                "{json}: series {s} keeps its meta"
            );
            let n = (lane.offsets[s + 1] - lane.offsets[s]) as usize;
            let ts: Vec<f64> = (0..n).map(|k| lane.t_ms(s, k)).collect();
            assert!(ts.windows(2).all(|w| w[1] > w[0]), "{json}: times increase");
            let drawn = lane_drawn(&ts, lane.series_values(s), &f, width);
            same_drawn(
                drawn,
                drawn_2d(&c, s, &solid, &f),
                width,
                !patterned,
                &format!("{json} series {s}"),
            );
        }
    }
}

#[test]
fn a_dash_or_dots_are_the_line_items_pattern() {
    let c = waves(2);
    let f = frame();
    for (json, want) in [
        (
            r#"{"dash":[8,4],"width":10}"#,
            Some(dash_marks::LineDash::Dash {
                on_css: 8.0,
                off_css: 4.0,
            }),
        ),
        (
            r#"{"dash":"dot","width":2}"#,
            Some(dash_marks::LineDash::Dot { period_css: 7.0 }),
        ),
        (r#"{"width":2}"#, None),
        (r#"{"dash":[8,4],"draw":"bars"}"#, None),
    ] {
        let st = style(json);
        assert_eq!(line_dash(&st), want, "{json}");
        if want.is_some() {
            // The lane draws its path's pieces, cut at the window (#410 r2).
            assert!(stroke_chunk(&c, 2, &st, &f, 1).is_some(), "{json}");
        }
    }
    // The 3D build's Line item carries it.
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"dash":[6,3]}}"#;
    let built = build_frame(&viewport(json, 3, true));
    let dashes: Vec<_> = built
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line {
                dash, dash_start, ..
            } => Some((*dash, dash_start.as_ref().map(|s| s.len()))),
            _ => None,
        })
        .collect();
    assert_eq!(
        dashes,
        vec![(
            Some(dash_marks::LineDash::Dash {
                on_css: 6.0,
                off_css: 3.0
            }),
            Some(3)
        )]
    );
}

#[test]
fn a_narrow_window_between_far_samples_draws_its_crossing_segment() {
    // Two samples a day apart, a one-minute window between them (#410 r1 finding 8, r2 finding
    // 1): the lane draws the segment crossing the window, cut at its edges, from a handful of
    // samples, its pattern's phase at the window's start that of the hidden part (arithmetic).
    let mut b = ChunkBuilder::explicit(ChunkId(4108));
    let meta = SeriesMeta {
        key_hash: 1,
        labels: vec![("pod".into(), "a".into())].into(),
    };
    let day = 86_400_000.0;
    if let Err(e) = b.push_series(meta, Some(&[T0 - day, T0 + day]), &[0.0, 100.0]) {
        panic!("{e}");
    }
    let c = b.finish();
    let f = LaneFrame {
        window: Range64 {
            lo: T0,
            hi: T0 + 60_000.0,
        },
        ..frame()
    };
    for (json, period) in [
        (r#"{"dash":[1,2],"width":10}"#, 3.0),
        (r#"{"dash":"dot","width":1}"#, 4.0),
        (r#"{"dash":[1,1],"interpolation":"smooth"}"#, 2.0),
        (r#"{"dash":"dot","interpolation":"stepAfter"}"#, 0.0),
    ] {
        let Some((lane, starts)) = stroke_lanes(&c, 1, &style(json), &f, 1) else {
            panic!("{json}: no lane chunk")
        };
        let finite = lane.values.iter().filter(|v| v.is_finite()).count();
        assert!(
            lane.values.len() < 200,
            "{json}: {} samples",
            lane.values.len()
        );
        if period > 0.0 {
            // The crossing segment, cut at both edges: its two ends in the window.
            assert!(finite >= 2, "{json}: {finite} drawn samples");
            let (lo, hi) = (lane.t_ms(0, 0), lane.t_ms(0, lane.values.len() - 1));
            assert!(lo >= f.window.lo && hi <= f.window.hi, "{json}: {lo} {hi}");
            assert!(
                starts[0] >= 0.0 && f64::from(starts[0]) < period,
                "{json}: the start phase {}",
                starts[0]
            );
        }
    }
}

#[test]
fn a_plain_line_keeps_its_chunk_and_width_zero_draws_nothing() {
    let c = waves(2);
    let f = frame();
    assert!(stroke_chunk(&c, 2, &LineStyle::default(), &f, 1).is_none());
    assert!(stroke_chunk(&c, 2, &style(r#"{"width":4}"#), &f, 1).is_none());
    let Some(none) = stroke_chunk(&c, 2, &style(r#"{"width":0}"#), &f, 1) else {
        panic!("width 0: no lane chunk")
    };
    assert_eq!(none.series.len(), 2);
    assert!(
        none.values.iter().all(|v| v.is_nan()),
        "width 0 draws no stroke"
    );
    // The same inputs give the same id (the renderer's buffers are reused by a rebuild).
    let st = style(r#"{"interpolation":"smooth"}"#);
    let a = stroke_chunk(&c, 2, &st, &f, 1).map(|c| c.id);
    let b = stroke_chunk(&c, 2, &st, &f, 1).map(|c| c.id);
    assert!(a.is_some() && a == b, "{a:?} {b:?}");
}

fn viewport(json: &str, n: usize, three_d: bool) -> Viewport {
    let spec = match VisSpec::from_json(json) {
        Ok(s) => s,
        Err(e) => panic!("{json}: {e:?}"),
    };
    let plot_cam = PlotCamera::idle(window(), &spec);
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: Size64 { w: 960.0, h: 480.0 },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot_cam),
        spec,
        data: Some(Arc::new(waves(n))),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs::default(),
    };
    if three_d {
        let Some(stage) = build_frame(&v).stage else {
            panic!("no stage")
        };
        let a = stage.plot.width / stage.plot.height;
        v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam, a, stage.box_depth));
        v.view.p = 1.0;
    }
    v
}

#[test]
fn the_3d_lanes_draw_the_styled_chunk_and_the_hover_reads_the_data() {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"interpolation":"smooth","dash":[6,3]}}"#;
    let v = viewport(json, 3, true);
    let source = v.data.clone().map(|c| c.id);
    let built = build_frame(&v);
    let lines: Vec<&Arc<Chunk>> = built
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { chunk, .. } => Some(chunk),
            _ => None,
        })
        .collect();
    assert_eq!(lines.len(), 1);
    assert_ne!(Some(lines[0].id), source, "the lanes draw the styled curve");
    assert!(
        lines[0].values.len() > 3 * SAMPLES,
        "smooth joins and dashes add samples"
    );
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    assert_eq!(Some(pick.chunk.id), source, "the hover reads the data");
}

/// The Fill items of a build: their vertices and lanes.
fn fills(
    v: &Viewport,
) -> Vec<(
    Vec<dash_marks::FillVertex>,
    Option<dash_marks::LaneFill>,
    usize,
)> {
    build_frame(v)
        .list
        .items
        .iter()
        .enumerate()
        .filter_map(|(k, i)| match i {
            MarkItem::Fill {
                vertices, lanes, ..
            } => Some((vertices.to_vec(), lanes.clone(), k)),
            _ => None,
        })
        .collect()
}

#[test]
fn each_lane_fills_its_2d_band_before_its_strokes() {
    for style in [
        r#"{"fill":{"opacity":40,"gradient":"opacity"},"stack":{"mode":"normal","group":"A"}}"#,
        r#"{"fill":{"opacity":30,"gradient":"hue"},"interpolation":"smooth"}"#,
        r#"{"fill":{"opacity":25,"gradient":"none"},"interpolation":"stepAfter"}"#,
    ] {
        let json =
            format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{style}}}"#);
        let d2 = fills(&viewport(&json, 3, false));
        assert_eq!(d2.len(), 1, "{style}: one 2D fill");
        let v3 = viewport(&json, 3, true);
        let d3 = fills(&v3);
        assert_eq!(d3.len(), 1, "{style}: one 3D fill");
        let (verts, lanes, at) = &d3[0];
        let Some(lane_fill) = lanes else {
            panic!("{style}: the 3D fill has no lanes")
        };
        let runs = &lane_fill.runs;
        assert_eq!(lane_fill.below_css.len(), verts.len(), "{style}");
        // A vertex on the line's top edge is 0 below it, one on the floor or the base below it.
        assert!(
            lane_fill.below_css.iter().any(|b| *b < 0.01),
            "{style}: vertices on the line"
        );
        assert!(
            lane_fill.below_css.iter().all(|b| *b >= 0.0),
            "{style}: none above the line"
        );
        // One run per series, in the 2D fill's order, each on its series' lane.
        assert_eq!(
            runs.iter().map(|r| r.0).collect::<Vec<_>>(),
            vec![0, 1, 2],
            "{style}"
        );
        // Before the lanes' Line item, as the 2D fill is before its strokes.
        let built = build_frame(&v3);
        let first_line = built
            .list
            .items
            .iter()
            .position(|i| matches!(i, MarkItem::Line { .. }));
        assert!(
            first_line.is_some_and(|l| *at < l),
            "{style}: fill before strokes"
        );
        // The runs are the 2D fill's vertices, series by series.
        assert_eq!(verts, &d2[0].0, "{style}: each lane's fill is its 2D band");
    }
    // Bars take the fill opacity as their own, and the auto fill is the line's own ribbon.
    for style in [
        r#"{"fill":{"opacity":40,"gradient":"none"},"draw":"bars"}"#,
        r#"{"fill":"auto"}"#,
    ] {
        let json =
            format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{style}}}"#);
        assert!(fills(&viewport(&json, 3, true)).is_empty(), "{style}");
    }
}

/// The areas of a build's Line items.
fn areas(v: &Viewport) -> Vec<Option<dash_marks::Area>> {
    build_frame(v)
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { area, .. } => Some(*area),
            _ => None,
        })
        .collect()
}

#[test]
fn the_lanes_take_adr_0036s_area_exactly_when_2d_does() {
    let spec = |style: &str| {
        format!(
            r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"area":true,"style":{style}}}"#
        )
    };
    // A production panel sets `area`: with a styled fill neither view draws the area (#410 r1
    // finding 1: no second ribbon under the lanes' fills).
    let filled = spec(r#"{"fill":{"opacity":35,"gradient":"opacity"}}"#);
    assert_eq!(areas(&viewport(&filled, 3, false)), vec![None]);
    assert_eq!(areas(&viewport(&filled, 3, true)), vec![None]);
    // A step line has no area in 2D, so none in 3D.
    let step = spec(r#"{"fill":"auto","interpolation":"stepAfter"}"#);
    assert_eq!(areas(&viewport(&step, 3, true)), vec![None]);
    // The plain line: the 2D area, in 3D too.
    let plain = spec(r#"{"fill":"auto"}"#);
    let d2 = areas(&viewport(&plain, 3, false));
    assert!(d2[0].is_some());
    assert_eq!(areas(&viewport(&plain, 3, true)), d2);
    // A selection drops it in 2D, and in 3D.
    let mut sel = viewport(&plain, 3, true);
    sel.selection = Arc::new(dash_scene::SelectionIn {
        keys: vec![0x4100],
        from_ms: None,
        to_ms: None,
    });
    assert_eq!(areas(&sel), vec![None]);
}

fn lane_fill(v: &Viewport) -> dash_marks::LaneFill {
    match fills(v).into_iter().find_map(|f| f.1) {
        Some(l) => l,
        None => panic!("no lane fill"),
    }
}

#[test]
fn a_selection_dims_the_unmatched_fills_at_the_morphs_2d_end() {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":40,"gradient":"none"}}}"#;
    let mut v = viewport(json, 3, true);
    v.selection = Arc::new(dash_scene::SelectionIn {
        keys: vec![0x4101],
        from_ms: None,
        to_ms: None,
    });
    let l = lane_fill(&v);
    let dimmed = (dash_tokens::opacity::DIMMED * 255.0).round() as u8;
    // The selected series moves to the front lane; each run's alpha byte is its 2D multiplier.
    let by_run: Vec<u8> = l.series.iter().map(|c| c[3]).collect();
    assert_eq!(
        by_run.iter().filter(|a| **a == 255).count(),
        1,
        "{by_run:?}"
    );
    assert_eq!(
        by_run.iter().filter(|a| **a == dimmed).count(),
        2,
        "{by_run:?}"
    );
    // The colours are the series' own (no gradient), opaque in rgb.
    assert!(!l.follow_item);
    // No selection: all whole.
    let l = lane_fill(&viewport(json, 3, true));
    assert!(l.series.iter().all(|c| c[3] == 255));
}

#[test]
fn a_negative_stacks_band_is_measured_from_its_line_either_way() {
    // Negative values stacked: each band runs from its line up to its base (#410 r1 finding 10).
    let mut b = ChunkBuilder::explicit(ChunkId(4110));
    let ts: Vec<f64> = (0..SAMPLES).map(|k| T0 + STEP_MS * k as f64).collect();
    for s in 0..2u64 {
        let meta = SeriesMeta {
            key_hash: 0x4200 + s,
            labels: vec![("pod".into(), format!("n{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vec![-30.0; SAMPLES]) {
            panic!("{e}");
        }
    }
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":40,"gradient":"none"},"stack":{"mode":"normal","group":"A"}}}"#;
    let mut v = viewport(json, 2, false);
    v.data = Some(Arc::new(b.finish()));
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let a = stage.plot.width / stage.plot.height;
    let VisSpec::Line(_) = &v.spec else {
        panic!("line")
    };
    let plot_cam = PlotCamera::idle(window(), &v.spec);
    v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam, a, stage.box_depth));
    v.view.p = 1.0;
    let l = lane_fill(&v);
    let deep = l
        .below_css
        .iter()
        .filter(|b| **b < f32::MAX)
        .fold(0.0f32, |m, b| m.max(*b));
    // The second band (−30 to −60) lies a whole band's height from its line, not 0.
    assert!(deep > 20.0, "deepest {deep}");
}

#[test]
fn a_single_series_comparison_layers_get_fills_and_its_own_stays_whole() {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":{"opacity":40,"gradient":"opacity"}}}"#;
    let layer = |days: u32| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(Arc::new(waves(1))),
    };
    let frame_at = |fade: Option<f64>, loading: bool| {
        let mut v = viewport(json, 1, true);
        v.view.comparison = Arc::from([
            if loading {
                dash_scene::Comparison {
                    offset_days: 1,
                    state: dash_scene::ComparisonState::Loading,
                    data: None,
                }
            } else {
                layer(1)
            },
            layer(7),
        ]);
        v.view.compare_fade = fade;
        let built = build_frame(&v);
        built
            .list
            .items
            .iter()
            .filter_map(|i| match i {
                MarkItem::Fill { lanes: Some(l), .. } => Some((l.runs[0].0, l.follow_item)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    // Loading: the main series' fill alone, keeping its own alpha.
    assert_eq!(frame_at(None, true), vec![(0, false)]);
    // Mid crossfade and settled: the main fill once (whole), and each layer's on its lane,
    // fading with it.
    let want = vec![(0, false), (1, true), (2, true)];
    assert_eq!(frame_at(Some(0.5), false), want);
    assert_eq!(frame_at(None, false), want);
}

#[test]
fn the_pick_hits_the_drawn_step_and_reads_the_data() {
    // A stepAfter lane holding 10 and rising to 90 at sample 20; the other lane far above.
    let mut b = ChunkBuilder::explicit(ChunkId(4112));
    let ts: Vec<f64> = (0..SAMPLES).map(|k| T0 + STEP_MS * k as f64).collect();
    let step: Vec<f64> = (0..SAMPLES)
        .map(|k| if k < 20 { 10.0 } else { 90.0 })
        .collect();
    for (s, vs) in [(0u64, step), (1, vec![240.0; SAMPLES])] {
        let meta = SeriesMeta {
            key_hash: 0x4300 + s,
            labels: vec![("pod".into(), format!("s{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"interpolation":"stepAfter"}}"#;
    let mut v = viewport(json, 2, false);
    v.data = Some(Arc::new(b.finish()));
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let a = stage.plot.width / stage.plot.height;
    let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(
        PlotCamera::idle(window(), &v.spec),
        a,
        stage.box_depth,
    ));
    v.camera = cam;
    v.view.p = 1.0;
    let built = build_frame(&v);
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    let Some(p3) = pick.three_d.as_ref() else {
        panic!("no 3D pick")
    };
    let d = p3.items[0].domain;
    let w = window();
    let at = |t: f64, v: f64| {
        let world = glam::DVec3::new(
            (t - w.lo) / (w.hi - w.lo) * a,
            (v - d.lo) / (d.hi - d.lo),
            0.0,
        );
        match dash_scene::camera::world_to_css(&cam, v_css(), &p3.plot, world) {
            Some(p) => p,
            None => panic!("behind the eye"),
        }
    };
    let mid = T0 + STEP_MS * 19.5;
    // The plateau as drawn: a hit on the step lane.
    let p = at(mid, 10.0);
    let hit = dash_scene::hover::pick_item_3d(
        &pick,
        &cam,
        &dash_scene::hover::PickView::at(1.0),
        v_css(),
        p.x,
        p.y,
    );
    let Some(dash_scene::hover::HoverItem::Point { key, .. }) = hit else {
        panic!("the plateau misses: {hit:?}")
    };
    assert_eq!(key, format!("{:016x}", 0x4300));
    // The straight join that is not drawn: no hit.
    let p = at(mid, 50.0);
    let miss = dash_scene::hover::pick_item_3d(
        &pick,
        &cam,
        &dash_scene::hover::PickView::at(1.0),
        v_css(),
        p.x,
        p.y,
    );
    assert!(miss.is_none(), "the undrawn diagonal hits: {miss:?}");
}

fn v_css() -> Size64 {
    Size64 { w: 960.0, h: 480.0 }
}

/// The values of the Line items of a single series' 3D build with comparison layers of the same
/// data: (the main line's, each comparison's).
fn main_and_comparisons(spec: &str) -> (Vec<f64>, Vec<Vec<f64>>) {
    let mut v = viewport(spec, 1, true);
    let layer = |days: u32| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(Arc::new(waves(1))),
    };
    v.view.comparison = Arc::from([layer(1), layer(7)]);
    let built = build_frame(&v);
    let mut lines: Vec<(Vec<u16>, Vec<f64>)> = built
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { chunk, lanes, .. } => Some((
                lanes.clone().unwrap_or_default(),
                chunk.series_values(0).to_vec(),
            )),
            _ => None,
        })
        .collect();
    lines.sort_by_key(|l| l.0.clone());
    let main = lines.iter().find(|l| l.0 == [0]).map(|l| l.1.clone());
    let comps: Vec<Vec<f64>> = lines
        .iter()
        .filter(|l| l.0 != [0])
        .map(|l| l.1.clone())
        .collect();
    (main.unwrap_or_else(|| panic!("no main line")), comps)
}

#[test]
fn a_comparison_layer_is_drawn_as_the_main_lanes_values_are() {
    // #410 r2 finding 4: the same data on −1d and −7d is drawn where the main lane's is, under
    // negative-Y and on a log axis.
    for spec in [
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"negateY":true}}"#,
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"axes":[{"side":"left","scale":{"kind":"log","base":10},"softMin":null,"softMax":null,"min":null,"max":null,"label":"","decimals":null}]}"#,
        r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"negateY":true,"fill":{"opacity":30,"gradient":"none"}}}"#,
    ] {
        let (main, comps) = main_and_comparisons(spec);
        assert_eq!(comps.len(), 2, "{spec}");
        // The axis's transform applies (a log axis: log10 of the data, all below 2.1).
        if spec.contains("log") {
            assert!(
                main.iter().all(|v| v.is_nan() || *v < 2.1),
                "{spec}: {main:?}"
            );
        }
        for c in &comps {
            assert_eq!(c.len(), main.len(), "{spec}");
            for (a, b) in c.iter().zip(&main) {
                assert!(
                    (a - b).abs() < 1e-9 || (a.is_nan() && b.is_nan()),
                    "{spec}: comparison {a} vs main {b}"
                );
            }
        }
    }
}

#[test]
fn the_pick_resolves_to_the_nearest_finite_sample_by_time() {
    // #410 r5 (finding 2): finite samples at 0 and 100.1 ms, a null at 100 ms, a hit at 100 ms:
    // the sample after the gap (0.1 ms away), not the one before it.
    let mut b = ChunkBuilder::explicit(ChunkId(4120));
    let meta = SeriesMeta {
        key_hash: 1,
        labels: vec![("pod".into(), "a".into())].into(),
    };
    if let Err(e) = b.push_series(meta, Some(&[0.0, 100.0, 100.1]), &[5.0, f64::NAN, 7.0]) {
        panic!("{e}");
    }
    let c = b.finish();
    assert_eq!(
        dash_scene::hover::nearest_sample(&c, 0, 100.0),
        Some((100.1, 7.0))
    );
    assert_eq!(
        dash_scene::hover::nearest_sample(&c, 0, 40.0),
        Some((0.0, 5.0))
    );
    assert_eq!(
        dash_scene::hover::nearest_sample(&c, 0, 500.0),
        Some((100.1, 7.0))
    );
}

//! unit:lane-forms (#410; T27 §4.3, T27-011): the line style's 3D forms per lane. Each lane draws
//! the 2D picture's own curve: its smooth or step joins, its dashes and dots, width 0 none, as the
//! samples of the lane's Line item, so the shapes the lane draws are the 2D marks' shapes; each
//! lane's styled fill is the 2D fill's triangles of its series (the floor or the stack base to the
//! line, the gradient vertical), in its lane, in the 2D order, before its strokes; the hover still
//! reads the data.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::{MarkItem, OverlayShape};
use dash_scene::draw_style::{Parts, StyledSeries, style_shapes};
use dash_scene::lane_forms::{LaneFrame, butt_ends, stroke_chunk};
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
fn same_drawn(lane: Drawn, d2: Drawn, width: f64, what: &str) {
    let mut want = Drawn {
        runs: Vec::new(),
        dots: d2.dots,
    };
    for r in d2.runs {
        let t = dedup(butt_ends(&r, width / 2.0));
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
        r#"{"dash":[8,4]}"#,
        r#"{"dash":[8,4],"interpolation":"smooth","width":3}"#,
        r#"{"dash":"dot","width":2}"#,
    ] {
        let st = style(json);
        let Some(lane) = stroke_chunk(&c, 3, &st, &f, 1) else {
            panic!("{json}: no lane chunk")
        };
        assert_eq!(lane.series.len(), 3, "{json}");
        assert_ne!(lane.id, c.id, "{json}: its own id");
        let width = dash_scene::draw_style::width_of(&st);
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
                drawn_2d(&c, s, &st, &f),
                width,
                &format!("{json} series {s}"),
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
            } => Some((vertices.clone(), lanes.clone(), k)),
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

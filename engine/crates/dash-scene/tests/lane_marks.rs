//! unit:lane-marks (#410 part 2; T27 §4.3 rows "bars", "points" and "stack", T27-011): the draw
//! style's marks in 3D. A bars or points style draws its 2D shapes (the 2D build's own rects and
//! discs, colour and alpha) in each series' lane: the Marks item carries their lanes, right after
//! the lanes' Line item, which draws no stroke of its own; points over a line keep the line. A
//! selection's dimming is the 2D view's multiplier, a single series' comparison layers get their
//! marks on their lanes. A stack's group total is a `text-muted` dashed Line item on the front
//! lane that shows only as the view leaves the front pose. The pick hits a box or a sprite as
//! presented and reads the sample it stands for.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::{LaneMarks, LineDash, MUTED_SLOT, MarkItem, OverlayShape};
use dash_scene::hover::{HoverItem, pick_item_3d};
use dash_scene::{
    Band, Camera, OrbitCamera, PlotCamera, Range64, Size64, Theme, ViewInputs, Viewport, VisSpec,
    build_frame,
};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const STEP_MS: f64 = 30_000.0;
const SAMPLES: usize = 40;
const CSS: Size64 = Size64 { w: 960.0, h: 480.0 };

/// `n` series of 40 samples 30 s apart, each `value(s, k)`.
fn chunk(id: u64, n: usize, value: impl Fn(usize, usize) -> f64) -> Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(id));
    let ts: Vec<f64> = (0..SAMPLES).map(|k| T0 + STEP_MS * k as f64).collect();
    for s in 0..n {
        let vs: Vec<f64> = (0..SAMPLES).map(|k| value(s, k)).collect();
        let meta = SeriesMeta {
            key_hash: 0x5100 + s as u64,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    b.finish()
}

/// Waves, series 0 with a two-sample gap.
fn waves(n: usize) -> Chunk {
    chunk(4100, n, |s, k| {
        if s == 0 && (17..19).contains(&k) {
            f64::NAN
        } else {
            50.0 + 30.0 * ((k as f64) / 4.0 + s as f64).sin() + 4.0 * s as f64
        }
    })
}

fn window() -> Range64 {
    Range64 {
        lo: T0,
        hi: T0 + STEP_MS * (SAMPLES - 1) as f64,
    }
}

fn spec(style: &str) -> String {
    format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{style}}}"#)
}

/// A viewport of `data` under `json`, in 2D or at the waterfall's pose.
fn viewport(json: &str, data: Chunk, three_d: bool) -> Viewport {
    let spec = match VisSpec::from_json(json) {
        Ok(s) => s,
        Err(e) => panic!("{json}: {e:?}"),
    };
    let plot_cam = PlotCamera::idle(window(), &spec);
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: CSS,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot_cam),
        spec,
        data: Some(Arc::new(data)),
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

/// The 2D build's draw-style shapes (its one Marks item's).
fn shapes_2d(v: &Viewport) -> Vec<OverlayShape> {
    build_frame(v)
        .list
        .items
        .iter()
        .find_map(|i| match i {
            MarkItem::Marks { shapes, .. } => Some(shapes.to_vec()),
            _ => None,
        })
        .unwrap_or_default()
}

/// The 3D build's Marks items with lanes: (their item index, shapes, lanes).
fn lane_marks(v: &Viewport) -> Vec<(usize, Vec<OverlayShape>, LaneMarks)> {
    build_frame(v)
        .list
        .items
        .iter()
        .enumerate()
        .filter_map(|(k, i)| match i {
            MarkItem::Marks {
                shapes,
                lanes: Some(l),
                series,
                ..
            } => {
                assert_eq!(*series, 0, "a 3D Marks item stands for no Line item");
                Some((k, shapes.to_vec(), l.clone()))
            }
            _ => None,
        })
        .collect()
}

/// The Line items of a build: (index, lanes, finite values, colour slots).
fn lines(v: &Viewport) -> Vec<(usize, Vec<u16>, usize, Vec<u8>)> {
    build_frame(v)
        .list
        .items
        .iter()
        .enumerate()
        .filter_map(|(k, i)| match i {
            MarkItem::Line {
                chunk,
                lanes,
                colour_slots,
                ..
            } => Some((
                k,
                lanes.clone().unwrap_or_default(),
                chunk.values.iter().filter(|x| x.is_finite()).count(),
                colour_slots.clone(),
            )),
            _ => None,
        })
        .collect()
}

#[test]
fn bars_are_the_2d_rects_in_their_lanes() {
    for style in [
        r#"{"draw":"bars","fill":null,"stack":null}"#,
        r#"{"draw":"bars","fill":{"opacity":60,"gradient":"none"},"stack":{"mode":"normal","group":"A"},"bar":{"width":0.5,"align":"before"}}"#,
    ] {
        let json = spec(style);
        let flat = shapes_2d(&viewport(&json, waves(3), false));
        assert!(
            flat.iter().all(|s| matches!(s, OverlayShape::Rect { .. })) && flat.len() > 60,
            "{style}: the 2D bars"
        );
        let v = viewport(&json, waves(3), true);
        let marks = lane_marks(&v);
        assert_eq!(marks.len(), 1, "{style}: one Marks item with lanes");
        let (at, shapes, l) = &marks[0];
        assert_eq!(*shapes, flat, "{style}: the 2D rects, colours and alphas");
        // A run per series in its lane, in series order (the 2D order).
        let lanes: Vec<u16> = l.runs.iter().map(|r| r.0).collect();
        assert_eq!(lanes, vec![0, 1, 2], "{style}");
        let n: u32 = l.runs.iter().map(|r| r.1).sum();
        assert_eq!(n as usize, shapes.len(), "{style}");
        assert!(l.series.iter().all(|c| c[3] == 255), "{style}");
        assert!(!l.follow_item);
        // The lanes' Line item draws no stroke, and the marks are drawn with it (right after it).
        let ls = lines(&v);
        let lane_line = ls.iter().find(|l| l.1 == [0, 1, 2]);
        let Some(&(k, _, finite, _)) = lane_line else {
            panic!("{style}: no lanes' Line item: {ls:?}")
        };
        assert_eq!(finite, 0, "{style}: bars draw no stroke");
        assert_eq!(*at, k + 1, "{style}: the marks follow their Line item");
    }
}

#[test]
fn points_are_the_2d_discs_in_their_lanes() {
    for (style, stroke) in [
        (
            r#"{"draw":"points","pointSize":6,"fill":null,"stack":null}"#,
            false,
        ),
        (r#"{"points":"always","fill":null,"stack":null}"#, true),
    ] {
        let json = spec(style);
        let flat = shapes_2d(&viewport(&json, waves(3), false));
        assert!(
            flat.iter().all(|s| matches!(s, OverlayShape::Disc { .. })) && flat.len() > 60,
            "{style}: the 2D points"
        );
        let v = viewport(&json, waves(3), true);
        let marks = lane_marks(&v);
        assert_eq!(marks.len(), 1, "{style}");
        let (_, shapes, l) = &marks[0];
        assert_eq!(*shapes, flat, "{style}: the 2D discs");
        let lanes: Vec<u16> = l.runs.iter().map(|r| r.0).collect();
        assert_eq!(lanes, vec![0, 1, 2], "{style}");
        let ls = lines(&v);
        let Some(&(_, _, finite, _)) = ls.iter().find(|l| l.1 == [0, 1, 2]) else {
            panic!("{style}: no lanes' Line item")
        };
        assert_eq!(finite > 0, stroke, "{style}: the line under the points");
    }
    // `auto` on a dense series draws none, in 2D and in 3D.
    let dense = spec(r#"{"points":"auto","pointSize":40,"fill":null,"stack":null}"#);
    assert!(shapes_2d(&viewport(&dense, waves(2), false)).is_empty());
    assert!(lane_marks(&viewport(&dense, waves(2), true)).is_empty());
}

#[test]
fn a_selection_dims_the_unmatched_marks_at_the_morphs_2d_end() {
    let json = spec(r#"{"draw":"bars","fill":null,"stack":null}"#);
    let mut v = viewport(&json, waves(3), true);
    v.selection = Arc::new(dash_scene::SelectionIn {
        keys: vec![0x5101],
        from_ms: None,
        to_ms: None,
    });
    let marks = lane_marks(&v);
    assert_eq!(marks.len(), 1);
    let dimmed = (dash_tokens::opacity::DIMMED * 255.0).round() as u8;
    let by_run: Vec<u8> = marks[0].2.series.iter().map(|c| c[3]).collect();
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
    // The selected series is in front.
    let front = marks[0].2.runs.iter().position(|r| r.0 == 0);
    assert_eq!(front.map(|k| by_run[k]), Some(255));
}

#[test]
fn the_marks_keep_their_id_until_their_geometry_changes() {
    let json = spec(r#"{"draw":"points","fill":null,"stack":null}"#);
    let id = |v: &Viewport| lane_marks(v).first().map(|m| m.2.id);
    let a = id(&viewport(&json, waves(3), true));
    let b = id(&viewport(&json, waves(3), true));
    assert!(a.is_some() && a == b, "{a:?} {b:?}");
    // Another camera only: the same geometry.
    let mut v = viewport(&json, waves(3), true);
    if let Camera::Orbit3D(o) = &mut v.camera {
        o.yaw += 0.4;
    }
    assert_eq!(id(&v), a);
    let c = id(&viewport(&json, waves(2), true));
    assert!(c.is_some() && c != a);
}

#[test]
fn a_single_series_comparison_layers_get_their_marks() {
    let json = spec(r#"{"draw":"bars","fill":null,"stack":null}"#);
    let layer = |days: u32| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(Arc::new(waves(1))),
    };
    let mut v = viewport(&json, waves(1), true);
    v.view.comparison = Arc::from([layer(1), layer(7)]);
    let runs: Vec<(Vec<u16>, bool)> = lane_marks(&v)
        .iter()
        .map(|m| (m.2.runs.iter().map(|r| r.0).collect(), m.2.follow_item))
        .collect();
    assert_eq!(
        runs,
        vec![(vec![0], false), (vec![1], true), (vec![2], true)],
        "the main series' bars keep their alpha, each layer's fade with it"
    );
}

/// Each series' values of a stacked chunk drawn by the group total, sample by sample.
fn total_of(c: &Chunk, n: usize, k: usize) -> f64 {
    (0..n)
        .map(|s| c.series_values(s)[k])
        .filter(|v| v.is_finite())
        .sum()
}

#[test]
fn the_stack_total_is_a_muted_dashed_line_on_the_front_lane() {
    let data = chunk(4200, 3, |s, k| 10.0 + 5.0 * s as f64 + (k % 7) as f64);
    let json =
        spec(r#"{"fill":{"opacity":40,"gradient":"none"},"stack":{"mode":"normal","group":"A"}}"#);
    let v = viewport(&json, data.clone(), true);
    let built = build_frame(&v);
    let totals: Vec<&MarkItem> = built
        .list
        .items
        .iter()
        .filter(
            |i| matches!(i, MarkItem::Line { colour_slots, .. } if colour_slots == &[MUTED_SLOT]),
        )
        .collect();
    assert_eq!(totals.len(), 1, "one group total");
    let MarkItem::Line {
        chunk,
        lanes,
        dash,
        depth,
        series,
        ..
    } = totals[0]
    else {
        panic!("a Line item")
    };
    assert_eq!(lanes.as_deref(), Some(&[0u16][..]), "on the front lane");
    assert_eq!(series.clone(), 0..1);
    assert!(matches!(dash, Some(LineDash::Dash { .. })), "dashed");
    assert!(depth.angular, "none at the front pose (T27-011)");
    assert_eq!(depth.front_move, (0, 0, 1.0), "always in front");
    assert!(!depth.ribbon && depth.front_lane == u32::MAX);
    // Its drawn values are the group's total at each sample (the vertices at the samples'
    // columns), within the CSS px round trip.
    let ts: Vec<f64> = (0..SAMPLES).map(|k| T0 + STEP_MS * k as f64).collect();
    let mut checked = 0;
    for (j, v) in chunk.series_values(0).iter().enumerate() {
        if !v.is_finite() {
            continue;
        }
        let t = chunk.t_ms(0, j);
        let Some(k) = ts.iter().position(|x| (x - t).abs() < STEP_MS * 0.05) else {
            continue;
        };
        let want = total_of(&data, 3, k);
        assert!(
            (v - want).abs() < 1e-6 * want.abs().max(1.0),
            "{t}: {v} vs {want}"
        );
        checked += 1;
    }
    assert!(checked >= SAMPLES - 2, "{checked} samples checked");
    // None in 2D, without a stack, or for one series.
    let none = |json: &str, n: usize, three_d: bool| {
        lines(&viewport(json, chunk_n(n), three_d))
            .iter()
            .all(|l| l.3 != [MUTED_SLOT])
    };
    assert!(none(&json, 3, false), "2D");
    assert!(
        none(&spec(r#"{"fill":null,"stack":null}"#), 3, true),
        "no stack"
    );
    assert!(none(&json, 1, true), "one series");
}

fn chunk_n(n: usize) -> Chunk {
    chunk(4300, n, |s, k| 10.0 + s as f64 + (k % 5) as f64)
}

#[test]
fn a_percent_stacks_total_is_its_shares_sum() {
    let data = chunk(4201, 3, |s, k| 1.0 + s as f64 + (k % 3) as f64);
    let json = spec(r#"{"fill":null,"stack":{"mode":"percent","group":"A"}}"#);
    let built = build_frame(&viewport(&json, data, true));
    let total = built.list.items.iter().find_map(|i| match i {
        MarkItem::Line {
            chunk,
            colour_slots,
            ..
        } if colour_slots == &[MUTED_SLOT] => Some(chunk.clone()),
        _ => None,
    });
    let Some(total) = total else {
        panic!("no total")
    };
    let finite: Vec<f64> = total
        .series_values(0)
        .iter()
        .copied()
        .filter(|v| v.is_finite())
        .collect();
    assert!(!finite.is_empty());
    assert!(
        finite.iter().all(|v| (v - 100.0).abs() < 1e-6),
        "{finite:?}"
    );
}

/// The CSS px on screen of CSS px `p` in lane `lane`'s plane at `z_lanes` lanes from it.
fn on_screen(v: &Viewport, p: [f64; 2], lane: f64) -> glam::DVec2 {
    let built = build_frame(v);
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    let Some(p3) = pick.three_d.as_ref() else {
        panic!("no 3D pick")
    };
    let plot = p3.plot;
    let a = plot.width / plot.height;
    let world = glam::DVec3::new(
        (p[0] - plot.x) / plot.width * a,
        (plot.y + plot.height - p[1]) / plot.height,
        lane * p3.spacing,
    );
    match dash_scene::camera::world_to_css(&v.camera, CSS, &plot, world) {
        Some(q) => q,
        None => panic!("behind the eye"),
    }
}

/// `v` at the front orthographic pose (yaw 0, pitch 0: T27-011).
fn front(v: &Viewport) -> Viewport {
    let Some(stage) = build_frame(v).stage else {
        panic!("no stage")
    };
    let a = stage.plot.width / stage.plot.height;
    let mut f = v.clone();
    if let Camera::Orbit3D(o) = &mut f.camera {
        o.yaw = 0.0;
        o.pitch = 0.0;
        o.target = glam::DVec3::new(a / 2.0, 0.5, 0.0);
        o.projection = dash_scene::camera::Projection::Orthographic { half_height: 0.5 };
    }
    f
}

/// The pick at `q` (CSS px on screen): (key, time, value).
fn pick_at(v: &Viewport, q: glam::DVec2) -> Option<(String, f64, f64)> {
    let built = build_frame(v);
    let pick = built.pick?;
    match pick_item_3d(&pick, &v.camera, CSS, q.x, q.y) {
        Some(HoverItem::Point { key, t_ms, value }) => Some((key, t_ms, value)),
        None => None,
    }
}

#[test]
fn the_pick_hits_a_box_and_reads_its_sample() {
    // Two lanes of bars: lane 0 low (20), lane 1 high (80), every sample.
    let data = chunk(
        4400,
        2,
        |s, k| if s == 0 { 20.0 + (k % 2) as f64 } else { 80.0 },
    );
    let json =
        spec(r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":0.5,"align":"before"}}"#);
    let v = viewport(&json, data, true);
    let marks = lane_marks(&v);
    assert_eq!(marks.len(), 1);
    let rects: Vec<[f32; 4]> = marks[0]
        .1
        .iter()
        .filter_map(|s| match s {
            OverlayShape::Rect { css, .. } => Some(*css),
            _ => None,
        })
        .collect();
    // A bar of lane 0 (aligned before its time: its right edge at its sample): its front face's
    // middle reads that sample, though the middle is nearer the sample before.
    let r = rects[11];
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let k = ((f64::from(r[0] + r[2]) - stage.plot.x) / stage.plot.width * (SAMPLES - 1) as f64)
        .round() as usize;
    let mid = [f64::from(r[0] + r[2] / 2.0), f64::from(r[1] + r[3] / 2.0)];
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let hit = pick_at(&v, on_screen(&v, mid, face));
    assert_eq!(
        hit,
        Some((
            format!("{:016x}", 0x5100),
            T0 + STEP_MS * k as f64,
            20.0 + (k % 2) as f64
        )),
        "the box of sample {k} (its sample, not the nearest by its middle)"
    );
    // Between two bars at the front pose (the boxes' sides edge-on: the 2D picture): nothing.
    let f = front(&v);
    let gap = [f64::from(r[0] + r[2]) + 3.0, f64::from(r[1] + r[3]) - 2.0];
    let q = on_screen(&f, gap, face);
    let miss = pick_at(&f, q);
    assert!(miss.is_none(), "the gap between bars hits: {miss:?}");
    assert!(
        pick_at(&f, on_screen(&f, mid, face)).is_some(),
        "the bar at the front pose"
    );
    // Lane 1's tall bar where it rises above lane 0's: its series.
    let r1 = rects[SAMPLES + 20];
    let top = [f64::from(r1[0] + r1[2] / 2.0), f64::from(r1[1]) + 4.0];
    let hit = pick_at(&v, on_screen(&v, top, 1.0 + face));
    assert_eq!(hit.map(|h| h.0), Some(format!("{:016x}", 0x5101)));
}

#[test]
fn the_pick_hits_a_sprite_and_reads_its_sample() {
    let data = chunk(4401, 2, |s, k| 20.0 + 50.0 * s as f64 + (k % 3) as f64);
    let json = spec(r#"{"draw":"points","pointSize":8,"fill":null,"stack":null}"#);
    let v = viewport(&json, data, true);
    let marks = lane_marks(&v);
    assert_eq!(marks.len(), 1);
    let discs: Vec<[f32; 2]> = marks[0]
        .1
        .iter()
        .filter_map(|s| match s {
            OverlayShape::Disc { centre, .. } => Some(*centre),
            _ => None,
        })
        .collect();
    assert_eq!(discs.len(), 2 * SAMPLES);
    // Lane 1's point of sample 7, 2 px off its centre on screen: series 1 at that sample.
    let c = discs[SAMPLES + 7];
    let q = on_screen(&v, [f64::from(c[0]), f64::from(c[1])], 1.0);
    let hit = pick_at(&v, q + glam::DVec2::new(2.0, 0.0));
    assert_eq!(
        hit,
        Some((format!("{:016x}", 0x5101), T0 + STEP_MS * 7.0, 71.0))
    );
    // Halfway between two points of a lane, away from every sprite: nothing.
    let a = discs[SAMPLES + 7];
    let b = discs[SAMPLES + 8];
    let q = on_screen(
        &v,
        [
            f64::from(a[0] + b[0]) / 2.0,
            f64::from(a[1] + b[1]) / 2.0 - 30.0,
        ],
        1.0,
    );
    assert!(pick_at(&v, q).is_none());
}

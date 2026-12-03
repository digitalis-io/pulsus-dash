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
    pick_item_3d(
        &pick,
        &v.camera,
        &dash_scene::hover::PickView::at(v.view.p),
        CSS,
        q.x,
        q.y,
    )
    .map(|HoverItem::Point { key, t_ms, value }| (key, t_ms, value))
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

/// The stack of `values` (one series each, 30 s apart) under `style` (JSON).
fn stacked(values: &[Vec<f64>], style: &str) -> dash_scene::style::Stacked {
    let mut b = ChunkBuilder::explicit(ChunkId(4500));
    for (s, vs) in values.iter().enumerate() {
        let ts: Vec<f64> = (0..vs.len()).map(|k| T0 + STEP_MS * k as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x5200 + s as u64,
            labels: vec![("pod".into(), format!("q{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), vs) {
            panic!("{e}");
        }
    }
    let c = b.finish();
    let style: dash_scene::style::LineStyle = match serde_json::from_str(style) {
        Ok(s) => s,
        Err(e) => panic!("{style}: {e}"),
    };
    match dash_scene::style::stack_chunk(&c, values.len(), &style, ChunkId(4501)) {
        Some(s) => s,
        None => panic!("no stack"),
    }
}

/// A total's values, NaN as None.
fn total_values(st: &dash_scene::style::Stacked, members: &[usize]) -> Vec<Option<f64>> {
    match dash_scene::lane_marks::stack_total(st, members, &|x| x) {
        Some(c) => c
            .series_values(0)
            .iter()
            .map(|v| v.is_finite().then_some(*v))
            .collect(),
        None => panic!("no total"),
    }
}

#[test]
fn the_total_runs_on_the_groups_times_with_each_members_own_gaps() {
    // Review p2 r1 finding 1: `connect` bridges one member's null (two times left), the other
    // keeps three: the total at the bridged time is the other's alone.
    let nan = f64::NAN;
    let st = stacked(
        &[vec![10.0, nan, 10.0], vec![1.0, 2.0, 3.0]],
        r#"{"fill":null,"stack":{"mode":"normal","group":"A"},"nulls":{"mode":"connect"}}"#,
    );
    assert_eq!(
        total_values(&st, &[0, 1]),
        vec![Some(11.0), Some(2.0), Some(13.0)]
    );
    // Equal lengths, gaps at different times; a time where every member is missing breaks it.
    let st = stacked(
        &[vec![1.0, nan, 3.0, 4.0, nan], vec![5.0, 6.0, nan, 8.0, nan]],
        r#"{"fill":null,"stack":{"mode":"normal","group":"A"}}"#,
    );
    assert_eq!(
        total_values(&st, &[0, 1]),
        vec![Some(6.0), Some(6.0), Some(3.0), Some(12.0), None]
    );
}

#[test]
fn a_right_axis_series_keeps_the_left_groups_total() {
    // Review p2 r1 finding 2: two stacked series on the left and one on the right.
    let stack = r#""fill":null,"stack":{"mode":"normal","group":"A"}"#;
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{"0000000000005102":{{{stack},"axis":"right"}}}},"style":{{{stack}}}}}"#
    );
    let data = chunk(4502, 3, |s, k| 10.0 + 5.0 * s as f64 + (k % 7) as f64);
    let v = viewport(&json, data, true);
    let totals: Vec<(usize, Vec<u16>)> = lines(&v)
        .into_iter()
        .filter(|l| l.3 == [MUTED_SLOT])
        .map(|l| (l.2, l.1))
        .collect();
    assert_eq!(totals.len(), 1, "{totals:?}");
    assert_eq!(
        totals[0].1,
        vec![0],
        "the left group's total on the front lane"
    );
    assert!(totals[0].0 > SAMPLES / 2, "drawn: {totals:?}");
}

#[test]
fn the_pick_follows_the_presented_order_and_spacing() {
    // Review p2 r1 finding 3: two walls of touching bars, 50 high.
    let data = chunk(4503, 2, |_, _| 50.0);
    let json =
        spec(r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":1,"align":"centre"}}"#);
    let v = viewport(&json, data, true);
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let p = &stage.plot;
    let mid = [p.x + p.width / 2.0, p.y + p.height * 0.75];
    let key = |v: &Viewport, lane: f64| pick_at(v, on_screen(v, mid, lane)).map(|h| h.0);
    // At the front pose the 2D shapes in the 2D order: the later series on top.
    let f = front(&v);
    assert_eq!(key(&f, 0.0), Some(format!("{:016x}", 0x5101)), "front");
    // In the waterfall the nearer box.
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    assert_eq!(key(&v, face), Some(format!("{:016x}", 0x5100)), "waterfall");
    // Part way through the morph the lanes are that far apart.
    let data = chunk(4504, 2, |s, _| if s == 0 { 20.0 } else { 80.0 });
    let v = viewport(&json, data, true);
    let mut m = v.clone();
    if let Camera::Orbit3D(o) = v.camera {
        m.camera = Camera::Morph(dash_scene::MorphCamera {
            from: o.plot,
            to: o,
            t: 0.4,
        });
        m.view.p = 0.4;
    }
    let high = [p.x + p.width / 2.0, p.y + p.height * 0.2];
    let hit = pick_at(&m, on_screen(&m, high, 0.4));
    assert_eq!(
        hit.map(|h| h.0),
        Some(format!("{:016x}", 0x5101)),
        "morph t 0.4"
    );
}

#[test]
fn an_invisible_bar_and_a_clipped_sprite_are_not_picked() {
    // Review p2 r1 finding 4: bars at fill opacity 0 draw nothing.
    let data = chunk(4505, 2, |_, _| 50.0);
    let json = spec(r#"{"draw":"bars","fill":{"opacity":0,"gradient":"none"},"stack":null}"#);
    let v = viewport(&json, data, true);
    let marks = lane_marks(&v);
    let Some(OverlayShape::Rect { css, .. }) = marks[0].1.get(10).copied() else {
        panic!("no rect")
    };
    let mid = [
        f64::from(css[0] + css[2] / 2.0),
        f64::from(css[1] + css[3] / 2.0),
    ];
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    assert!(pick_at(&v, on_screen(&v, mid, face)).is_none());
    // A point on the plot's left edge: its half outside the plot is clipped in its lane's plane.
    let json = spec(r#"{"draw":"points","pointSize":12,"fill":null,"stack":null}"#);
    let data = chunk(4508, 2, |s, _| 30.0 + 10.0 * s as f64);
    let v = viewport(&json, data, true);
    let marks = lane_marks(&v);
    let Some(OverlayShape::Disc { centre, .. }) = marks[0].1.first().copied() else {
        panic!("no disc")
    };
    let c = on_screen(&v, [f64::from(centre[0]), f64::from(centre[1])], 0.0);
    assert!(
        pick_at(&v, c + glam::DVec2::new(2.0, 0.0)).is_some(),
        "inside the plot"
    );
    assert!(
        pick_at(&v, c - glam::DVec2::new(4.0, 0.0)).is_none(),
        "outside the plot"
    );
}

#[test]
fn a_click_on_a_mark_reads_its_own_value_as_the_hover_does() {
    // Review p2 r1 finding 5: a bar of 3 stacked on 10, and a negated bar.
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    for (style, lane, want) in [
        (
            r#"{"draw":"bars","fill":null,"stack":{"mode":"normal","group":"A"}}"#,
            1usize,
            3.0,
        ),
        (
            r#"{"draw":"bars","fill":null,"stack":null,"negateY":true}"#,
            0,
            10.0,
        ),
    ] {
        let data = chunk(4506, 2, |s, _| if s == 0 { 10.0 } else { 3.0 });
        let v = viewport(&spec(style), data, true);
        let marks = lane_marks(&v);
        let k = marks[0].2.runs[..lane]
            .iter()
            .map(|r| r.1 as usize)
            .sum::<usize>()
            + 12;
        let Some(OverlayShape::Rect { css, .. }) = marks[0].1.get(k).copied() else {
            panic!("no rect")
        };
        let mid = [f64::from(css[0] + css[2] / 2.0), f64::from(css[1]) + 2.0];
        let q = on_screen(&v, mid, lane as f64 + face);
        let Some((key, t, value)) = pick_at(&v, q) else {
            panic!("{style}: no hit")
        };
        assert_eq!(key, format!("{:016x}", 0x5100 + lane as u64), "{style}");
        assert_eq!(value, want, "{style}: the click's value");
        let built = build_frame(&v);
        let Some(pick) = built.pick else {
            panic!("no pick")
        };
        let hover = dash_scene::hover::hover_at_3d(
            &pick,
            &v.camera,
            &dash_scene::hover::PickView::at(v.view.p),
            CSS,
            dash_scene::hover::HoverAt::Pointer { x: q.x, y: q.y },
        );
        let Some(h) = hover else {
            panic!("{style}: no hover")
        };
        assert_eq!(h.t_ms, t, "{style}: the hover's time");
        let row = h.rows.iter().find(|r| r.key == key);
        assert_eq!(row.map(|r| r.value), Some(want), "{style}: the hover's row");
    }
}

#[test]
fn a_comparison_layers_marks_are_picked_with_their_values() {
    // Review p2 r1 finding 6: −1d at 70 behind today's 20, negated (a transformed axis).
    let json = spec(r#"{"draw":"bars","fill":null,"stack":null,"negateY":true}"#);
    let layer = |days: u32, value: f64| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(Arc::new(chunk(4600 + u64::from(days), 1, move |_, _| {
            value
        }))),
    };
    // The value axis pinned to −100..0, so the −1d bars are drawn whole.
    let mut v = viewport(&json, chunk(4507, 1, |_, _| 20.0), false);
    let plot_cam = PlotCamera {
        x: window(),
        y: dash_scene::YRange::Manual(Range64 {
            lo: -100.0,
            hi: 0.0,
        }),
    };
    v.camera = Camera::Plot2D(plot_cam);
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let a = stage.plot.width / stage.plot.height;
    v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam, a, stage.box_depth));
    v.view.p = 1.0;
    v.view.comparison = Arc::from([layer(1, 70.0), layer(7, 40.0)]);
    let marks = lane_marks(&v);
    assert_eq!(marks.len(), 3);
    let Some(OverlayShape::Rect { css, .. }) = marks[1].1.get(15).copied() else {
        panic!("no rect")
    };
    // Low in the −1d bar (drawn downward), below today's.
    let at = [
        f64::from(css[0] + css[2] / 2.0),
        f64::from(css[1] + css[3]) - 10.0,
    ];
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let hit = pick_at(&v, on_screen(&v, at, 1.0 + face));
    assert_eq!(hit.map(|h| h.2), Some(70.0), "the −1d bar's own value");
}

#[test]
fn a_percent_stack_on_each_axis_totals_100() {
    // Review p2 r2 finding R1-2: 10, 10 on the left and 80, 20 on the right, percent: each axis's
    // shares are its own, so each total is 100 %.
    let stack = r#""fill":null,"stack":{"mode":"percent","group":"A"}"#;
    let right = format!(r#"{{{stack},"axis":"right"}}"#);
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{"0000000000005102":{right},"0000000000005103":{right}}},"style":{{{stack}}}}}"#
    );
    let data = chunk(4509, 4, |s, _| [10.0, 10.0, 80.0, 20.0][s]);
    let v = viewport(&json, data, true);
    let built = build_frame(&v);
    let totals: Vec<Vec<f64>> = built
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line {
                chunk,
                colour_slots,
                ..
            } if colour_slots == &[MUTED_SLOT] => Some(
                chunk
                    .series_values(0)
                    .iter()
                    .copied()
                    .filter(|v| v.is_finite())
                    .collect(),
            ),
            _ => None,
        })
        .collect();
    assert_eq!(totals.len(), 2, "a total per axis");
    for t in &totals {
        assert!(!t.is_empty());
        assert!(t.iter().all(|v| (v - 100.0).abs() < 1e-6), "{t:?}");
    }
}

/// `v` morphing toward its oblique pose at linear progress `p` (eased as the app eases it).
fn morphing(v: &Viewport, p: f64) -> Viewport {
    let mut m = v.clone();
    if let Camera::Orbit3D(o) = v.camera {
        m.camera = Camera::Morph(dash_scene::MorphCamera {
            from: o.plot,
            to: o,
            t: dash_scene::reveal::smooth(p),
        });
        m.view.p = p;
    }
    m
}

/// The pick at the CSS point `at` in lane `lane`'s plane of `v` (its lanes at the morph's spacing).
fn pick_on(v: &Viewport, at: [f64; 2], lane: f64) -> Option<(String, f64, f64)> {
    let t = v.camera.morph_t();
    pick_at(v, on_screen(v, at, lane * t))
}

#[test]
fn a_lane_past_the_2d_cap_and_a_comparison_are_picked_once_they_show() {
    // Review p2 r2 finding R1-3: the renderer's fades by the linear p, the app's easing on t.
    let json =
        spec(r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":1,"align":"centre"}}"#);
    let mut v = viewport(
        &json,
        chunk(4510, 3, |s, _| if s == 2 { 90.0 } else { 10.0 }),
        true,
    );
    if let VisSpec::Line(l) = &mut v.spec {
        l.max_series = 2;
    }
    let marks = lane_marks(&v);
    let r = marks[0]
        .2
        .runs
        .iter()
        .take(2)
        .map(|r| r.1 as usize)
        .sum::<usize>()
        + 20;
    let Some(OverlayShape::Rect { css, .. }) = marks[0].1.get(r).copied() else {
        panic!("no rect")
    };
    let top = [f64::from(css[0] + css[2] / 2.0), f64::from(css[1]) + 3.0];
    let key2 = format!("{:016x}", 0x5102);
    for (p, shown) in [(0.5, false), (0.8, true)] {
        let m = morphing(&v, p);
        let hit = pick_on(&m, top, 2.0).map(|h| h.0);
        assert_eq!(hit.as_ref() == Some(&key2), shown, "p {p}: {hit:?}");
    }
    // A ready −1d layer (drawn from the morph's middle on), exposed above today's bars.
    let layer = |days: u32, value: f64| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(Arc::new(chunk(4700 + u64::from(days), 1, move |_, _| {
            value
        }))),
    };
    let mut v = viewport(&json, chunk(4511, 1, |_, _| 10.0), true);
    v.view.comparison = Arc::from([layer(1, 70.0), layer(7, 5.0)]);
    let marks = lane_marks(&v);
    let Some(OverlayShape::Rect { css, .. }) = marks[1].1.get(15).copied() else {
        panic!("no rect")
    };
    let top = [f64::from(css[0] + css[2] / 2.0), f64::from(css[1]) + 3.0];
    for (p, shown) in [(0.5, false), (0.8, true)] {
        let m = morphing(&v, p);
        let hit = pick_on(&m, top, 1.0).map(|h| h.2);
        assert_eq!(hit == Some(70.0), shown, "p {p}: {hit:?}");
    }
}

#[test]
fn hovering_a_historical_or_clipped_bar_shows_its_own_value_on_its_lane() {
    // Review p2 r2 new finding 1.
    let hover_at = |v: &Viewport, q: glam::DVec2| {
        let built = build_frame(v);
        let Some(pick) = built.pick else {
            panic!("no pick")
        };
        dash_scene::hover::hover_at_3d(
            &pick,
            &v.camera,
            &dash_scene::hover::PickView::at(v.view.p),
            CSS,
            dash_scene::hover::HoverAt::Pointer { x: q.x, y: q.y },
        )
    };
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    // The −1d bar at 70 behind today's 20.
    let json = spec(r#"{"draw":"bars","fill":null,"stack":null}"#);
    let layer = |days: u32, value: f64| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(Arc::new(chunk(4800 + u64::from(days), 1, move |_, _| {
            value
        }))),
    };
    let mut v = viewport(&json, chunk(4512, 1, |_, _| 20.0), false);
    let plot_cam = PlotCamera {
        x: window(),
        y: dash_scene::YRange::Manual(Range64 { lo: 0.0, hi: 100.0 }),
    };
    v.camera = Camera::Plot2D(plot_cam);
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let a = stage.plot.width / stage.plot.height;
    v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam, a, stage.box_depth));
    v.view.p = 1.0;
    v.view.comparison = Arc::from([layer(1, 70.0), layer(7, 5.0)]);
    let marks = lane_marks(&v);
    let Some(OverlayShape::Rect { css, .. }) = marks[1].1.get(15).copied() else {
        panic!("no rect")
    };
    let at = [f64::from(css[0] + css[2] / 2.0), f64::from(css[1]) + 6.0];
    let Some(h) = hover_at(&v, on_screen(&v, at, 1.0 + face)) else {
        panic!("no hover")
    };
    assert_eq!(h.hit_lane, Some(1), "the −1d lane");
    let row = h.rows.iter().find(|r| Some(&r.key) == h.lane.as_ref());
    assert_eq!(row.map(|r| r.value), Some(70.0), "{:?}", h.rows);
    assert!(row.is_some_and(|r| r.name.ends_with("−1d")));
    // A bar of 120 past a hard limit of 100.
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"axes":[{"side":"left","min":0,"max":100}],"style":{"draw":"bars","fill":null,"stack":null}}"#;
    let v = viewport(
        json,
        chunk(4513, 2, |s, k| if s == 0 && k == 15 { 120.0 } else { 30.0 }),
        true,
    );
    let marks = lane_marks(&v);
    let Some(OverlayShape::Rect { css, .. }) = marks[0].1.get(15).copied() else {
        panic!("no rect")
    };
    let at = [f64::from(css[0] + css[2] / 2.0), f64::from(css[1]) + 4.0];
    let Some(h) = hover_at(&v, on_screen(&v, at, face)) else {
        panic!("no hover on the clipped bar")
    };
    assert_eq!(h.hit_lane, Some(0));
    let row = h.rows.iter().find(|r| Some(&r.key) == h.lane.as_ref());
    assert_eq!(row.map(|r| r.value), Some(120.0), "{:?}", h.rows);
}

#[test]
fn a_split_charts_bars_stand_on_their_own_stack_bases() {
    // Review p2 r3 finding New 1: two equal members of a percent stack on the left (50, 100) and
    // a series on the right: the second left bar runs from 50 to 100, in 2D and in 3D.
    let stack = r#""draw":"bars","fill":null,"stack":{"mode":"percent","group":"A"}"#;
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{"0000000000005102":{{{stack},"axis":"right"}}}},"style":{{{stack}}}}}"#
    );
    let data = chunk(4514, 3, |s, _| [10.0, 10.0, 7.0][s]);
    let edge = |v: &Viewport, shapes: &[OverlayShape], first: usize| {
        let Some(stage) = build_frame(v).stage else {
            panic!("no stage")
        };
        let y50 = stage.plot.y + stage.plot.height / 2.0;
        let Some(OverlayShape::Rect { css, .. }) = shapes.get(first + 10).copied() else {
            panic!("no rect")
        };
        (f64::from(css[1] + css[3]), y50, css)
    };
    // 2D: the Marks item's rects, series 1's after series 0's.
    let flat = viewport(&json, data.clone(), false);
    let shapes = shapes_2d(&flat);
    assert_eq!(shapes.len() % 2, 0, "{}", shapes.len());
    let (bottom, y50, _) = edge(&flat, &shapes, shapes.len() / 2);
    assert!((bottom - y50).abs() < 0.5, "2D: {bottom} vs {y50}");
    // 3D: the same rects in their lanes.
    let v = viewport(&json, data, true);
    let marks = lane_marks(&v);
    let first = marks[0].2.runs[0].1 as usize;
    let (bottom, y50, css) = edge(&v, &marks[0].1, first);
    assert!((bottom - y50).abs() < 0.5, "3D: {bottom} vs {y50}");
    // Below the second bar's lower edge on its lane, it is not picked.
    let face = -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let below = [f64::from(css[0] + css[2] / 2.0), y50 + 12.0];
    let hit = pick_at(&v, on_screen(&v, below, 1.0 + face));
    assert_ne!(hit.map(|h| h.0), Some(format!("{:016x}", 0x5101)));
}

#[test]
fn a_partly_covered_pixel_of_a_faint_bar_is_picked_by_its_coverage() {
    // Review p2 r4 finding R1-3: the 1/512 cut-off applies to the fragment's alpha after its
    // pixel's coverage. A bar at 2/255 alpha at the front pose (the 2D shapes): 0.3 px outside its
    // edge its pixel is 20 % covered (discarded), 0.3 px inside 80 % (drawn).
    let face = 0.0;
    for (style, outside_picked) in [
        (
            r#"{"draw":"bars","fill":{"opacity":0.8,"gradient":"none"},"stack":null}"#,
            false,
        ),
        (r#"{"draw":"bars","fill":null,"stack":null}"#, true),
    ] {
        let v = front(&viewport(&spec(style), chunk(4515, 1, |_, _| 50.0), true));
        let marks = lane_marks(&v);
        let Some(OverlayShape::Rect { css, .. }) = marks[0].1.get(10).copied() else {
            panic!("no rect")
        };
        let y = f64::from(css[1] + css[3] / 2.0);
        let x1 = f64::from(css[0] + css[2]);
        let hit = |x: f64| pick_at(&v, on_screen(&v, [x, y], face)).is_some();
        assert!(hit(x1 - 0.3), "{style}: 80 % covered");
        assert_eq!(hit(x1 + 0.3), outside_picked, "{style}: 20 % covered");
    }
}

#[test]
fn overlapping_sprites_on_a_lane_show_and_pick_the_later_one() {
    // Review p2 r4 finding R4-1: two points 60 px wide about 22 px apart on one lane, at one
    // depth: the GPU draws the later over the earlier (`LessEqual`), so the later one is picked at
    // its centre (and at the earlier one's, which it covers).
    let nan = f64::NAN;
    let data = chunk(4516, 2, |s, k| {
        if s == 0 && (k == 10 || k == 11) {
            40.0
        } else if s == 1 && k == 30 {
            80.0
        } else {
            nan
        }
    });
    let v = viewport(
        &spec(r#"{"draw":"points","pointSize":60,"fill":null,"stack":null}"#),
        data,
        true,
    );
    let marks = lane_marks(&v);
    let discs: Vec<[f32; 2]> = marks[0]
        .1
        .iter()
        .filter_map(|s| match s {
            OverlayShape::Disc { centre, .. } => Some(*centre),
            _ => None,
        })
        .collect();
    assert_eq!(discs.len(), 3);
    for c in &discs[..2] {
        let q = on_screen(&v, [f64::from(c[0]), f64::from(c[1])], 0.0);
        let hit = pick_at(&v, q);
        assert_eq!(hit.map(|h| h.1), Some(T0 + STEP_MS * 11.0), "at {c:?}");
    }
}

#[test]
fn a_stacks_full_member_count_is_part_of_its_chunks_identity() {
    // Review p2 r4 finding New 2: caps of 1 and 1 025 stack different members of the same source:
    // their chunks' ids differ.
    let data = chunk(4517, 1100, |s, k| 1.0 + (s + k) as f64 % 3.0);
    let json = spec(r#"{"fill":null,"stack":{"mode":"normal","group":"A"}}"#);
    let id = |cap: u32| {
        let mut v = viewport(&json, data.clone(), false);
        if let VisSpec::Line(l) = &mut v.spec {
            l.max_series = cap;
        }
        build_frame(&v).pick.map(|p| p.chunk.id)
    };
    let (a, b) = (id(1), id(1025));
    assert!(a.is_some() && b.is_some());
    assert_ne!(a, b, "caps 1 and 1025");
}

#[test]
fn a_split_charts_filled_bands_stand_on_their_own_stack_bases() {
    // Review p2 r4 finding R4-2: two equal members of a percent stack on the left, a series on
    // the right: the second band runs from 50 % to 100 %, never from the floor, in 2D and 3D.
    let stack = r#""fill":{"opacity":40,"gradient":"none"},"stack":{"mode":"percent","group":"A"}"#;
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{"0000000000005102":{{{stack},"axis":"right"}}}},"style":{{{stack}}}}}"#
    );
    let data = chunk(4518, 3, |s, _| [10.0, 10.0, 7.0][s]);
    for three_d in [false, true] {
        let v = viewport(&json, data.clone(), three_d);
        let Some(stage) = build_frame(&v).stage else {
            panic!("no stage")
        };
        let (top, y50, floor) = (
            stage.plot.y,
            stage.plot.y + stage.plot.height / 2.0,
            stage.plot.y + stage.plot.height,
        );
        let fill: Vec<dash_marks::FillVertex> = build_frame(&v)
            .list
            .items
            .iter()
            .find_map(|i| match i {
                MarkItem::Fill { vertices, .. } => Some(vertices.to_vec()),
                _ => None,
            })
            .unwrap_or_default();
        assert!(fill.len() >= 6, "{three_d}: a fill");
        let near = |a: f32, b: f64| (f64::from(a) - b).abs() < 0.5;
        for tri in fill.chunks(3) {
            let at_top = tri.iter().any(|p| near(p.pos[1], top));
            let at_floor = tri.iter().any(|p| near(p.pos[1], floor));
            assert!(
                !(at_top && at_floor),
                "{three_d}: a band from the floor to 100 %: {tri:?}"
            );
        }
        // The second band's lower edge at 50 %.
        assert!(
            fill.iter().any(|p| near(p.pos[1], top)) && fill.iter().any(|p| near(p.pos[1], y50)),
            "{three_d}: the bands meet at 50 %"
        );
    }
}

#[test]
fn a_stacks_axis_partition_is_part_of_its_chunks_identity() {
    // Code review p2 r5 (R5-2): the same source and cap, the one right-axis series moved from
    // series 1 to series 2: different stacks, different ids.
    let data = chunk(4519, 5, |s, k| 1.0 + (s + k) as f64 % 4.0);
    let id = |right: u64| {
        let stack = r#""fill":null,"stack":{"mode":"normal","group":"A"}"#;
        let json = format!(
            r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{"{right:016x}":{{{stack},"axis":"right"}}}},"style":{{{stack}}}}}"#
        );
        build_frame(&viewport(&json, data.clone(), false))
            .pick
            .map(|p| p.chunk.id)
    };
    let (a, b) = (id(0x5101), id(0x5102));
    assert!(a.is_some() && b.is_some());
    assert_ne!(a, b, "series 1 or series 2 on the right");
}

#[test]
fn a_wide_selected_and_hovered_stroke_is_picked_across_its_presented_width() {
    // Code review p2 r5 (R2 New 2): a 10 px stroke on the selected front lane of the waterfall,
    // fully hovered, has a radius of 10 / 2 × 1.5 × 1.5 = 11.25 px: 9 px off its centre it is
    // drawn and picked.
    let json = spec(r#"{"width":10,"fill":null,"stack":null}"#);
    let mut v = viewport(&json, chunk(4520, 2, |s, _| 20.0 + 50.0 * s as f64), true);
    v.selection = Arc::new(dash_scene::SelectionIn {
        keys: vec![0x5100],
        from_ms: None,
        to_ms: None,
    });
    let Some(stage) = build_frame(&v).stage else {
        panic!("no stage")
    };
    let p = &stage.plot;
    let y20 = p.y + p.height * (1.0 - 20.0 / 70.0);
    let c = on_screen(&v, [p.x + p.width / 2.0, y20], 0.0);
    let Some(snap) = build_frame(&v).pick else {
        panic!("no pick")
    };
    let pick = |hover: Option<(u32, f32)>, q: glam::DVec2| {
        let view = dash_scene::hover::PickView {
            hover,
            ..dash_scene::hover::PickView::at(1.0)
        };
        pick_item_3d(&snap, &v.camera, &view, CSS, q.x, q.y).map(|HoverItem::Point { key, .. }| key)
    };
    let off = c + glam::DVec2::new(0.0, 9.0);
    assert_eq!(
        pick(Some((0, 1.0)), off),
        Some(format!("{:016x}", 0x5100)),
        "9 px off the hovered stroke"
    );
}

//! unit:lanes-2000 (#69 Part 1, plan §4.5a, §5; VIZ-147, VIZ-085): a line of 2 000 seeded series
//! draws 500 in 2D (the interim cap, ADR-0014 §4) and every one of them in 3D and while morphing,
//! each on its own lane; the lanes past the 2D cap fade in over p ∈ [0.5, 1], so p = 0 is the 2D
//! picture (T27-011).
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::MarkItem;
use dash_scene::{
    Band, Camera, LineSpec, MorphCamera, OrbitCamera, PlotCamera, Range64, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame, lane_alpha,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const SERIES: u64 = 2_000;

/// 2 000 series of 60 samples, seeded (seed 69): a sine per series with its own phase.
fn chunk() -> dash_wire::Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(69));
    let ts: Vec<f64> = (0..60).map(|k| T0 + 60_000.0 * f64::from(k)).collect();
    let mut state = 69u64;
    for s in 0..SERIES {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        let phase = (state >> 33) as f64 / f64::from(u32::MAX >> 1);
        let vs: Vec<f64> = (0..60)
            .map(|k| 50.0 + 40.0 * (f64::from(k) / 9.0 + phase * std::f64::consts::TAU).sin())
            .collect();
        let meta = SeriesMeta {
            key_hash: 0x6900_0000_0000_0000 | s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    b.finish()
}

fn viewport(camera: Camera, p: f64) -> Viewport {
    let spec = VisSpec::Line(LineSpec::new(Unit::None));
    Viewport {
        id: 1,
        frame_id: None,
        css: Size64 {
            w: 1118.0,
            h: 480.0,
        },
        dpr: 1.0,
        theme: Theme::Dark,
        camera,
        spec,
        data: Some(Arc::new(chunk())),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p,
            ..ViewInputs::default()
        },
    }
}

fn window() -> Range64 {
    Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    }
}

fn plot_cam() -> PlotCamera {
    PlotCamera::idle(window(), &VisSpec::Line(LineSpec::new(Unit::None)))
}

/// The lanes and the fade start of the frame's Line items, series by series.
fn lanes_of(v: &Viewport) -> (Vec<u16>, u32, u32) {
    let b = build_frame(v);
    let mut lanes = Vec::new();
    let mut fade_from = u32::MAX;
    let mut series = 0;
    for i in &b.list.items {
        if let MarkItem::Line {
            series: s,
            lanes: l,
            depth,
            ..
        } = i
        {
            series += s.end - s.start;
            fade_from = fade_from.min(depth.fade_from);
            match l {
                Some(l) => lanes.extend_from_slice(l),
                None => lanes.extend(std::iter::repeat_n(0, (s.end - s.start) as usize)),
            }
        }
    }
    (lanes, series, fade_from)
}

#[test]
fn two_d_draws_the_interim_cap() {
    let v = viewport(Camera::Plot2D(plot_cam()), 0.0);
    let b = build_frame(&v);
    let s = b.summary.unwrap_or_else(|| panic!("no summary"));
    assert_eq!((s.series_shown, s.series_total), (500, 2_000));
    let (lanes, series, _) = lanes_of(&v);
    assert_eq!(series, 500);
    assert!(lanes.iter().all(|l| *l == 0), "2D has no lanes");
}

#[test]
fn every_series_has_its_lane_in_3d() {
    let to = OrbitCamera::default_pose(plot_cam(), 1060.0 / 400.0, 1.0);
    for p in [0.25, 0.5, 0.75, 1.0] {
        let camera = if p < 1.0 {
            Camera::Morph(MorphCamera {
                from: plot_cam(),
                to,
                t: p,
            })
        } else {
            Camera::Orbit3D(to)
        };
        let v = viewport(camera, p);
        let (lanes, series, fade_from) = lanes_of(&v);
        assert_eq!(series, 2_000, "p = {p}: series drawn");
        let mut distinct = lanes.clone();
        distinct.sort_unstable();
        distinct.dedup();
        assert_eq!(distinct.len(), 2_000, "p = {p}: distinct lanes");
        if p >= 1.0 {
            assert_eq!(distinct, (0..2_000).collect::<Vec<u16>>(), "lanes 0–1 999");
        }
        assert_eq!(fade_from, 500, "p = {p}: the lanes past the 2D cap fade");
        let s = build_frame(&v)
            .summary
            .unwrap_or_else(|| panic!("no summary"));
        assert_eq!(s.series_shown, 2_000, "p = {p}: shown");
    }
}

#[test]
fn lanes_past_the_cap_fade_in_over_the_second_half() {
    for p in [0.0, 0.25, 0.5] {
        assert_eq!(lane_alpha(500, 500, p), 0.0, "p = {p}");
        assert_eq!(lane_alpha(1_999, 500, p), 0.0, "p = {p}");
        assert_eq!(lane_alpha(499, 500, p), 1.0, "p = {p}");
    }
    assert!(lane_alpha(500, 500, 0.75) > 0.0 && lane_alpha(500, 500, 0.75) < 1.0);
    assert_eq!(lane_alpha(1_999, 500, 1.0), 1.0);
}

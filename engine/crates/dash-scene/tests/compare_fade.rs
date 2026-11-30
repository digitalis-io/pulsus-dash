//! The ribbon-to-lanes crossfade of a single series in 3D (#69 Part 1, plan §4.5; T27 §4.3): when
//! both comparisons settle, the ribbon fades out while the main line's plain form and the −1d and
//! −7d lanes fade in over the 150 ms, so the transition never drops the ribbon at its start.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::MarkItem;
use dash_scene::{
    Band, Camera, Comparison, ComparisonState, LineSpec, OrbitCamera, PlotCamera, Range64, Size64,
    Theme, ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

fn chunk(id: u64, base: f64) -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(id));
    let ts: Vec<f64> = (0..60).map(|k| T0 + 60_000.0 * f64::from(k)).collect();
    let vs: Vec<f64> = (0..60).map(|k| base + f64::from(k % 7)).collect();
    let meta = SeriesMeta {
        key_hash: 0x6900_0000_0000_00c1,
        labels: vec![("pod".into(), "a".into())].into(),
    };
    if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
        panic!("{e}");
    }
    Arc::new(b.finish())
}

fn viewport(fade: Option<f64>) -> Viewport {
    let window = Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    };
    let spec = VisSpec::Line(LineSpec::new(Unit::None));
    let plot = PlotCamera::idle(window, &spec);
    Viewport {
        id: 1,
        frame_id: None,
        css: Size64 {
            w: 1000.0,
            h: 400.0,
        },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Orbit3D(OrbitCamera::default_pose(plot, 2.5, 0.25)),
        spec,
        data: Some(chunk(1, 10.0)),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p: 1.0,
            comparison: Arc::from([
                Comparison {
                    offset_days: 1,
                    state: ComparisonState::Ready,
                    data: Some(chunk(2, 9.0)),
                },
                Comparison {
                    offset_days: 7,
                    state: ComparisonState::Ready,
                    data: Some(chunk(3, 8.0)),
                },
            ]),
            compare_fade: fade,
            ..ViewInputs::default()
        },
    }
}

/// (lane, ribbon, alpha) of each Line item.
fn lines(v: &Viewport) -> Vec<(u16, bool, f32)> {
    build_frame(v)
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { lanes, depth, .. } => Some((
                lanes.as_ref().and_then(|l| l.first().copied()).unwrap_or(0),
                depth.ribbon,
                depth.alpha,
            )),
            _ => None,
        })
        .collect()
}

#[test]
fn the_ribbon_fades_out_as_the_lanes_fade_in() {
    for k in [0.0, 0.25, 0.5, 0.75] {
        let l = lines(&viewport(Some(k)));
        let ribbon: Vec<_> = l.iter().filter(|x| x.0 == 0 && x.1).collect();
        assert_eq!(
            ribbon.len(),
            1,
            "k = {k}: the ribbon stays during the crossfade: {l:?}"
        );
        assert!(
            (ribbon[0].2 - (1.0 - k as f32)).abs() < 1e-6,
            "k = {k}: ribbon alpha {l:?}"
        );
        let plain: Vec<_> = l.iter().filter(|x| x.0 == 0 && !x.1).collect();
        assert_eq!(plain.len(), 1, "k = {k}: the main line's plain form: {l:?}");
        assert!(
            (plain[0].2 - k as f32).abs() < 1e-6,
            "k = {k}: plain alpha {l:?}"
        );
        let lanes: Vec<_> = l.iter().filter(|x| x.0 != 0).collect();
        assert_eq!(lanes.len(), 2, "k = {k}: both comparison lanes");
        assert!(
            lanes.iter().all(|x| (x.2 - k as f32).abs() < 1e-6),
            "k = {k}: lane alpha {l:?}"
        );
    }
}

#[test]
fn after_the_crossfade_only_the_lanes_remain() {
    let l = lines(&viewport(None));
    assert!(l.iter().all(|x| !x.1), "no ribbon once settled: {l:?}");
    assert!(l.iter().all(|x| x.2 == 1.0), "full alpha: {l:?}");
    assert_eq!(l.len(), 3);
}

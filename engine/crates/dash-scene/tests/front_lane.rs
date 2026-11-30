//! The front lane of the line's 3D waterfall (owner direction, #69 Part 1; T27 §4.3, VIZ-085): the
//! selected series, or the first, is drawn bright and emphasised (the selection's matched style);
//! the other lanes are the lower-contrast unmatched ones. 2D without a selection keeps no emphasis.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::MarkItem;
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, Range64, SelectionIn, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

fn chunk() -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(5));
    let ts: Vec<f64> = (0..60).map(|k| T0 + 60_000.0 * f64::from(k)).collect();
    for s in 0..4u64 {
        let vs: Vec<f64> = (0..60).map(|k| f64::from(k % 9) + s as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x6900_0000_0000_00d0 + s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

fn viewport(three_d: bool, keys: &[&str]) -> Viewport {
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
        camera: if three_d {
            Camera::Orbit3D(OrbitCamera::oblique_pose(plot, 2.5, 0.72))
        } else {
            Camera::Plot2D(plot)
        },
        spec,
        data: Some(chunk()),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::new(SelectionIn::new(keys.iter().copied(), None, None)),
        fit: None,
        fade: None,
        view: ViewInputs {
            p: if three_d { 1.0 } else { 0.0 },
            ..ViewInputs::default()
        },
    }
}

fn emphasis(v: &Viewport) -> Option<Vec<bool>> {
    build_frame(v).list.items.iter().find_map(|i| match i {
        MarkItem::Line { emphasis, .. } => Some(emphasis.as_ref().map(|e| e.matched.clone())),
        _ => None,
    })?
}

#[test]
fn the_first_series_is_the_front_lane_by_default() {
    assert_eq!(
        emphasis(&viewport(true, &[])),
        Some(vec![true, false, false, false])
    );
}

#[test]
fn the_selected_series_is_the_front_lane() {
    assert_eq!(
        emphasis(&viewport(true, &["69000000000000d2"])),
        Some(vec![false, false, true, false])
    );
}

#[test]
fn two_d_without_a_selection_has_no_emphasis() {
    assert_eq!(emphasis(&viewport(false, &[])), None);
}

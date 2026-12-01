//! The front lane of the line's 3D waterfall (owner direction, #69 Part 1; T27 §4.3, VIZ-085): the
//! selected series', or the first's, lane is drawn bright at full width; the other lanes are thin
//! and lower-contrast (the Line item's `LineDepth::front_lane`). 2D has no front lane.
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
        stacked: None,
        view: ViewInputs {
            p: if three_d { 1.0 } else { 0.0 },
            ..ViewInputs::default()
        },
    }
}

/// (front lane, the item's lanes) of the first Line item.
fn front(v: &Viewport) -> (u32, Vec<u16>) {
    build_frame(v)
        .list
        .items
        .iter()
        .find_map(|i| match i {
            MarkItem::Line { lanes, depth, .. } => {
                Some((depth.front_lane, lanes.clone().unwrap_or_default()))
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no line"))
}

#[test]
fn the_first_series_is_the_front_lane_by_default() {
    let (f, lanes) = front(&viewport(true, &[]));
    assert_eq!(Some(f), lanes.first().map(|l| u32::from(*l)));
}

#[test]
fn the_selected_series_is_the_front_lane() {
    let (f, lanes) = front(&viewport(true, &["69000000000000d2"]));
    assert_eq!(Some(f), lanes.get(2).map(|l| u32::from(*l)));
    // The 3D form keeps every series' own lane (no selection passes in 3D).
    let mut d = lanes.clone();
    d.sort_unstable();
    d.dedup();
    assert_eq!(d.len(), 4);
}

#[test]
fn two_d_has_no_front_lane() {
    assert_eq!(front(&viewport(false, &[])).0, u32::MAX);
}

#[test]
fn the_selected_series_moves_to_the_front_depth_and_the_others_keep_their_order() {
    let (f, lanes) = front(&viewport(true, &["69000000000000d2"]));
    // Series 2 at the front (lane 0); 0 and 1 one lane back each; 3 where it was.
    assert_eq!(lanes, vec![1, 2, 0, 3]);
    assert_eq!(f, 0);
    // No selection: the natural order.
    assert_eq!(front(&viewport(true, &[])).1, vec![0, 1, 2, 3]);
}

#[test]
fn lane_positions_move_from_the_old_order_to_the_new() {
    use dash_scene::depth::lane_position;
    // From front series 0 (natural order) to front series 2: lanes [1, 2, 0, 3] at k = 1.
    for (n, old) in [(0u32, 2.0), (1, 0.0), (2, 1.0), (3, 3.0)] {
        assert_eq!(lane_position(n, 0, 2, 0.0), old, "lane {n} at k = 0");
        assert_eq!(
            lane_position(n, 0, 2, 1.0),
            f64::from(n),
            "lane {n} at k = 1"
        );
        let mid = lane_position(n, 0, 2, 0.5);
        assert!(
            (mid - 0.5 * (old + f64::from(n))).abs() < 1e-12,
            "lane {n} halfway"
        );
    }
    // From front series 3 back to front series 1.
    // Old order (front 3): series 3 → 0, 0 → 1, 1 → 2, 2 → 3. New (front 1): 1 → 0, 0 → 1, 2 → 2, 3 → 3.
    let old_of = |series: u32| match series {
        3 => 0.0,
        s => f64::from(s + 1),
    };
    for (n, series) in [(0u32, 1u32), (1, 0), (2, 2), (3, 3)] {
        assert_eq!(lane_position(n, 3, 1, 0.0), old_of(series), "lane {n}");
    }
}

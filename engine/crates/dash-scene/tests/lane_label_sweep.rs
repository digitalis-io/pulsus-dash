//! A regression for the front lane's label disappearing at some camera positions (owner bug on
//! PR #522): the front lane's label, and a hovered lane's, is drawn and wholly on the canvas at
//! every orbit of the perspective view (24 yaw and pitch positions) and in the fixed waterfall, at
//! 4 and 45 lanes, in both label options. Along the lanes it reads upright and left to right in
//! its plane, or faces the camera where its plane cannot be read; it is never hidden.
mod common;

use std::sync::Arc;

use common::T0;
use dash_scene::lane_labels::{Orientation, hover_label, lane_frame, screen_box};
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, Range64, Size64, Theme, ViewInputs, Viewport,
    VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const CSS: Size64 = Size64 {
    w: 1200.0,
    h: 700.0,
};

fn chunk(n: u64) -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x5e1));
    let ts: Vec<f64> = (0..40).map(|k| T0 + 90_000.0 * f64::from(k)).collect();
    for s in 0..n {
        let vs: Vec<f64> = (0..40).map(|k| f64::from(k % 6) + (s % 5) as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x5e10 + s,
            labels: vec![("pod".into(), format!("checkout-{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

/// The viewport of `n` lanes in `look` (true: perspective), labels `labels`, at rest in 3D.
fn viewport(n: u64, floor: bool, labels: Orientation) -> Viewport {
    let mut spec = LineSpec::new(Unit::None);
    spec.lane_labels = labels;
    let spec = VisSpec::Line(spec);
    let plot = PlotCamera::idle(
        Range64 {
            lo: T0,
            hi: T0 + 3_600_000.0,
        },
        &spec,
    );
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: CSS,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot),
        spec,
        data: Some(chunk(n)),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p: 1.0,
            ..ViewInputs::default()
        },
    };
    let st = build_frame(&v).stage.unwrap_or_else(|| panic!("no stage"));
    let a = st.plot.width / st.plot.height;
    v.camera = Camera::Orbit3D(if floor {
        OrbitCamera::floor_pose(plot, a, st.box_depth)
    } else {
        OrbitCamera::oblique_pose(plot, a, st.box_depth)
    });
    v
}

fn inside(b: [f64; 4]) -> bool {
    b[0] >= 0.0 && b[1] >= 0.0 && b[2] <= CSS.w && b[3] <= CSS.h
}

/// The 24 cameras of the sweep: 8 yaws by 3 pitches about the perspective pose (or the waterfall
/// pose alone, which is fixed).
fn cameras(v: &Viewport, floor: bool) -> Vec<Camera> {
    let Camera::Orbit3D(o) = v.camera else {
        panic!("not 3D")
    };
    if !floor {
        return vec![v.camera];
    }
    let mut out = Vec::new();
    for yaw in (0..8).map(|k| -180.0 + 45.0 * f64::from(k)) {
        for pitch in [-10.0, 20.0, 60.0] {
            let mut c = o;
            c.yaw = f64::to_radians(yaw);
            c.pitch = f64::to_radians(pitch);
            out.push(Camera::Orbit3D(c));
        }
    }
    out
}

#[test]
fn the_front_lane_label_shows_whole_at_every_camera_position() {
    for lanes in [4u64, 45] {
        for floor in [true, false] {
            for labels in [Orientation::Along, Orientation::Facing] {
                let v = viewport(lanes, floor, labels);
                let p3 = build_frame(&v)
                    .pick
                    .and_then(|p| p.three_d.clone())
                    .unwrap_or_else(|| panic!("no 3D layout"));
                let front = p3.labels.iter().find(|l| l.lane == 0).unwrap_or_else(|| {
                    panic!("{lanes} {floor} {labels:?}: the front lane unlabelled")
                });
                // A hovered deep lane, labelled or not, gets its label too.
                let deep = p3.items[0].chunk.series[(lanes - 1) as usize].key_hash;
                let hovered =
                    hover_label(&p3, deep, Theme::Dark).unwrap_or_else(|| panic!("no hover label"));
                let cams = cameras(&v, floor);
                assert_eq!(cams.len(), if floor { 24 } else { 1 });
                for (k, cam) in cams.iter().enumerate() {
                    let what = format!("{lanes} lanes, floor {floor}, {labels:?}, camera {k}");
                    let b = screen_box(cam, CSS, &p3.plot, p3.spacing, labels, 0.0, front.width)
                        .unwrap_or_else(|| panic!("{what}: hidden"));
                    assert!(inside(b), "{what}: off the canvas: {b:?}");
                    let h = screen_box(
                        cam,
                        CSS,
                        &p3.plot,
                        p3.spacing,
                        labels,
                        f64::from(hovered.lane),
                        dash_axes::labels::measure(&hovered.text),
                    )
                    .unwrap_or_else(|| panic!("{what}: the hovered label hidden"));
                    assert!(inside(h), "{what}: the hovered label off the canvas: {h:?}");
                    // In its plane it reads upright and left to right, never mirrored.
                    if labels == Orientation::Along
                        && let Some((base, ex, ey)) =
                            lane_frame(cam, CSS, &p3.plot, p3.spacing, 0.0)
                    {
                        let vp = cam.view_proj_in(CSS, &p3.plot);
                        let at = |p: glam::DVec3| {
                            let q = vp * p.extend(1.0);
                            glam::DVec2::new(q.x / q.w, -q.y / q.w)
                        };
                        let (sx, sy) = (at(base + ex) - at(base), at(base + ey) - at(base));
                        assert!(
                            sx.x > 0.0 && sy.y > 0.0 && sx.perp_dot(sy) > 0.0,
                            "{what}: mirrored or upside down: {sx:?} {sy:?}"
                        );
                    }
                }
            }
        }
    }
}

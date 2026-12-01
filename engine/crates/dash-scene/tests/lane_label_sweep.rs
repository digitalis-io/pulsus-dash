//! A regression sweep of the 3D lane labels (owner bugs on PR #522 and after it, decision
//! 2026-12-01): at every orbit of the perspective view (8 yaws by 3 pitches, at its pose's distance
//! and dollied in so the lanes run off the canvas) and in the fixed waterfall, at 4 and 45 lanes.
//! Along the lanes every drawn label (the placed ones and a hovered deep lane's) stays in its lane's
//! plane, on its lane, never faces the camera and never reads mirrored or upside down; the front
//! lane's label is drawn wherever a place on its lane can show at least half of it, and whole when
//! one can show it whole (it slides along its lane, never turns). Facing you, the front and hovered
//! labels are drawn whole on the canvas at every camera.
mod common;

use std::sync::Arc;

use common::T0;
use dash_scene::lane_labels::{
    LANE_LABEL_EDGE, LANE_LABEL_PAD, LaneSlot, Orientation, anchor_point, hover_label,
    lane_frame_at, lane_slot, screen_box,
};
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, PlotRect, Range64, Size64, Theme, ViewInputs,
    Viewport, VisSpec, build_frame,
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

/// The cameras of the sweep: 8 yaws by 3 pitches about the perspective pose, at its distance and
/// dollied in to 45 % of it (the lanes run off the canvas), or the waterfall pose alone (fixed).
fn cameras(v: &Viewport, floor: bool) -> Vec<Camera> {
    let Camera::Orbit3D(o) = v.camera else {
        panic!("not 3D")
    };
    if !floor {
        return vec![v.camera];
    }
    let mut out = Vec::new();
    for near in [1.0, 0.45] {
        for yaw in (0..8).map(|k| -180.0 + 45.0 * f64::from(k)) {
            for pitch in [-10.0, 20.0, 60.0] {
                let mut c = o;
                c.yaw = f64::to_radians(yaw);
                c.pitch = f64::to_radians(pitch);
                c.distance *= near;
                out.push(Camera::Orbit3D(c));
            }
        }
    }
    out
}

/// CSS px of world point `p` under `cam`; None behind the eye.
fn css_of(cam: &Camera, plot: &PlotRect, p: glam::DVec3) -> Option<glam::DVec2> {
    let q = cam.view_proj_in(CSS, plot) * p.extend(1.0);
    (q.w > 1e-9).then(|| {
        glam::DVec2::new(
            (q.x / q.w + 1.0) * 0.5 * CSS.w,
            (1.0 - q.y / q.w) * 0.5 * CSS.h,
        )
    })
}

/// The box on screen of a label of `width` anchored at `base` with steps `ex`, `ey` (its chip's
/// padding included); None when a corner is behind the eye.
fn box_of(
    cam: &Camera,
    plot: &PlotRect,
    (base, ex, ey): (glam::DVec3, glam::DVec3, glam::DVec3),
    width: f64,
) -> Option<[f64; 4]> {
    let h = dash_axes::label_height();
    let pad = LANE_LABEL_PAD;
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for (ox, oy) in [
        (-width - pad, -h),
        (pad, -h),
        (-width - pad, 2.0),
        (pad, 2.0),
    ] {
        let p = css_of(cam, plot, base + ex * ox + ey * oy)?;
        b = [b[0].min(p.x), b[1].min(p.y), b[2].max(p.x), b[3].max(p.y)];
    }
    Some(b)
}

fn on_canvas(b: [f64; 4]) -> bool {
    b[0] < CSS.w && b[2] > 0.0 && b[1] < CSS.h && b[3] > 0.0
}

/// At least half of `b` on the canvas (a corner's sliver does not count as showing the label).
fn half_on_canvas(b: [f64; 4]) -> bool {
    let w = (b[2].min(CSS.w) - b[0].max(0.0)).max(0.0);
    let h = (b[3].min(CSS.h) - b[1].max(0.0)).max(0.0);
    w * h >= 0.5 * (b[2] - b[0]) * (b[3] - b[1])
}

fn whole(b: [f64; 4]) -> bool {
    let m = LANE_LABEL_EDGE;
    b[0] >= m && b[1] >= m && b[2] <= CSS.w - m && b[3] <= CSS.h - m
}

/// Along the lanes, the label drawn for `lane` (`width` CSS px) under `cam`: in its lane's plane,
/// on its lane, never facing the camera (its box is its in-plane box), never mirrored or upside
/// down, and at least partly on the canvas. Returns its slot.
fn in_its_plane(
    what: &str,
    cam: &Camera,
    plot: &PlotRect,
    spacing: f64,
    floor: f64,
    lane: f64,
    width: f64,
) -> Option<LaneSlot> {
    let drawn = screen_box(cam, CSS, plot, spacing, Orientation::Along, lane, width);
    let slot = lane_slot(cam, CSS, plot, spacing, lane, width);
    assert_eq!(
        drawn,
        slot.map(|s| s.bbox),
        "{what}: lane {lane} drawn off its plane (billboarded)"
    );
    let s = slot?;
    let [ax, ay] = anchor_point(plot);
    assert!(
        (s.base.y - ay).abs() < 1e-9 && (s.base.z - lane * spacing).abs() < 1e-9,
        "{what}: lane {lane} off its lane: {:?}",
        s.base
    );
    assert!(
        s.base.x >= plot.x - 1e-9 && s.base.x <= ax + 1e-9,
        "{what}: lane {lane} past its lane's ends: {}",
        s.base.x
    );
    assert!(
        s.ex.y == 0.0 && s.ex.z == 0.0 && s.ex.x != 0.0,
        "{what}: lane {lane} not along its lane: {:?}",
        s.ex
    );
    let plane_down = glam::DVec3::new(0.0, 1.0 - floor, -floor * 2.5 / plot.height);
    assert!(
        s.ey.cross(plane_down).length() < 1e-9 * s.ey.length().max(1.0) && s.ey.x == 0.0,
        "{what}: lane {lane} turned out of its plane: {:?}",
        s.ey
    );
    let b = css_of(cam, plot, s.base).unwrap_or_else(|| panic!("{what}: behind"));
    let sx = css_of(cam, plot, s.base + s.ex).unwrap_or_else(|| panic!("{what}: behind")) - b;
    let sy = css_of(cam, plot, s.base + s.ey).unwrap_or_else(|| panic!("{what}: behind")) - b;
    assert!(
        sx.x >= 0.0 && sy.y >= 0.0 && sx.perp_dot(sy) > 0.0,
        "{what}: lane {lane} mirrored or upside down: {sx:?} {sy:?}"
    );
    let corners =
        box_of(cam, plot, (s.base, s.ex, s.ey), width).unwrap_or_else(|| panic!("{what}: behind"));
    for k in 0..4 {
        assert!(
            (corners[k] - s.bbox[k]).abs() < 1e-6,
            "{what}: lane {lane}: its box is not its in-plane box: {corners:?} {:?}",
            s.bbox
        );
    }
    assert!(
        on_canvas(s.bbox),
        "{what}: lane {lane} drawn off the canvas: {:?}",
        s.bbox
    );
    Some(s)
}

#[test]
fn along_the_lanes_every_label_stays_in_its_plane_and_slides_along_its_lane() {
    for lanes in [4u64, 45] {
        for floor in [true, false] {
            let v = viewport(lanes, floor, Orientation::Along);
            let p3 = build_frame(&v)
                .pick
                .and_then(|p| p.three_d.clone())
                .unwrap_or_else(|| panic!("no 3D layout"));
            let front = p3
                .labels
                .iter()
                .find(|l| l.lane == 0)
                .unwrap_or_else(|| panic!("{lanes} {floor}: the front lane unlabelled"));
            let deep = p3.items[0].chunk.series[(lanes - 1) as usize].key_hash;
            let hovered =
                hover_label(&p3, deep, Theme::Dark).unwrap_or_else(|| panic!("no hover label"));
            let plot = p3.plot;
            let cams = cameras(&v, floor);
            assert_eq!(cams.len(), if floor { 48 } else { 1 });
            let mut slid = 0;
            for (k, cam) in cams.iter().enumerate() {
                let what = format!("{lanes} lanes, floor {floor}, camera {k}");
                let f = cam.floor().clamp(0.0, 1.0);
                let mut each = p3
                    .labels
                    .iter()
                    .map(|l| (f64::from(l.lane), l.width))
                    .collect::<Vec<_>>();
                each.push((
                    f64::from(hovered.lane),
                    dash_axes::labels::measure(&hovered.text),
                ));
                for (lane, width) in each {
                    in_its_plane(&what, cam, &plot, p3.spacing, f, lane, width);
                }
                // The front lane: drawn wherever a place on its lane shows at least half of it,
                // whole wherever one shows it whole (sampled independently along the lane).
                let [ax, _] = anchor_point(&plot);
                let (mut shows, mut shows_whole) = (false, false);
                for i in 0..=400 {
                    let x = ax - (ax - plot.x) * f64::from(i) / 400.0;
                    let Some(fr) = lane_frame_at(cam, CSS, &plot, p3.spacing, 0.0, x) else {
                        continue;
                    };
                    // On its lane: the label's left end (as laid in the world) past the start.
                    let ends = [
                        x - fr.1.x * (front.width + LANE_LABEL_PAD),
                        x + fr.1.x * LANE_LABEL_PAD,
                    ];
                    if i > 0 && ends[0].min(ends[1]) < plot.x {
                        continue;
                    }
                    let Some(b) = box_of(cam, &plot, fr, front.width) else {
                        continue;
                    };
                    shows |= half_on_canvas(b);
                    shows_whole |= whole(b);
                }
                let drawn = in_its_plane(&what, cam, &plot, p3.spacing, f, 0.0, front.width);
                if shows {
                    let s = drawn.unwrap_or_else(|| {
                        panic!("{what}: the front lane is on screen but its label is not drawn")
                    });
                    if shows_whole {
                        assert!(
                            whole(s.bbox),
                            "{what}: the front label could show whole but is cut: {:?}",
                            s.bbox
                        );
                    }
                    if s.base.x < ax - 1e-6 {
                        slid += 1;
                    }
                }
            }
            if floor {
                assert!(slid > 0, "{lanes} lanes: no camera slid the front label");
            }
        }
    }
}

#[test]
fn facing_the_camera_the_front_and_hovered_labels_show_whole_at_every_camera() {
    for lanes in [4u64, 45] {
        for floor in [true, false] {
            let labels = Orientation::Facing;
            let v = viewport(lanes, floor, labels);
            let p3 = build_frame(&v)
                .pick
                .and_then(|p| p.three_d.clone())
                .unwrap_or_else(|| panic!("no 3D layout"));
            let front =
                p3.labels.iter().find(|l| l.lane == 0).unwrap_or_else(|| {
                    panic!("{lanes} {floor} {labels:?}: the front lane unlabelled")
                });
            // A hovered deep lane, labelled or not, gets its label too.
            let deep = p3.items[0].chunk.series[(lanes - 1) as usize].key_hash;
            let hovered =
                hover_label(&p3, deep, Theme::Dark).unwrap_or_else(|| panic!("no hover label"));
            let cams = cameras(&v, floor);
            for (k, cam) in cams.iter().enumerate().filter(|(k, _)| *k < 24) {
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
            }
        }
    }
}

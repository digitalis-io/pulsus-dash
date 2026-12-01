//! unit:scene-3d (owner decision 2026-11-30; T27 §4.3): the 3D view's scene comes in with the
//! look. Its strength is 0 in 2D and at a front pose (the 2D picture, T27-011) and follows the
//! morph to the waterfall or the perspective view; the list carries the scene's tokens, the
//! waterfall's depth palette and selected colour, and the halo unless the spec turns it off
//! (forced colours). The floor is a faint accent-tinted plane with its grid in the scene's cool
//! hue; the axis labels and ticks take the scene's label colour.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::MarkItem;
use dash_marks::desc::{GlowBlend, waterfall_lanes};
use dash_scene::camera::{MorphCamera, Projection};
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, Range64, Size64, Theme, ViewInputs, Viewport,
    VisSpec, build_frame,
};
use dash_tokens::{ColourRole, colour};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

fn window() -> Range64 {
    Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    }
}

fn plot_cam() -> PlotCamera {
    PlotCamera::idle(window(), &VisSpec::Line(LineSpec::new(Unit::None)))
}

fn chunk(n: u64) -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x5ce));
    let ts: Vec<f64> = (0..60).map(|k| T0 + 60_000.0 * f64::from(k)).collect();
    for s in 0..n {
        let vs: Vec<f64> = (0..60).map(|k| f64::from(k % 7) + s as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x5ce0 + s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

fn viewport(camera: Camera, theme: Theme, spec: LineSpec) -> Viewport {
    let three_d = !matches!(camera, Camera::Plot2D(_));
    Viewport {
        id: 1,
        frame_id: None,
        css: Size64 {
            w: 1000.0,
            h: 400.0,
        },
        dpr: 1.0,
        theme,
        camera,
        spec: VisSpec::Line(spec),
        data: Some(chunk(4)),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p: if three_d { 1.0 } else { 0.0 },
            ..ViewInputs::default()
        },
    }
}

fn oblique() -> Camera {
    Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam(), 2.5, 0.72))
}

fn front_ortho() -> Camera {
    let mut o = OrbitCamera::default_pose(plot_cam(), 2.5, 0.72);
    o.yaw = 0.0;
    o.pitch = 0.0;
    o.target = glam::DVec3::new(1.25, 0.5, 0.0);
    o.projection = Projection::Orthographic { half_height: 0.5 };
    Camera::Orbit3D(o)
}

#[test]
fn the_scene_comes_in_with_the_look_and_never_at_a_front_pose() {
    assert_eq!(Camera::Plot2D(plot_cam()).scene(), 0.0);
    assert_eq!(oblique().scene(), 1.0);
    let persp = Camera::Orbit3D(OrbitCamera::floor_pose(plot_cam(), 2.5, 0.72));
    assert_eq!(persp.scene(), 1.0);
    assert_eq!(
        front_ortho().scene(),
        0.0,
        "the front pose is the 2D picture"
    );
    let to = OrbitCamera::oblique_pose(plot_cam(), 2.5, 0.72);
    for t in [0.0, 0.4, 1.0] {
        let m = Camera::Morph(MorphCamera {
            from: plot_cam(),
            to,
            t,
        });
        assert_eq!(m.scene(), t, "the morph's t");
    }
}

#[test]
fn the_list_carries_the_scene_at_the_cameras_strength() {
    for theme in [Theme::Dark, Theme::Light] {
        let l = build_frame(&viewport(oblique(), theme, LineSpec::new(Unit::None))).list;
        let s = l.view.scene;
        assert_eq!(s.strength, 1.0);
        assert_eq!(s.top, colour(theme, ColourRole::SceneTop));
        assert_eq!(s.floor, colour(theme, ColourRole::SceneFloor));
        assert_eq!(s.vignette, colour(theme, ColourRole::SceneVignette));
        assert_eq!(s.grid, colour(theme, ColourRole::SceneGrid));
        assert_eq!(s.label, colour(theme, ColourRole::SceneLabel));
        assert_eq!(s.lift, colour(theme, ColourRole::SceneLift));
        let blend = if theme == Theme::Dark {
            GlowBlend::Add
        } else {
            GlowBlend::Over
        };
        assert_eq!(s.glow, Some(blend));
        assert_eq!(l.view.wf_lane, waterfall_lanes(theme));
        assert_eq!(
            l.view.wf_front,
            colour(theme, ColourRole::WaterfallSelected)
        );
        let flat = build_frame(&viewport(
            Camera::Plot2D(plot_cam()),
            theme,
            LineSpec::new(Unit::None),
        ))
        .list;
        assert_eq!(flat.view.scene.strength, 0.0, "2D has no scene");
        let front = build_frame(&viewport(front_ortho(), theme, LineSpec::new(Unit::None))).list;
        assert_eq!(front.view.scene.strength, 0.0, "a front pose has no scene");
    }
}

#[test]
fn the_waterfall_lanes_run_cyan_teal_blue_and_the_selected_lane_is_its_own_token() {
    let [near, mid, far] = waterfall_lanes(Theme::Dark);
    let a = (dash_tokens::opacity::WATERFALL_LANE * 255.0).round() as u8;
    for (c, role) in [
        (near, ColourRole::WaterfallNear),
        (mid, ColourRole::WaterfallMid),
        (far, ColourRole::WaterfallFar),
    ] {
        let t = colour(Theme::Dark, role).0;
        assert_eq!(c.0, [t[0], t[1], t[2], a]);
    }
    // Cyan (green and blue high), teal (green over blue), blue (blue well over green).
    assert!(near.0[1] > 200 && near.0[2] > 200, "{near:?}");
    assert!(mid.0[1] > mid.0[2], "{mid:?}");
    assert!(far.0[2] > far.0[1] + 80, "{far:?}");
    assert_eq!(
        colour(Theme::Dark, ColourRole::WaterfallSelected).0,
        [255, 255, 255, 255]
    );
}

#[test]
fn the_glow_is_off_when_the_spec_says_so() {
    let mut spec = LineSpec::new(Unit::None);
    spec.glow = false;
    let l = build_frame(&viewport(oblique(), Theme::Dark, spec)).list;
    assert_eq!(l.view.scene.glow, None);
    assert_eq!(l.view.scene.strength, 1.0, "the backdrop stays");
}

#[test]
fn the_spec_reads_glow_absent_as_on() {
    let on = VisSpec::from_json(r#"{"kind":"line","title":"t","unit":{"kind":"none"}}"#);
    let off =
        VisSpec::from_json(r#"{"kind":"line","title":"t","unit":{"kind":"none"},"glow":false}"#);
    match (on, off) {
        (Ok(VisSpec::Line(a)), Ok(VisSpec::Line(b))) => {
            assert!(a.glow);
            assert!(!b.glow);
        }
        other => panic!("{other:?}"),
    }
}

/// The Planes item's quads of a 3D list.
fn quads(camera: Camera) -> Vec<dash_marks::PlaneQuad> {
    build_frame(&viewport(camera, Theme::Dark, LineSpec::new(Unit::None)))
        .list
        .items
        .into_iter()
        .filter_map(|i| match i {
            MarkItem::Planes { quads } => Some(quads),
            _ => None,
        })
        .flatten()
        .collect()
}

#[test]
fn the_floor_is_a_faint_accent_plane_with_a_cool_grid() {
    let q = quads(oblique());
    let plane = colour(Theme::Dark, ColourRole::SceneFloorPlane);
    let floor: Vec<_> = q.iter().filter(|q| q.colour == plane).collect();
    assert_eq!(floor.len(), 1, "one floor plane");
    let f = floor[0];
    assert!(f.fade, "it fades in with the planes");
    assert!(f.u[0] > 100.0 && f.u[1] == 0.0 && f.v[2] > 0.0, "{f:?}");
    let grid = colour(Theme::Dark, ColourRole::SceneGrid);
    let lines = q.iter().filter(|q| q.colour == grid).count();
    assert!(
        lines >= 3,
        "the grid's depth lines in the scene hue: {lines}"
    );
    assert!(
        !q.iter()
            .any(|q| q.colour == colour(Theme::Dark, ColourRole::ChartGrid)),
        "no chart-grid on the floor"
    );
}

#[test]
fn the_axis_labels_and_ticks_take_the_scene_label_colour() {
    let l = build_frame(&viewport(oblique(), Theme::Dark, LineSpec::new(Unit::None))).list;
    let muted = colour(Theme::Dark, ColourRole::TextMuted);
    let runs: Vec<_> = l
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Text { runs, .. } => Some(runs),
            _ => None,
        })
        .flatten()
        .collect();
    let labels: Vec<_> = runs.iter().filter(|r| r.colour == muted).collect();
    assert!(labels.len() >= 6, "value and time labels: {}", labels.len());
    assert!(labels.iter().all(|r| r.scene), "every axis label");
    let ticks = quads(oblique())
        .into_iter()
        .filter(|q| q.scene)
        .collect::<Vec<_>>();
    assert!(ticks.len() >= 3, "the time ticks: {}", ticks.len());
    assert!(ticks.iter().all(|q| q.colour == muted && !q.fade));
}

/// The quads of a 3D list with a watch threshold at 3 and a failing one at 5, shown as `display`.
fn threshold_quads(display: dash_scene::ThresholdDisplay) -> Vec<dash_marks::PlaneQuad> {
    let mut spec = LineSpec::new(Unit::None);
    spec.threshold_display = display;
    spec.thresholds = vec![
        dash_scene::ThresholdLine {
            value: Some(3.0),
            state: dash_scene::ThresholdState::Watch,
            label: "Busy".into(),
        },
        dash_scene::ThresholdLine {
            value: Some(5.0),
            state: dash_scene::ThresholdState::Failing,
            label: "Saturated".into(),
        },
    ];
    build_frame(&viewport(oblique(), Theme::Dark, spec))
        .list
        .items
        .into_iter()
        .filter_map(|i| match i {
            MarkItem::Planes { quads } => Some(quads),
            _ => None,
        })
        .flatten()
        .collect()
}

#[test]
fn a_threshold_is_a_net_of_rules_with_no_fill() {
    // Owner decision 2026-12-01: an outline and a faint dashed grid in the state colour, no face.
    use dash_marks::PlaneRule;
    use dash_scene::forms::{NET_EDGE_ALPHA, NET_FRONT_W, NET_GRID_ALPHA};
    let q = threshold_quads(dash_scene::ThresholdDisplay::Lines);
    for role in [ColourRole::Watch, ColourRole::Failing] {
        let c = colour(Theme::Dark, role).0;
        let mine: Vec<_> = q
            .iter()
            .filter(|q| q.colour.0[..3] == c[..3] && q.fade)
            .collect();
        assert!(!mine.is_empty(), "{role:?}: a net");
        assert!(
            mine.iter().all(|q| q.rule != PlaneRule::Face),
            "{role:?}: no fill"
        );
        let front = mine
            .iter()
            .filter(|q| {
                q.rule
                    == PlaneRule::Solid {
                        width_css: NET_FRONT_W,
                    }
            })
            .count();
        assert_eq!(front, 1, "{role:?}: one front edge");
        let alpha = |a: f32| (a * 255.0).round() as u8;
        let edges = mine
            .iter()
            .filter(|q| q.colour.0[3] == alpha(NET_EDGE_ALPHA))
            .count();
        assert_eq!(edges, 3, "{role:?}: the side and back edges");
        let grid: Vec<_> = mine
            .iter()
            .filter(|q| matches!(q.rule, PlaneRule::Dashed { .. }))
            .collect();
        assert!(grid.len() >= 3, "{role:?}: the grid, {}", grid.len());
        assert!(
            grid.iter().all(|q| q.colour.0[3] == alpha(NET_GRID_ALPHA)),
            "{role:?}: a faint grid"
        );
        assert!(
            grid.iter().any(|q| q.u[2] > 0.0) && grid.iter().any(|q| q.u[0] > 0.0),
            "{role:?}: lines across the lanes and along time"
        );
    }
}

#[test]
fn threshold_areas_have_no_3d_slab_and_fade_out_of_the_front() {
    let q = threshold_quads(dash_scene::ThresholdDisplay::Areas);
    let watch = colour(Theme::Dark, ColourRole::Watch).0;
    let areas: Vec<_> = q.iter().filter(|q| q.colour.0[..3] == watch[..3]).collect();
    assert!(!areas.is_empty(), "the 2D area on the front plane");
    assert!(
        areas.iter().all(|q| q.fade_out && !q.fade),
        "only the 2D picture's, fading out: {areas:?}"
    );
}

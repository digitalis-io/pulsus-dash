//! unit:lane-labels-place (owner bug 2026-12-03; T27 §4.3): the 3D lane labels stay on every lane
//! that can be read at every camera angle. Each region thins only as much as it needs (a crowded
//! far region never removes a near label), labels clash only when their quads as drawn (slanted in
//! their lane's planes) come within the gap, the set barely changes as the camera turns slowly,
//! a label fades out near its legibility limits instead of popping, the lanes beyond the 2D cap and
//! a late axis group are labelled, and "+N more" counts the lanes actually left unlabelled.
mod common;

use std::sync::Arc;

use common::T0;
use dash_scene::hover::Pick3d;
use dash_scene::lane_labels::{
    LANE_GAP_CSS, LabelsIn, LaneLabels, label_quad, lane_slot, place, quads_clash,
};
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
    let mut b = ChunkBuilder::explicit(ChunkId(0x91a));
    let ts: Vec<f64> = (0..40).map(|k| T0 + 90_000.0 * f64::from(k)).collect();
    for s in 0..n {
        let vs: Vec<f64> = (0..40).map(|k| f64::from(k % 6) + (s % 5) as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x91a0 + s,
            labels: vec![("pod".into(), format!("checkout-{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

/// `n` lanes at rest in 3D: the perspective floor (`floor`) or the waterfall.
fn viewport(n: u64, floor: bool, spec: LineSpec) -> Viewport {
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

fn p3_of(v: &Viewport) -> Pick3d {
    build_frame(v)
        .pick
        .and_then(|p| p.three_d.clone())
        .unwrap_or_else(|| panic!("no 3D layout"))
}

/// The labels placed for `cam` (the front lane always), `prev` the lanes labelled before.
fn place_at(p3: &Pick3d, cam: &Camera, prev: &[u16]) -> LaneLabels {
    place(&LabelsIn {
        items: &p3.items,
        camera: cam,
        css: CSS,
        plot: p3.plot,
        spacing: p3.spacing,
        always: &[0],
        names: &p3.names,
        orientation: p3.orientation,
        hovered: None,
        prev,
        texts: None,
    })
}

fn orbit(v: &Viewport) -> OrbitCamera {
    match v.camera {
        Camera::Orbit3D(o) => o,
        _ => panic!("not 3D"),
    }
}

/// Every drawn lane's label width, by lane.
fn widths(p3: &Pick3d) -> Vec<(u16, f64)> {
    let mut out = Vec::new();
    for it in &p3.items {
        for s in 0..it.shown.min(it.lanes.len()) {
            let name = dash_scene::lane_labels::lane_name(
                &p3.names,
                it.chunk.series[s].key_hash,
                &it.chunk.series[s].labels,
            );
            let text = dash_scene::lane_labels::middle_ellipsis(
                &name,
                dash_scene::lane_labels::max_label_css(),
            );
            out.push((it.lanes[s], dash_axes::labels::measure(&text)));
        }
    }
    out.sort_by_key(|(l, _)| *l);
    out
}

/// Maximal: every unlabelled lane that has a whole, readable place on its lane clashes with a
/// label (its quad within the gap of a labelled lane's quad). A region with room is labelled.
fn assert_maximal(what: &str, p3: &Pick3d, cam: &Camera, placed: &LaneLabels) {
    let quad = |lane: u16, w: f64| {
        label_quad(
            cam,
            CSS,
            &p3.plot,
            p3.spacing,
            p3.orientation,
            f64::from(lane),
            w,
        )
    };
    let mut labelled: Vec<[glam::DVec2; 4]> = placed
        .labels
        .iter()
        .filter_map(|l| quad(l.lane, l.width))
        .collect();
    // "+N more" takes its place as a label does.
    if placed.more > 0 {
        let w = dash_axes::labels::measure(&format!("+{} more", placed.more));
        let q = label_quad(
            cam,
            CSS,
            &p3.plot,
            p3.spacing,
            p3.orientation,
            f64::from(placed.more_lane),
            w,
        );
        labelled.extend(q);
    }
    for (lane, w) in widths(p3) {
        if placed.labels.iter().any(|l| l.lane == lane) {
            continue;
        }
        let Some(q) = quad(lane, w) else { continue };
        assert!(
            labelled.iter().any(|o| quads_clash(o, &q, LANE_GAP_CSS)),
            "{what}: lane {lane} has room but is unlabelled ({} labels)",
            placed.labels.len()
        );
    }
    // And no two labels clash.
    for (i, a) in labelled.iter().enumerate() {
        for b in &labelled[i + 1..] {
            assert!(
                !quads_clash(a, b, 0.0),
                "{what}: labels overlap: {a:?} {b:?}"
            );
        }
    }
}

#[test]
fn a_crowded_far_region_never_removes_near_labels() {
    // The perspective floor packs the far lanes; the near ones have room for every label.
    for n in [24u64, 60, 200] {
        let v = viewport(n, true, LineSpec::new(Unit::None));
        let p3 = p3_of(&v);
        let placed = place_at(&p3, &v.camera, &[]);
        assert_maximal(&format!("floor, {n} lanes"), &p3, &v.camera, &placed);
        // The near lanes thin less than the far ones (perspective gives them more room), where
        // one stride for the whole chart thinned them as much as the most crowded.
        let lanes: Vec<u16> = placed.labels.iter().map(|l| l.lane).collect();
        let gaps: Vec<u16> = lanes.windows(2).map(|w| w[1] - w[0]).collect();
        let (near, far) = (gaps[..3].iter().max(), gaps[gaps.len() - 3..].iter().max());
        assert!(
            near < far,
            "floor, {n} lanes: the near lanes thin as much as the far ones: {lanes:?}"
        );
    }
}

#[test]
fn every_lane_with_room_is_labelled_at_every_camera() {
    for n in [12u64, 45, 300] {
        for floor in [false, true] {
            let v = viewport(n, floor, LineSpec::new(Unit::None));
            let p3 = p3_of(&v);
            let o = orbit(&v);
            let mut cams = vec![v.camera];
            if floor {
                for yaw in [-60.0, -30.0, 0.0, 30.0, 60.0] {
                    for pitch in [10.0, 35.0] {
                        let mut c = o;
                        c.yaw = f64::to_radians(yaw);
                        c.pitch = f64::to_radians(pitch);
                        cams.push(Camera::Orbit3D(c));
                    }
                }
            }
            for (k, cam) in cams.iter().enumerate() {
                let placed = place_at(&p3, cam, &[]);
                assert_maximal(
                    &format!("{n} lanes, floor {floor}, camera {k}"),
                    &p3,
                    cam,
                    &placed,
                );
            }
        }
    }
}

#[test]
fn oriented_quads_clash_only_when_the_slanted_labels_come_close() {
    // Two labels slanted at 30°, one 20 px above the other: their axis-aligned boxes overlap but
    // the text does not come within the gap.
    let (c, s) = (30f64.to_radians().cos(), 30f64.to_radians().sin());
    let quad = |dy: f64| {
        let (w, h) = (160.0, 16.0);
        let x = glam::DVec2::new(c, -s);
        let y = glam::DVec2::new(s, c);
        let o = glam::DVec2::new(100.0, 300.0 + dy);
        [o, o + x * w, o + x * w + y * h, o + y * h]
    };
    let (a, b) = (quad(0.0), quad(28.0));
    let aabb = |q: &[glam::DVec2; 4]| {
        let xs = q.iter().map(|p| p.x);
        let ys = q.iter().map(|p| p.y);
        [
            xs.clone().fold(f64::MAX, f64::min),
            ys.clone().fold(f64::MAX, f64::min),
            xs.fold(f64::MIN, f64::max),
            ys.fold(f64::MIN, f64::max),
        ]
    };
    let (ba, bb) = (aabb(&a), aabb(&b));
    assert!(
        ba[0] < bb[2] && bb[0] < ba[2] && ba[1] < bb[3] && bb[1] < ba[3],
        "boxes overlap"
    );
    assert!(
        !quads_clash(&a, &b, LANE_GAP_CSS),
        "the slanted labels are apart"
    );
    // Closer than the gap (28 px apart vertically is 28 cos 30° ≈ 24 px across the text, 16 of
    // it the text's height): 19 px apart vertically leaves under 1 px between them.
    assert!(quads_clash(&a, &quad(19.0), LANE_GAP_CSS));
    assert!(quads_clash(&a, &quad(5.0), 0.0));
    // On the perspective floor turned 30°, the labels of every other lane are apart as drawn
    // while their padded boxes overlap: boxes alone thinned them to every 5th lane or more.
    let v = viewport(24, true, LineSpec::new(Unit::None));
    let p3 = p3_of(&v);
    let mut o = orbit(&v);
    o.yaw = 30f64.to_radians();
    let cam = Camera::Orbit3D(o);
    let ws = widths(&p3);
    let quad = |(lane, w): (u16, f64)| {
        label_quad(
            &cam,
            CSS,
            &p3.plot,
            p3.spacing,
            p3.orientation,
            f64::from(lane),
            w,
        )
    };
    let (mut boxes_only, mut pairs) = (0, 0);
    for i in 0..ws.len() - 2 {
        let (Some(qa), Some(qb)) = (quad(ws[i]), quad(ws[i + 2])) else {
            continue;
        };
        pairs += 1;
        let (a, b) = (aabb(&qa), aabb(&qb));
        let g = LANE_GAP_CSS;
        let boxes = a[0] - g < b[2] && b[0] - g < a[2] && a[1] - g < b[3] && b[1] - g < a[3];
        if boxes && !quads_clash(&qa, &qb, LANE_GAP_CSS) {
            boxes_only += 1;
        }
    }
    assert!(
        pairs > 10 && boxes_only * 4 >= pairs * 3,
        "{boxes_only} of {pairs} pairs clash only as boxes"
    );
    let placed = place_at(&p3, &cam, &[]);
    let lanes: Vec<u16> = placed.labels.iter().map(|l| l.lane).collect();
    assert!(
        lanes.windows(2).take(4).all(|w| w[1] - w[0] <= 2),
        "{lanes:?}"
    );
}

/// The labels' lanes placed at each step of a slow yaw sweep (feeding each step the last).
fn sweep(p3: &Pick3d, o: OrbitCamera, from: f64, to: f64, step: f64) -> Vec<Vec<u16>> {
    let mut prev: Vec<u16> = Vec::new();
    let mut out = Vec::new();
    let mut yaw = from;
    while yaw <= to + 1e-9 {
        let mut c = o;
        c.yaw = yaw.to_radians();
        let placed = place_at(p3, &Camera::Orbit3D(c), &prev);
        prev = placed.labels.iter().map(|l| l.lane).collect();
        out.push(prev.clone());
        yaw += step;
    }
    out
}

#[test]
fn the_labels_barely_change_as_the_camera_turns_slowly() {
    for n in [45u64, 200] {
        let v = viewport(n, true, LineSpec::new(Unit::None));
        let p3 = p3_of(&v);
        let o = orbit(&v);
        let base = o.yaw.to_degrees();
        let step = 0.25;
        let sets = sweep(&p3, o, base - 40.0, base + 40.0, step);
        let mut changes = 0usize;
        let mut worst = 0usize;
        for w in sets.windows(2) {
            let a: std::collections::BTreeSet<u16> = w[0].iter().copied().collect();
            let b: std::collections::BTreeSet<u16> = w[1].iter().copied().collect();
            let d = a.symmetric_difference(&b).count();
            changes += d;
            worst = worst.max(d);
        }
        let per_degree = changes as f64 / 80.0;
        assert!(
            per_degree <= 1.0,
            "{n} lanes: {per_degree:.2} label changes per degree (worst step {worst})"
        );
        assert!(
            worst <= 4,
            "{n} lanes: {worst} labels changed in one {step}° step"
        );
    }
}

#[test]
fn a_label_fades_out_near_its_legibility_limit_instead_of_popping() {
    // Pitch the floor down toward edge-on, a tenth of a degree a step: the front label's opacity
    // falls smoothly to 0 (sliding along its lane while a fully legible place is left).
    let v = viewport(6, true, LineSpec::new(Unit::None));
    let p3 = p3_of(&v);
    let o = orbit(&v);
    let w = widths(&p3)[0].1;
    let mut last: Option<f64> = None;
    let mut faded = 0;
    let mut hidden = 0;
    let mut pitch = 20.0;
    while pitch >= -30.0 {
        let mut c = o;
        c.pitch = f64::to_radians(pitch);
        let a = lane_slot(&Camera::Orbit3D(c), CSS, &p3.plot, p3.spacing, 0.0, w)
            .map_or(0.0, |s| s.alpha);
        if let Some(b) = last {
            assert!(
                (a - b).abs() <= 0.1,
                "pitch {pitch:.1}°: the label popped from {b:.2} to {a:.2}"
            );
        }
        if a > 0.0 && a < 1.0 {
            faded += 1;
        }
        if a == 0.0 {
            hidden += 1;
        }
        last = Some(a);
        pitch -= 0.1;
    }
    assert!(faded > 0, "no fade on the way to edge-on");
    assert!(hidden > 0, "edge-on is hidden");
}

#[test]
fn lanes_beyond_the_2d_cap_and_a_late_axis_group_are_labelled() {
    let mut spec = LineSpec::new(Unit::None);
    spec.max_series = 4;
    let v = viewport(30, false, spec);
    let p3 = p3_of(&v);
    let drawn: usize = p3.items.iter().map(|it| it.shown.min(it.lanes.len())).sum();
    assert_eq!(drawn, 30, "every lane drawn in 3D");
    let placed = place_at(&p3, &v.camera, &[]);
    assert!(
        placed.labels.iter().any(|l| l.lane >= 4),
        "a lane beyond the 2D cap is labelled: {:?}",
        placed.labels.iter().map(|l| l.lane).collect::<Vec<_>>()
    );
    // Through the build: the same labels.
    let built: Vec<u16> = p3.labels.iter().map(|l| l.lane).collect();
    assert_eq!(
        built,
        placed.labels.iter().map(|l| l.lane).collect::<Vec<_>>()
    );
    assert_maximal("beyond the cap", &p3, &v.camera, &placed);
    // A late right-axis group (all its series beyond the cap): its lanes are labelled too.
    let styles: Vec<String> = (20..30u64)
        .map(|s| format!(r#""{:016x}":{{"axis":"right"}}"#, 0x91a0 + s))
        .collect();
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{{}}}}}"#,
        styles.join(",")
    );
    let mut spec = match VisSpec::from_json(&json) {
        Ok(VisSpec::Line(l)) => l,
        other => panic!("{other:?}"),
    };
    spec.max_series = 4;
    let v = viewport(30, false, spec);
    let p3 = p3_of(&v);
    assert_eq!(p3.items.len(), 2, "two axis groups");
    let late: Vec<u16> = p3.items[1].lanes.clone();
    let placed = place_at(&p3, &v.camera, &[]);
    assert!(
        placed.labels.iter().any(|l| late.contains(&l.lane)),
        "the late group's lanes {late:?} are labelled: {:?}",
        placed.labels.iter().map(|l| l.lane).collect::<Vec<_>>()
    );
    assert_maximal("late group", &p3, &v.camera, &placed);
}

#[test]
fn more_counts_the_lanes_actually_unlabelled() {
    for floor in [false, true] {
        let v = viewport(300, floor, LineSpec::new(Unit::None));
        let p3 = p3_of(&v);
        let placed = place_at(&p3, &v.camera, &[]);
        let shown = placed
            .labels
            .iter()
            .filter(|l| {
                label_quad(
                    &v.camera,
                    CSS,
                    &p3.plot,
                    p3.spacing,
                    p3.orientation,
                    f64::from(l.lane),
                    l.width,
                )
                .is_some()
            })
            .count();
        assert_eq!(placed.more as usize, 300 - shown, "floor {floor}");
    }
}

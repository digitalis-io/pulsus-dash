//! The scene of boxes without a GPU (ADR-0100): what is refused, the plan as the caller's flat
//! picture, how a scene is fitted, turned, moved and picked, and where its names go.
use dash_marks::boxes::{BoxData, NO_ID};
use dash_scene::Size64;
use dash_scene::boxes::{
    BoxArrays, BoxCamera, BoxError, BoxFit, BoxSpec, BoxView, MAX_BOXES, MAX_LABELS, MAX_RIBBONS,
    floors_of,
};
use glam::DVec2;

const CSS: Size64 = Size64 { w: 900.0, h: 500.0 };

fn spec(json: &str) -> BoxSpec {
    match BoxSpec::from_json(json) {
        Ok(s) => s,
        Err(e) => panic!("{json}: {e}"),
    }
}

/// Boxes with their places as ids.
fn boxes(plan: &[[f32; 6]], stand: &[[f32; 6]]) -> BoxData {
    let id: Vec<u32> = (0..plan.len() as u32).collect();
    let colour = vec![0xff00_00ff; plan.len()];
    let a = BoxArrays {
        plan: plan.as_flattened(),
        stand: stand.as_flattened(),
        colour: &colour,
        id: &id,
        ..Default::default()
    };
    match a.read(1) {
        Ok(d) => d,
        Err(e) => panic!("{e}"),
    }
}

fn fit(s: &BoxSpec, d: &BoxData, css: Size64) -> BoxFit {
    match BoxFit::new(s, d, &floors_of(s, d), css) {
        Some(f) => f,
        None => panic!("no fit"),
    }
}

fn shown(c: &BoxCamera, p: [f64; 3]) -> DVec2 {
    match c.on_screen(c.at(p, p)) {
        Some(p) => p,
        None => panic!("{p:?} is behind the eye"),
    }
}

const THREE: [[f32; 6]; 3] = [
    [1.0, 1.0, 2.0, 2.0, 0.0, 3.0],
    [5.0, 1.0, 2.0, 2.0, 0.0, 1.0],
    [5.0, 6.0, 3.0, 2.0, 2.0, 1.0],
];
const SPAN: &str = r#"{"span":[0,0,10,10]}"#;

#[test]
fn too_much_and_nonsense_are_refused() {
    let read = |n: usize, m: usize| {
        BoxArrays {
            plan: &vec![1.0; 6 * n],
            colour: &vec![0; n],
            id: &vec![0; n],
            ribbon: &vec![0.0; 12 * m],
            ribbon_of: &vec![0; 2 * m],
            ribbon_px: &vec![1.0; m],
            ribbon_colour: &vec![0; m],
            ribbon_speed: &vec![0.0; m],
            ..Default::default()
        }
        .read(1)
        .map(|d| (d.plan.len(), d.ribbons.len()))
    };
    assert_eq!(read(MAX_BOXES, MAX_RIBBONS), Ok((10_000, 2_000)));
    assert_eq!(read(MAX_BOXES + 1, 0), Err(BoxError::TooMany("boxes")));
    assert_eq!(read(0, MAX_RIBBONS + 1), Err(BoxError::TooMany("ribbons")));
    let one = |plan: &[f32], stand: &[f32], bright: &[u8]| {
        BoxArrays {
            plan,
            stand,
            bright,
            colour: &[0],
            id: &[0],
            ..Default::default()
        }
        .read(1)
        .err()
    };
    let good = [0.0, 0.0, 1.0, 1.0, 0.0, 1.0];
    assert_eq!(one(&good, &[], &[]), None);
    assert_eq!(one(&good[..5], &[], &[]), Some(BoxError::Length("boxes")));
    assert_eq!(
        one(&good, &good[..3], &[]),
        Some(BoxError::Length("standing boxes"))
    );
    assert_eq!(one(&good, &[], &[1, 1]), Some(BoxError::Length("bright")));
    let nan = [f32::NAN, 0.0, 1.0, 1.0, 0.0, 1.0];
    assert_eq!(one(&nan, &[], &[]), Some(BoxError::Value("boxes")));
    let thin = [0.0, 0.0, -1.0, 1.0, 0.0, 1.0];
    assert_eq!(one(&good, &thin, &[]), Some(BoxError::Value("boxes")));
    for bad in [
        r"{}",
        r#"{"span":[0,0,0,1]}"#,
        r#"{"span":[0,0,1,1],"corner":-1}"#,
    ] {
        assert!(BoxSpec::from_json(bad).is_err(), "{bad}");
    }
    let label = r#"{"id":1,"at":[0,0,0]}"#;
    let many = |n: usize| {
        format!(
            r#"{{"span":[0,0,1,1],"labels":[{}]}}"#,
            vec![label; n].join(",")
        )
    };
    assert!(BoxSpec::from_json(&many(MAX_LABELS)).is_ok());
    assert_eq!(
        BoxSpec::from_json(&many(MAX_LABELS + 1)),
        Err(BoxError::TooMany("labels"))
    );
}

#[test]
fn the_plan_maps_the_span_to_the_canvas_exactly() {
    let s = spec(r#"{"span":[-2,1,18,9]}"#);
    let d = boxes(&THREE, &[]);
    for css in [CSS, Size64 { w: 200.0, h: 777.0 }] {
        let c = BoxCamera::new(&fit(&s, &d, css), &BoxView::home(&s, 0.0));
        for (x, z, y) in [(-2.0, 1.0, 0.0), (18.0, 9.0, 5.0), (3.0, 7.0, -4.0)] {
            let want = DVec2::new((x + 2.0) / 20.0 * css.w, (z - 1.0) / 8.0 * css.h);
            let got = shown(&c, [x, y, z]);
            assert!(
                (got - want).length() < 0.01,
                "{css:?} {x} {z}: {got} not {want}"
            );
        }
    }
}

#[test]
fn standing_all_fits_and_fills_the_canvas_from_any_home() {
    for home in ["", r#","home":[0.9,0.2]"#, r#","home":[-0.3,1.2]"#] {
        let s = spec(&format!(
            r#"{{"span":[0,0,10,10],"floors":[{{"y":2}}]{home}}}"#
        ));
        let d = boxes(&THREE, &[]);
        for css in [CSS, Size64 { w: 300.0, h: 900.0 }] {
            let c = BoxCamera::new(&fit(&s, &d, css), &BoxView::home(&s, 1.0));
            let (mut lo, mut hi) = (DVec2::INFINITY, DVec2::NEG_INFINITY);
            for b in d.stand.iter().chain(&floors_of(&s, &d)) {
                let [x, z, w, dd, y, h] = b.map(f64::from);
                for k in 0..8 {
                    let on = |bit: i32, v: f64| if k & bit == 0 { 0.0 } else { v };
                    let p = shown(&c, [x + on(1, w), y + on(2, h), z + on(4, dd)]);
                    lo = lo.min(p);
                    hi = hi.max(p);
                }
            }
            assert!(
                lo.min_element() >= 0.0 && hi.x <= css.w && hi.y <= css.h,
                "{home} {lo} {hi}"
            );
            let used = ((hi - lo) / DVec2::new(css.w, css.h)).max_element();
            assert!(used > 0.75, "{home} {css:?}: only {used}");
        }
    }
}

#[test]
fn a_turn_goes_from_the_one_picture_to_the_other_without_a_jump() {
    let s = spec(SPAN);
    let mut stand = THREE;
    stand[1] = [0.0, 8.0, 2.0, 1.0, 4.0, 1.0];
    let d = boxes(&THREE, &stand);
    let f = fit(&s, &d, CSS);
    let at = |t: f64| {
        let c = BoxCamera::new(&f, &BoxView::home(&s, t));
        c.on_screen(c.at([5.0, 1.0, 1.0], [0.0, 5.0, 8.0]))
            .unwrap_or_default()
    };
    let mut last = at(0.0);
    for i in 1..=200 {
        let p = at(f64::from(i) / 200.0);
        assert!((p - last).length() < 16.0, "step {i}: {last} to {p}");
        last = p;
    }
}

#[test]
fn the_nearest_box_is_picked_and_furniture_never() {
    let s = spec(r#"{"span":[0,0,10,10],"home":[0,0.3]}"#);
    let row = [
        [4.0, 1.0, 2.0, 1.0, 0.0, 3.0],
        [4.0, 7.0, 2.0, 1.0, 0.0, 3.0],
        [0.0, 0.0, 10.0, 10.0, -0.1, 0.05],
    ];
    let mut d = boxes(&row, &[]);
    d.id = vec![70, 71, NO_ID];
    let c = BoxCamera::new(&fit(&s, &d, CSS), &BoxView::home(&s, 1.0));
    let behind = shown(&c, [5.0, 2.9, 2.0]);
    let front = shown(&c, [5.0, 1.0, 8.0]);
    let floor = shown(&c, [1.0, 0.0, 9.0]);
    assert_eq!(c.pick(&d, front), Some(71));
    assert_eq!(c.pick(&d, behind), Some(70));
    assert_eq!(c.pick(&d, floor), None);
    assert_eq!(c.pick(&d, DVec2::new(1.0, 1.0)), None);
    // From the other side the other one is in front.
    let back = BoxView {
        yaw: std::f64::consts::PI,
        ..BoxView::home(&s, 1.0)
    };
    let c = BoxCamera::new(&fit(&s, &d, CSS), &back);
    assert_eq!(c.pick(&d, shown(&c, [5.0, 1.0, 1.0])), Some(70));
    // In the plan, of two that overlap the one drawn later.
    let d = boxes(&[row[0], [4.5, 1.0, 2.0, 1.0, 0.0, 1.0]], &[]);
    let c = BoxCamera::new(&fit(&s, &d, CSS), &BoxView::home(&s, 0.0));
    assert_eq!(c.pick(&d, shown(&c, [5.0, 0.0, 1.5])), Some(1));
}

/// From inside a box none of its faces is drawn, so what is picked lies beyond it.
#[test]
fn a_box_around_the_eye_is_not_picked() {
    let s = spec(r#"{"span":[0,0,10,10],"home":[0,0.3]}"#);
    let mut row = [
        [4.0, 1.0, 2.0, 1.0, 0.0, 3.0],
        [4.0, 7.0, 2.0, 1.0, 0.0, 3.0],
    ];
    let d = boxes(&row, &[]);
    let f = fit(&s, &d, CSS);
    let c = BoxCamera::new(&f, &BoxView::home(&s, 1.0));
    let front = shown(&c, [5.0, 1.0, 8.0]);
    assert_eq!(c.pick(&d, front), Some(1));
    // The other one is now a room around the whole scene and the eye.
    row[0] = [-500.0, -500.0, 1000.0, 1000.0, -500.0, 1000.0];
    let room = boxes(&row, &[]);
    assert_eq!(c.pick(&room, front), Some(1));
    assert_eq!(c.pick(&room, DVec2::new(1.0, 1.0)), None);
}

#[test]
fn distance_and_target_count_in_what_fits() {
    let s = spec(SPAN);
    for k in [1.0f32, 100.0] {
        let big = THREE.map(|b| b.map(|v| v * k));
        let s = spec(&format!(r#"{{"span":[0,0,{0},{0}]}}"#, 10.0 * k));
        let d = boxes(&big, &[]);
        let f = fit(&s, &d, CSS);
        let home = BoxView::home(&s, 1.0);
        let p = [f64::from(5.0 * k), 0.0, f64::from(5.0 * k)];
        let was = shown(&BoxCamera::new(&f, &home), p);
        // Half of what the canvas is high at the target, along the camera's right.
        let half = (home.fov / 2.0).tan();
        let moved = BoxView {
            target: [home.yaw.cos() * half, 0.0, -home.yaw.sin() * half],
            ..home
        };
        let now = shown(&BoxCamera::new(&f, &moved), p);
        assert!(
            (was.x - now.x - CSS.h / 2.0).abs() < CSS.h * 0.1,
            "{k}: {was} {now}"
        );
        let closer = BoxView {
            distance: 0.5,
            ..home
        };
        let spread = |v: &BoxView| {
            let c = BoxCamera::new(&f, v);
            (shown(&c, p) - shown(&c, [p[0], f64::from(k), p[2]])).length()
        };
        assert!(spread(&closer) > 1.7 * spread(&home), "{k}");
    }
    let _ = s;
}

#[test]
fn a_name_behind_another_box_is_out_of_sight() {
    let label = |id: u32, at: &str| format!(r#"{{"id":{id},"at":{at}}}"#);
    let s = spec(&format!(
        r#"{{"span":[0,0,10,10],"home":[0,0.15],"labels":[{},{},{}]}}"#,
        label(0, "[5,0.5,2]"),
        label(1, "[5,3,7.5]"),
        label(NO_ID, "[5,0.5,2]"),
    ));
    let d = boxes(
        &[
            [4.0, 1.0, 2.0, 1.0, 0.0, 0.5],
            [2.0, 7.0, 6.0, 1.0, 0.0, 3.0],
        ],
        &[],
    );
    let f = fit(&s, &d, CSS);
    let seen = |t: f64| -> Vec<bool> {
        let c = BoxCamera::new(&f, &BoxView::home(&s, t));
        c.places(&s, &d).iter().map(|p| p.1).collect()
    };
    assert_eq!(seen(1.0), [false, true, true]);
    assert_eq!(seen(0.0), [true, true, true]);
}

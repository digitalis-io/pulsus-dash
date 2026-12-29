//! unit:axis-scales on the engine (#408 on #69 Part 1's per-group axes; T27 §10 S4, T27-006): a
//! line on a log axis draws its values in scale units and counts the ones ≤ 0, its summary's
//! domain in data units; hard limits fix the domain, clip and count the values outside; soft
//! limits widen; a pin wins; the right group is drawn on its own axis's scale (a log right axis
//! scales its series only); a 3D lane takes its group's scale; and the one `AxisSpec` and series
//! style parse.
use std::sync::Arc;

use dash_scene::{
    AxisPlacement, AxisScale, AxisSide, Band, Camera, Excluded, PlotCamera, Range64, Theme,
    Viewport, VisSpec, build_frame,
};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const T10: [f64; 10] = [
    0.0, 1000.0, 2000.0, 3000.0, 4000.0, 5000.0, 6000.0, 7000.0, 8000.0, 9000.0,
];

fn chunk(series: &[(u64, &[f64])]) -> dash_wire::Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(31));
    for (key, values) in series {
        let meta = SeriesMeta {
            key_hash: *key,
            labels: Arc::from([("s".to_owned(), key.to_string())]),
        };
        assert!(b.push_series(meta, Some(&T10), values).is_ok());
    }
    b.finish()
}

fn viewport(extra: &str, series: &[(u64, &[f64])]) -> Viewport {
    viewport_in(r#","style":{"fill":"auto","stack":null}"#, extra, series)
}

fn viewport_in(style: &str, extra: &str, series: &[(u64, &[f64])]) -> Viewport {
    let json = format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}}{style}{extra}}}"#);
    let Ok(spec) = VisSpec::from_json(&json) else {
        panic!("spec {extra}")
    };
    let window = Range64 {
        lo: 0.0,
        hi: 9_000.0,
    };
    Viewport {
        id: 0,
        frame_id: None,
        css: dash_scene::Size64 { w: 800.0, h: 240.0 },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(window, &spec)),
        spec,
        data: Some(Arc::new(chunk(series))),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    }
}

const LOG10: &str = r#","axes":[{"side":"left","scale":{"kind":"log","base":10},"softMin":null,"softMax":null,"min":null,"max":null,"label":"","decimals":null}]"#;

#[test]
fn spec_axes_and_series_styles_parse() {
    let v = viewport(
        r#","axes":[{"side":"right","scale":{"kind":"symlog","linearThreshold":10},"softMin":-1,"softMax":1,"min":null,"max":null,"label":"p99","decimals":1,"placement":"hidden"}],"seriesStyle":{"0000000000000002":{"fill":"auto","stack":null,"axis":"right"}}"#,
        &[(1, &[1.0; 10])],
    );
    let VisSpec::Line(s) = &v.spec else {
        panic!("no line")
    };
    let a = &s.axes[0];
    assert_eq!(a.side, AxisSide::Right);
    assert_eq!(a.label, "p99");
    assert_eq!(
        a.scale,
        AxisScale::Symlog {
            linear_threshold: 10.0
        }
    );
    assert_eq!((a.soft_min, a.decimals), (Some(-1.0), Some(1.0)));
    assert_eq!(a.placement, dash_scene::Placement::Hidden);
    assert_eq!(
        s.series_style.get("0000000000000002").map(|st| st.axis),
        Some(Some(AxisPlacement::Right))
    );
    // #69 Part 1's axis (side and label only) and series style (axis only) still parse: the
    // other members take their defaults.
    let VisSpec::Line(m) = &viewport(
        r#","axes":[{"side":"left"},{"side":"right","label":"rps"}],"seriesStyle":{"0000000000000002":{"axis":"right"}}"#,
        &[(1, &[1.0; 10])],
    )
    .spec
    else {
        panic!("no line")
    };
    assert!(m.axes.iter().all(|a| a.is_plain()));
    assert_eq!(m.axes[1].label, "rps");
    assert_eq!(m.axes[1].scale, AxisScale::Linear);
}

#[test]
fn a_log_axis_draws_scale_units_and_counts_values_at_or_below_0() {
    let vs = [
        0.0, -1.0, 1.0, 10.0, 100.0, 1000.0, 30.0, 3.0, 300.0, 3000.0,
    ];
    let built = build_frame(&viewport(LOG10, &[(1, &vs)]));
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    let a = s.value_axis.as_ref().map(|a| (a.min, a.max, a.manual));
    assert_eq!(a, Some((1.0, 10_000.0, false)));
    assert_eq!(
        s.excluded,
        Some(Excluded {
            non_positive: 2,
            outside: 0
        })
    );
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    // Drawn in scale units: log10 of each value, NaN at or below 0.
    let drawn = pick.chunk.series_values(0);
    assert!(drawn[0].is_nan() && drawn[1].is_nan());
    assert_eq!(&drawn[2..6], &[0.0, 1.0, 2.0, 3.0]);
    assert_eq!((pick.axis.domain.lo, pick.axis.domain.hi), (0.0, 4.0));
}

/// #883: a log axis has no 0, so the first pile of a stack stands on the axis's floor.
#[test]
fn the_first_pile_of_a_stack_stands_on_a_log_axis_floor() {
    let bars = r#","style":{"fill":{"opacity":100,"gradient":"none"},"stack":{"mode":"normal","group":"A"},"draw":"bars"}"#;
    let built = build_frame(&viewport_in(
        bars,
        LOG10,
        &[(1, &[20.0; 10]), (2, &[200.0; 10])],
    ));
    let Some(plot) = built.pick.as_ref().map(|p| p.axis.plot) else {
        panic!("no pick")
    };
    let rects: Vec<[f32; 4]> = built
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            dash_marks::MarkItem::Marks { shapes, .. } => Some(shapes),
            _ => None,
        })
        .flat_map(|shapes| shapes.iter())
        .filter_map(|s| match s {
            dash_marks::OverlayShape::Rect { css, .. } => Some(*css),
            _ => None,
        })
        .collect();
    assert_eq!(rects.len(), 20);
    let foot = |r: [f32; 4]| r[1] + r[3];
    assert!((foot(rects[0]) - (plot.y + plot.height) as f32).abs() < 1e-3);
    assert!((foot(rects[10]) - rects[0][1]).abs() < 1e-3);
}

/// #883: a chart too small for its value labels is drawn without them.
#[test]
fn a_chart_without_room_for_its_labels_is_drawn_without_them() {
    let right = r#""axes":[{"side":"left"},{"side":"right"}]"#;
    let cases = [
        String::new(),
        LOG10.to_owned(),
        format!(
            r#",{right},"seriesStyle":{{"0000000000000001":{{"axis":"right"}},"0000000000000002":{{"axis":"right"}}}}"#
        ),
        format!(r#",{right},"seriesStyle":{{"0000000000000002":{{"axis":"right"}}}}"#),
    ];
    for extra in &cases {
        let mut v = viewport(extra, &[(1, &[250.0; 10]), (2, &[330.0; 10])]);
        if let VisSpec::Line(s) = &mut v.spec {
            s.unit = dash_units::Unit::Time {
                base: dash_units::TimeBase::Ms,
            };
        }
        let labels = |b: &dash_scene::Built| {
            value_labels(b)
                .iter()
                .filter(|(t, _)| t.contains("ms"))
                .count()
        };
        let usual = build_frame(&v);
        assert!(labels(&usual) > 0, "{extra}");
        v.css.w = 64.0;
        let small = build_frame(&v);
        let Some(stage) = &small.stage else {
            panic!("not drawn: {extra}")
        };
        assert_eq!(stage.plot.width, 44.0, "{extra}");
        assert_eq!(labels(&small), 0, "{extra}");
        assert!(small.summary.is_some());
        // The same while a drag holds the band.
        v.band = Band::Fixed(stage.band_w);
        assert_eq!(labels(&build_frame(&v)), 0, "{extra}: held");
    }
}

#[test]
fn hard_limits_fix_clip_and_count_soft_limits_widen_a_pin_wins() {
    let vs = [10.0, 60.0, 70.0, -5.0, 20.0, 25.0, 30.0, 35.0, 40.0, 45.0];
    let hard = r#","axes":[{"side":"left","scale":{"kind":"linear"},"softMin":null,"softMax":null,"min":0,"max":50,"label":"","decimals":null}]"#;
    let built = build_frame(&viewport(hard, &[(1, &vs)]));
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    let a = s.value_axis.as_ref().map(|a| (a.min, a.max, a.manual));
    assert_eq!(a, Some((0.0, 50.0, false)));
    assert_eq!(
        s.excluded,
        Some(Excluded {
            non_positive: 0,
            outside: 3
        })
    );
    assert!(built.list.clip.is_some(), "a fixed axis clips");
    let soft = r#","axes":[{"side":"left","scale":{"kind":"linear"},"softMin":null,"softMax":200,"min":null,"max":null,"label":"","decimals":null}]"#;
    let s = build_frame(&viewport(soft, &[(1, &vs)])).summary;
    assert!(s.and_then(|s| s.value_axis).is_some_and(|a| a.max >= 200.0));
    let pinned = format!(r#"{hard},"valueRange":{{"min":5,"max":7}}"#);
    let s = build_frame(&viewport(&pinned, &[(1, &vs)])).summary;
    let a = s
        .and_then(|s| s.value_axis)
        .map(|a| (a.min, a.max, a.manual));
    assert_eq!(a, Some((5.0, 7.0, true)));
}

const RIGHT: &str =
    r#","seriesStyle":{"0000000000000002":{"fill":"auto","stack":null,"axis":"right"}}"#;

#[test]
fn the_right_group_is_drawn_on_its_own_axis_scale() {
    let left = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let right = [
        100.0, 300.0, 200.0, 500.0, 400.0, 600.0, 700.0, 650.0, 800.0, 1000.0,
    ];
    let linear =
        format!(r#","axes":[{{"side":"right","scale":{{"kind":"linear"}},"label":""}}]{RIGHT}"#);
    let built = build_frame(&viewport(&linear, &[(1, &left), (2, &right)]));
    let Some(s) = built.summary.clone() else {
        panic!("no summary")
    };
    // The left axis is the left series' own: 0 to 10.
    let a = s.value_axis.as_ref().map(|a| (a.min, a.max));
    assert_eq!(a, Some((0.0, 10.0)));
    // A plain right axis keeps the data: no scaled chunk.
    let Some(pick) = built.pick.clone() else {
        panic!("no pick")
    };
    assert_eq!(pick.chunk.series_values(1)[3], 500.0);
    // The two-axis plot is narrower than the one-axis plot.
    let one = build_frame(&viewport("", &[(1, &left), (2, &right)]));
    let w = |b: &dash_scene::Built| b.summary.as_ref().map_or(0.0, |s| s.plot.width);
    assert!(w(&built) < w(&one));
    // A log right axis scales the right group only: log10 of its values; the left group and the
    // left axis are unchanged.
    let log = format!(r#","axes":[{{"side":"right","scale":{{"kind":"log","base":10}}}}]{RIGHT}"#);
    let built = build_frame(&viewport(&log, &[(1, &left), (2, &right)]));
    let Some(pick) = built.pick.clone() else {
        panic!("no pick")
    };
    assert_eq!(pick.chunk.series_values(0)[3], 4.0);
    assert_eq!(pick.chunk.series_values(1)[3], 500f64.log10());
    assert_eq!(
        built
            .summary
            .and_then(|s| s.value_axis)
            .map(|a| (a.min, a.max)),
        Some((0.0, 10.0))
    );
}

#[test]
fn every_series_on_a_log_right_axis_is_the_primary_axis_on_the_right() {
    let right = [
        100.0, 300.0, 200.0, 500.0, 400.0, 600.0, 700.0, 650.0, 800.0, 1000.0,
    ];
    let extra = r#","axes":[{"side":"right","scale":{"kind":"log","base":10}}],"seriesStyle":{"0000000000000001":{"axis":"right"}}"#;
    let built = build_frame(&viewport(extra, &[(1, &right)]));
    let Some(s) = built.summary else {
        panic!("no summary")
    };
    // The primary axis is the right one, on its log scale: the domain in data units.
    assert_eq!(s.value_axis.map(|a| (a.min, a.max)), Some((100.0, 1000.0)));
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    assert_eq!(pick.chunk.series_values(0)[0], 2.0);
    assert_eq!((pick.axis.domain.lo, pick.axis.domain.hi), (2.0, 3.0));
}

#[test]
fn a_label_takes_a_title_band_above_the_plot() {
    let vs = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let plain = build_frame(&viewport("", &[(1, &vs)]));
    let titled = build_frame(&viewport(
        r#","axes":[{"side":"left","label":"rps"}]"#,
        &[(1, &vs)],
    ));
    let y = |b: &dash_scene::Built| b.summary.as_ref().map_or(0.0, |s| s.plot.y);
    assert!(y(&titled) > y(&plain));
    let hidden = build_frame(&viewport(
        r#","axes":[{"side":"left","label":"rps","placement":"hidden"}]"#,
        &[(1, &vs)],
    ));
    // A hidden axis draws no title and no band.
    assert_eq!(y(&hidden), y(&plain));
    let x = |b: &dash_scene::Built| b.summary.as_ref().map_or(0.0, |s| s.plot.x);
    assert!(x(&hidden) < x(&plain));
}

#[test]
fn a_3d_lane_takes_its_group_scale_and_hard_limits() {
    use dash_marks::MarkItem;
    use dash_scene::OrbitCamera;
    let left = [
        1.0, 10.0, 100.0, 1000.0, 10.0, 1.0, 10.0, 100.0, 1000.0, 10.0,
    ];
    let right = [5.0, 15.0, 25.0, 35.0, 45.0, 55.0, 65.0, 75.0, 85.0, 95.0];
    let extra = format!(
        r#","axes":[{{"side":"left","scale":{{"kind":"log","base":10}}}},{{"side":"right","min":20,"max":80}}]{RIGHT}"#
    );
    let two_d = viewport(&extra, &[(1, &left), (2, &right)]);
    let Camera::Plot2D(cam) = two_d.camera else {
        panic!("not 2D")
    };
    let mut v = two_d.clone();
    v.camera = Camera::Orbit3D(OrbitCamera::default_pose(cam, 800.0 / 240.0, 1.0));
    let built = build_frame(&v);
    let Some(pick) = built.pick else {
        panic!("no pick")
    };
    let Some(p3) = pick.three_d.as_ref() else {
        panic!("no 3D pick")
    };
    // The left lane on its log scale, the right lane linear with NaN outside [20, 80] (the plot's
    // clip does not reach the lanes).
    let l = p3.items[0].chunk.series_values(0);
    assert_eq!(&l[..4], &[0.0, 1.0, 2.0, 3.0]);
    assert_eq!(p3.items[0].scale, AxisScale::Log { base: 10.0 });
    let r = p3.items[1].chunk.series_values(0);
    assert!(r[0].is_nan() && r[1].is_nan() && r[9].is_nan());
    assert_eq!(r[2], 25.0);
    assert_eq!((p3.items[1].domain.lo, p3.items[1].domain.hi), (20.0, 80.0));
    // Each group's Line item maps its own domain: two items, the right one on [20, 80].
    let lines = built
        .list
        .items
        .iter()
        .filter(|i| matches!(i, MarkItem::Line { .. }))
        .count();
    assert_eq!(lines, 2);
    // The 2D view of the same spec keeps the data on the linear right axis and clips the plot.
    let flat = build_frame(&two_d);
    assert!(flat.list.clip.is_some());
    let Some(pick) = flat.pick else {
        panic!("no pick")
    };
    assert_eq!(pick.chunk.series_values(1)[0], 5.0);
}

/// The value labels of `b`: (text, x) of each text run with a digit.
fn value_labels(b: &dash_scene::Built) -> Vec<(String, f32)> {
    use dash_marks::MarkItem;
    let mut out = Vec::new();
    for i in &b.list.items {
        if let MarkItem::Text { runs, .. } = i {
            for r in runs
                .iter()
                .filter(|r| r.text.chars().any(|c| c.is_ascii_digit()))
            {
                out.push((r.text.clone(), r.at[0]));
            }
        }
    }
    out
}

/// #421 (ADR-0071, T27-006): each axis's ticks in its own `AxisSpec.unit`; absent = the spec's.
#[test]
fn axis_takes_its_unit() {
    let vs = [0.0, 1.25e8, 2.5e8, 5e8, 7.5e8, 1e9, 1.25e9, 1e9, 5e8, 0.0];
    let extra = format!(
        r#","axes":[{{"side":"left","unit":{{"kind":"bits","prefix":"si"}}}},{{"side":"right","unit":{{"kind":"bytes"}}}}]{RIGHT}"#
    );
    let built = build_frame(&viewport(&extra, &[(1, &vs), (2, &vs)]));
    let Some(s) = built.summary.clone() else {
        panic!("no summary")
    };
    let (x0, x1) = (s.plot.x as f32, (s.plot.x + s.plot.width) as f32);
    let labels = value_labels(&built);
    let left: Vec<_> = labels.iter().filter(|(_, x)| *x < x0).collect();
    let right: Vec<_> = labels.iter().filter(|(_, x)| *x > x1).collect();
    assert!(left.len() > 1, "left labels {labels:?}");
    assert!(right.len() > 1, "right labels {labels:?}");
    for (t, _) in &left {
        assert!(t.ends_with('b') && !t.contains('B'), "left {t:?}");
    }
    for (t, _) in &right {
        assert!(t.ends_with('B') && !t.ends_with(" b"), "right {t:?}");
    }
}

/// #421 (T27-006): with every field hidden the left axis is `hidden`: no band, no ticks, the plot
/// wider than the visible case's; a hidden field beside a visible one keeps the band and both
/// series.
#[test]
fn hidden_fields_hide_the_band() {
    let vs = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let visible = build_frame(&viewport("", &[(1, &vs)]));
    let hidden = build_frame(&viewport(
        r#","axes":[{"side":"left","placement":"hidden"}],"seriesStyle":{"0000000000000001":{"axis":"hidden"}}"#,
        &[(1, &vs)],
    ));
    let x = |b: &dash_scene::Built| b.summary.as_ref().map_or(0.0, |s| s.plot.x);
    assert!(x(&hidden) < x(&visible));
    let x0 = x(&hidden) as f32;
    assert!(value_labels(&hidden).iter().all(|(_, lx)| *lx >= x0));
    let mixed = build_frame(&viewport(
        r#","seriesStyle":{"0000000000000001":{"axis":"hidden"}}"#,
        &[(1, &vs), (2, &vs)],
    ));
    let Some(s) = mixed.summary.as_ref() else {
        panic!("no summary")
    };
    assert_eq!(s.series_shown, 2);
    let mx0 = s.plot.x as f32;
    assert!(
        value_labels(&mixed)
            .iter()
            .filter(|(_, lx)| *lx < mx0)
            .count()
            > 1
    );
}

/// #421 review r1 (T27-004, ADR-0071): a percent stack's axis is 0–100 % whatever its fields'
/// unit, in the measured and the held label band alike (Canvas 2D's `axisUnitOf`).
#[test]
fn a_percent_stack_labels_percent_over_a_field_unit() {
    let vs = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":"auto","stack":{"mode":"percent","group":"A"}},"axes":[{"side":"left","unit":{"kind":"bytes"}}]}"#;
    let Ok(spec) = VisSpec::from_json(json) else {
        panic!("spec")
    };
    for band in [Band::Measure, Band::Fixed(60.0)] {
        let mut v = viewport("", &[(1, &vs), (2, &vs)]);
        v.spec = spec.clone();
        v.band = band;
        let built = build_frame(&v);
        let Some(s) = built.summary.clone() else {
            panic!("no summary")
        };
        let x0 = s.plot.x as f32;
        let left: Vec<_> = value_labels(&built)
            .into_iter()
            .filter(|(_, x)| *x < x0)
            .collect();
        assert!(left.len() > 1, "{band:?}: left labels {left:?}");
        for (t, _) in &left {
            assert!(t.ends_with('%') && !t.contains('B'), "{band:?}: {t:?}");
        }
    }
}

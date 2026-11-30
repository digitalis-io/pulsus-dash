//! unit:axis-scales on the engine (#408; T27 §10 S4, T27-006): a line on a log axis draws its
//! values in scale units and counts the ones ≤ 0, its summary's domain in data units; hard limits
//! fix the domain, clip and count the values outside; soft limits widen; a pin wins; a series
//! bound right is drawn on the right axis's scale in the left axis's plot units; and the spec's
//! axes and series styles parse.
use std::sync::Arc;

use dash_axes::scale::{AxisScale, Placement, Side};
use dash_scene::style::SeriesAxis;
use dash_scene::{
    Band, Camera, Excluded, PlotCamera, Range64, Theme, Viewport, VisSpec, build_frame,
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
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},"style":{{"fill":"auto","stack":null}}{extra}}}"#
    );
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
    assert_eq!(a.side, Side::Right);
    assert_eq!(
        a.scale,
        AxisScale::Symlog {
            linear_threshold: 10.0
        }
    );
    assert_eq!((a.soft_min, a.decimals), (Some(-1.0), Some(1.0)));
    assert_eq!(a.placement, Placement::Hidden);
    assert_eq!(
        s.series_style.get("0000000000000002").map(|st| st.axis),
        Some(SeriesAxis::Right)
    );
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

#[test]
fn a_series_bound_right_is_drawn_on_the_right_scale() {
    let left = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    let right = [
        100.0, 300.0, 200.0, 500.0, 400.0, 600.0, 700.0, 650.0, 800.0, 900.0,
    ];
    let extra = r#","axes":[{"side":"right","scale":{"kind":"linear"},"softMin":null,"softMax":null,"min":null,"max":null,"label":"","decimals":null}],"seriesStyle":{"0000000000000002":{"fill":"auto","stack":null,"axis":"right"}}"#;
    let built = build_frame(&viewport(extra, &[(1, &left), (2, &right)]));
    let Some(s) = built.summary.clone() else {
        panic!("no summary")
    };
    // The left axis is the left series' own: 0 to 10.
    let a = s.value_axis.as_ref().map(|a| (a.min, a.max));
    assert_eq!(a, Some((0.0, 10.0)));
    let Some(pick) = built.pick.clone() else {
        panic!("no pick")
    };
    // 500 on the right axis [0, 1000] is half way up: 5 in the left axis's units.
    assert_eq!(pick.chunk.series_values(1)[3], 5.0);
    // The single-axis plot is wider.
    let one = build_frame(&viewport("", &[(1, &left), (2, &right)]));
    let w = |b: &dash_scene::Built| b.summary.as_ref().map_or(0.0, |s| s.plot.width);
    assert!(w(&built) < w(&one));
}

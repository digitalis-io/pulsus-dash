//! The morph's 2D endpoint (#69 Part 1, T27-011): at the start of the morph the 3D build draws
//! exactly the 2D picture: the series the 2D view draws (the first `max_series` in data order),
//! no others, against the same axes, whatever the front series and however the series are split
//! between the axes; and a chart whose shown series are all on the right axis draws them against
//! the right axis, in 2D and in 3D.
mod common;

use std::collections::BTreeSet;
use std::sync::Arc;

use common::T0;
use dash_marks::{MarkItem, TextAnchor};
use dash_scene::depth::lane_visible_2d;
use dash_scene::{
    Band, Camera, MorphCamera, OrbitCamera, PlotCamera, Range64, SelectionIn, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const CSS: Size64 = Size64 {
    w: 1118.0,
    h: 480.0,
};

fn key(s: u64) -> u64 {
    0x6900_0000_0000_0000 + s
}

fn chunk(n: u64) -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0xe9d));
    let ts: Vec<f64> = (0..20).map(|k| T0 + 180_000.0 * f64::from(k)).collect();
    for s in 0..n {
        // Later series reach higher: a domain over more series than 2D draws would be wider.
        let vs: Vec<f64> = (0..20).map(|k| f64::from(k % 5) + s as f64 * 0.5).collect();
        let meta = SeriesMeta {
            key_hash: key(s),
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

/// A line spec with the series `right` on the right axis (none: no right axis).
fn spec(right: &[u64]) -> VisSpec {
    let style: Vec<String> = right
        .iter()
        .map(|s| format!(r#""{:016x}":{{"axis":"right"}}"#, key(*s)))
        .collect();
    let axes = if right.is_empty() {
        String::new()
    } else {
        format!(
            r#","axes":[{{"side":"left"}},{{"side":"right"}}],"seriesStyle":{{{}}}"#,
            style.join(",")
        )
    };
    let json = format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}}{axes}}}"#);
    VisSpec::from_json(&json).unwrap_or_else(|e| panic!("{e}"))
}

fn viewport(spec: VisSpec, n: u64, keys: &[u64], three_d: bool) -> Viewport {
    viewport_at(spec, n, keys, three_d.then_some(0.0))
}

/// `t`: the morph's progress (None: 2D).
fn viewport_at(spec: VisSpec, n: u64, keys: &[u64], t: Option<f64>) -> Viewport {
    let window = Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    };
    let plot = PlotCamera::idle(window, &spec);
    let sel: Vec<String> = keys.iter().map(|k| format!("{:016x}", key(*k))).collect();
    let camera = match t {
        Some(t) => Camera::Morph(MorphCamera {
            from: plot,
            to: OrbitCamera::oblique_pose(plot, 2.2, 1.0),
            t,
        }),
        None => Camera::Plot2D(plot),
    };
    Viewport {
        id: 1,
        frame_id: None,
        css: CSS,
        dpr: 1.0,
        theme: Theme::Dark,
        camera,
        spec,
        data: Some(chunk(n)),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::new(SelectionIn::new(sel.iter().map(String::as_str), None, None)),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs::default(),
    }
}

/// The keys drawn at the morph's start (3D: the lanes the fade keeps), and the value axes as drawn:
/// every numeric label's text and place (both axes; equal labels at equal places are equal scales).
fn picture(v: &Viewport) -> (BTreeSet<u64>, Vec<String>) {
    let b = build_frame(v);
    let mut keys = BTreeSet::new();
    let mut encodings = Vec::new();
    for i in &b.list.items {
        if let MarkItem::Line {
            chunk,
            series,
            lanes,
            depth,
            encoding,
            ..
        } = i
        {
            let _ = encoding;
            for s in series.clone() {
                let lane = lanes
                    .as_ref()
                    .and_then(|l| l.get(s as usize))
                    .copied()
                    .unwrap_or(0);
                if lanes.is_none() || lane_visible_2d(u32::from(lane), depth) {
                    keys.insert(chunk.series[s as usize].key_hash);
                }
            }
        }
    }
    for i in &b.list.items {
        if let MarkItem::Text { runs, .. } = i {
            // Runs that fade in with the planes are not drawn at the morph's start.
            for r in runs.iter().filter(|r| !r.fade) {
                if r.text
                    .chars()
                    .all(|c| c.is_ascii_digit() || c == '.' || c == ' ' || c == 'k')
                {
                    encodings.push(format!("{} @ {:?}", r.text, r.at));
                }
            }
        }
    }
    encodings.sort();
    (keys, encodings)
}

fn assert_endpoint(spec: impl Fn() -> VisSpec, n: u64, sel: &[u64], what: &str) {
    let (k2, e2) = picture(&viewport(spec(), n, sel, false));
    let (k3, e3) = picture(&viewport(spec(), n, sel, true));
    assert_eq!(k2.len(), 500.min(n as usize), "{what}: 2D draws the cap");
    assert_eq!(k3, k2, "{what}: the morph starts on the 2D series");
    assert_eq!(e3, e2, "{what}: against the same axes");
}

#[test]
fn a_front_series_beyond_the_cap_keeps_the_2d_endpoint() {
    assert_endpoint(
        || spec(&[]),
        2_000,
        &[700],
        "left only, selected beyond the cap",
    );
    assert_endpoint(|| spec(&[]), 2_000, &[], "left only, no selection");
    assert_endpoint(|| spec(&[]), 300, &[200], "left only, uncapped");
}

#[test]
fn interleaved_axes_keep_the_2d_endpoint() {
    let every_third: Vec<u64> = (0..1_000).filter(|s| s % 3 == 1).collect();
    assert_endpoint(|| spec(&every_third), 1_000, &[], "interleaved, capped");
    assert_endpoint(
        || spec(&every_third),
        1_000,
        &[901],
        "interleaved, a right series beyond the cap in front",
    );
    assert_endpoint(
        || spec(&every_third),
        1_000,
        &[600],
        "interleaved, a left series beyond the cap in front",
    );
    // An axis group the 2D view does not draw (its series all beyond the cap): faded at the start.
    let late: Vec<u64> = (600..700).collect();
    assert_endpoint(
        || spec(&late),
        1_000,
        &[650],
        "right series only beyond the cap",
    );
    let early_left: Vec<u64> = (0..1_000).filter(|s| *s < 500 || *s >= 800).collect();
    assert_endpoint(
        || spec(&early_left),
        1_000,
        &[600],
        "left series only beyond the cap",
    );
    let all: Vec<u64> = (0..2_000).collect();
    assert_endpoint(|| spec(&all), 2_000, &[700], "right only, capped");
    let few: Vec<u64> = (0..30).filter(|s| s % 3 == 1).collect();
    assert_endpoint(|| spec(&few), 30, &[7], "interleaved, uncapped");
}

#[test]
fn right_only_charts_draw_against_the_right_axis_in_2d_and_3d() {
    let all: Vec<u64> = (0..4).collect();
    for three_d in [false, true] {
        let v = viewport(spec(&all), 4, &[], three_d);
        let b = build_frame(&v);
        let plot = b.stage.unwrap_or_else(|| panic!("no stage")).plot;
        let runs: Vec<_> = b
            .list
            .items
            .iter()
            .filter_map(|i| match i {
                MarkItem::Text { runs, .. } => Some(runs.clone()),
                _ => None,
            })
            .flatten()
            .collect();
        let value_label = |r: &&dash_marks::TextRun| {
            r.text
                .chars()
                .all(|c| c.is_ascii_digit() || c == '.' || c == ' ')
        };
        let left = runs
            .iter()
            .filter(value_label)
            .filter(|r| f64::from(r.at[0]) < plot.x && r.anchor != TextAnchor::Wall)
            .count();
        let right = runs
            .iter()
            .filter(value_label)
            .filter(|r| f64::from(r.at[0]) > plot.x + plot.width || r.anchor == TextAnchor::Wall)
            .count();
        assert_eq!(left, 0, "3D = {three_d}: no left value labels");
        assert!(right > 0, "3D = {three_d}: the right axis's labels");
        // And the series are drawn on the scale those labels show: the right axis's.
        let (_, enc) = picture(&v);
        let plain = picture(&viewport(spec(&[]), 4, &[], three_d)).1;
        // The same ticks as a one-axis chart, placed on the right instead of the left.
        let texts = |e: &[String]| -> Vec<String> {
            e.iter()
                .map(|x| x.split(" @ ").next().unwrap_or("").to_owned())
                .collect()
        };
        assert!(!enc.is_empty(), "3D = {three_d}: labels");
        assert_eq!(
            texts(&enc),
            texts(&plain),
            "3D = {three_d}: the same scale as one axis"
        );
    }
}

/// Every shown series' key in the frame's Line items (at full progress all are drawn), and the
/// number of Line items' distinct chunks (one per axis group).
fn full(v: &Viewport) -> (BTreeSet<u64>, usize, Vec<dash_marks::TextRun>) {
    let b = build_frame(v);
    let mut keys = BTreeSet::new();
    let mut chunks = BTreeSet::new();
    let mut runs = Vec::new();
    for i in &b.list.items {
        match i {
            MarkItem::Line { chunk, series, .. } => {
                chunks.insert(chunk.id.0);
                for s in series.clone() {
                    keys.insert(chunk.series[s as usize].key_hash);
                }
            }
            MarkItem::Text { runs: r, .. } => runs.extend(r.iter().cloned()),
            _ => {}
        }
    }
    (keys, chunks.len(), runs)
}

/// The keys of series `0..n`.
fn keys(n: u64) -> BTreeSet<u64> {
    (0..n).map(key).collect()
}

fn numeric(r: &dash_marks::TextRun) -> bool {
    !r.text.is_empty()
        && r.text
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c == ' ' || c == 'k')
}

#[test]
fn a_late_axis_group_is_drawn_in_3d_and_fades_in() {
    // 600 left then 100 right (late right), and 600 right then 100 left (late left).
    let late_right: Vec<u64> = (600..700).collect();
    let late_left: Vec<u64> = (0..600).collect();
    for (what, right) in [("late right", &late_right), ("late left", &late_left)] {
        assert_endpoint(|| spec(right), 700, &[], what);
        assert_endpoint(
            || spec(right),
            700,
            &[650],
            &format!("{what}, a late series in front"),
        );
        for t in [1.0, 0.5] {
            let v = viewport_at(spec(right), 700, &[], Some(t));
            let (k, groups, runs) = full(&v);
            assert_eq!(k, keys(700), "{what}, t = {t}: every series drawn in 3D");
            assert_eq!(groups, 2, "{what}, t = {t}: each group on its own axis");
            // The late group's axis labels: drawn, fading in with the planes.
            assert!(
                runs.iter().any(|r| r.fade && numeric(r)),
                "{what}, t = {t}: the late axis's labels fade in"
            );
        }
        // The late group's series fade in: not visible at the morph's start.
        let (start, _) = picture(&viewport(spec(right), 700, &[], true));
        let late: BTreeSet<u64> = (500..700).map(key).collect();
        assert!(
            start.is_disjoint(&late),
            "{what}: none beyond the cap at the start"
        );
    }
}

#[test]
fn the_2d_endpoint_and_full_3d_over_every_layout() {
    // Left only, right only and mixed (interleaved), capped and uncapped, with and without a front
    // series beyond the cap: the morph's start is the 2D picture, and at full progress every
    // shown series is drawn.
    for n in [30u64, 2_400] {
        let layouts: [(&str, Vec<u64>); 3] = [
            ("left only", Vec::new()),
            ("right only", (0..n).collect()),
            ("mixed", (0..n).filter(|s| s % 4 == 3).collect()),
        ];
        for (name, right) in &layouts {
            let fronts: Vec<Vec<u64>> = if n > 500 {
                vec![Vec::new(), vec![3], vec![1_203], vec![1_202]]
            } else {
                vec![Vec::new(), vec![3], vec![22]]
            };
            for front in &fronts {
                let what = format!("{name}, {n} series, front {front:?}");
                assert_endpoint(|| spec(right), n, front, &what);
                let (k, groups, _) = full(&viewport_at(spec(right), n, front, Some(1.0)));
                assert_eq!(
                    k,
                    keys(n.min(2_000)),
                    "{what}: every shown series at full progress"
                );
                let want = if *name == "mixed" { 2 } else { 1 };
                assert_eq!(groups, want, "{what}: one Line chunk per axis group");
            }
        }
    }
}

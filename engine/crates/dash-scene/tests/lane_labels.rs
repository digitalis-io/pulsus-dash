//! unit:lane-labels-3d (owner decision 2026-11-30; T27 §4.3): every lane is labelled with its
//! series name at its right-hand end on the floor, a camera-facing billboard fading in with the
//! scene; with many lanes they thin evenly without overlap, the front lane and breaching lanes
//! always labelled, "+N more" past the deepest; long names are cut in the middle; a label picks
//! (hover and click select) its lane; a hovered unlabelled lane gets its label.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::{MarkItem, TextAnchor, TextRun};
use dash_scene::hover::{HoverItem, pick_item_3d};
use dash_scene::lane_labels::{
    LABEL_GAP_CSS, LABEL_LIFT_CSS, Orientation, anchor_css, hover_label, max_label_css,
    middle_ellipsis, screen_box,
};
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, Range64, Size64, Theme, ThresholdLine,
    ThresholdState, ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const CSS: Size64 = Size64 {
    w: 1000.0,
    h: 600.0,
};

fn chunk(n: u64, long: bool) -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x1abe));
    let ts: Vec<f64> = (0..30).map(|k| T0 + 120_000.0 * f64::from(k)).collect();
    for s in 0..n {
        let vs: Vec<f64> = (0..30).map(|k| f64::from(k % 5) + (s % 7) as f64).collect();
        let pod = if long {
            format!("checkout-service-{s}-very-long-deployment-name-west-europe-zone-b")
        } else {
            format!("p{s}")
        };
        let meta = SeriesMeta {
            key_hash: 0x1a00_0000 + s,
            labels: vec![("pod".into(), pod)].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

fn window() -> Range64 {
    Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    }
}

fn viewport(n: u64, spec: LineSpec, long: bool) -> Viewport {
    let spec = VisSpec::Line(spec);
    let plot = PlotCamera::idle(window(), &spec);
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: CSS,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot),
        spec,
        data: Some(chunk(n, long)),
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
    let stage = build_frame(&v).stage.unwrap_or_else(|| panic!("no stage"));
    let a = stage.plot.width / stage.plot.height;
    v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot, a, stage.box_depth));
    v
}

/// The lane label runs (billboards fading with the scene) of a built list.
fn label_runs(v: &Viewport) -> Vec<TextRun> {
    build_frame(v)
        .list
        .items
        .into_iter()
        .filter_map(|i| match i {
            MarkItem::Text { runs, .. } => Some(runs),
            _ => None,
        })
        .flatten()
        .filter(|r| {
            matches!(r.anchor, TextAnchor::Billboard | TextAnchor::Lane) && r.fade && r.scene
        })
        .collect()
}

#[test]
fn each_lane_is_labelled_at_its_right_hand_end_on_the_floor() {
    let v = viewport(4, LineSpec::new(Unit::None), false);
    let b = build_frame(&v);
    let plot = b
        .stage
        .as_ref()
        .map(|s| s.plot)
        .unwrap_or_else(|| panic!("plot"));
    let runs = label_runs(&v);
    assert_eq!(runs.len(), 4, "{runs:?}");
    let mut lanes: Vec<f32> = runs.iter().map(|r| r.lane).collect();
    lanes.sort_by(f32::total_cmp);
    assert_eq!(lanes, vec![0.0, 1.0, 2.0, 3.0]);
    for r in &runs {
        assert_eq!(r.at[0], (plot.x + plot.width - LABEL_GAP_CSS) as f32);
        assert_eq!(r.at[1], (plot.y + plot.height - LABEL_LIFT_CSS) as f32);
        assert_eq!(r.align, dash_marks::Align::Right, "inside the lane's end");
        assert!(
            r.text.starts_with("{pod=\"p"),
            "the series name: {}",
            r.text
        );
        assert_eq!(
            r.colour,
            dash_tokens::colour(Theme::Dark, dash_tokens::ColourRole::TextMuted)
        );
    }
    // Along the waterfall's diagonal depth edge: each deeper lane's anchor up and to the right.
    let p3 = b
        .pick
        .as_ref()
        .and_then(|p| p.three_d.clone())
        .unwrap_or_else(|| panic!("3d"));
    let at = |l: f64| {
        anchor_css(&v.camera, CSS, &plot, p3.spacing, l).unwrap_or_else(|| panic!("behind"))
    };
    for l in 0..3 {
        let (a, b) = (at(f64::from(l)), at(f64::from(l + 1)));
        assert!(b.x > a.x && b.y < a.y, "lane {l}: {a:?} → {b:?}");
    }
}

#[test]
fn many_lanes_thin_evenly_without_overlap_with_a_more_hint() {
    let mut spec = LineSpec::new(Unit::None);
    // Only series 1500 (value 99) breaches.
    spec.thresholds = vec![ThresholdLine {
        value: Some(50.0),
        state: ThresholdState::Failing,
        label: String::new(),
    }];
    let mut v = viewport(2000, spec, false);
    if let Some(data) = v.data.as_mut() {
        let mut b = ChunkBuilder::explicit(ChunkId(0x1abf));
        for s in 0..data.series.len() {
            let ts: Vec<f64> = (0..data.offsets[s + 1] - data.offsets[s])
                .map(|k| data.t_ms(s, k as usize))
                .collect();
            let mut vs = data.series_values(s).to_vec();
            if s == 1500 {
                vs[3] = 99.0;
            }
            let meta = SeriesMeta {
                key_hash: data.series[s].key_hash,
                labels: data.series[s].labels.clone(),
            };
            if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
                panic!("{e}");
            }
        }
        *data = Arc::new(b.finish());
    }
    let b = build_frame(&v);
    let p3 = b
        .pick
        .as_ref()
        .and_then(|p| p.three_d.clone())
        .unwrap_or_else(|| panic!("3d"));
    let labels = &p3.labels;
    assert!(
        labels.len() > 5 && labels.len() < 400,
        "thinned: {}",
        labels.len()
    );
    assert!(labels.iter().any(|l| l.lane == 0), "the front lane");
    let breach = p3.items[0].lanes[1500];
    assert!(
        labels.iter().any(|l| l.lane == breach),
        "the breaching lane {breach}"
    );
    // The thinned ones are evenly spaced (one stride), apart from the always-labelled lanes.
    let rest: Vec<u16> = labels
        .iter()
        .map(|l| l.lane)
        .filter(|l| *l != 0 && *l != breach)
        .collect();
    let gaps: std::collections::BTreeSet<u16> = rest.windows(2).map(|w| w[1] - w[0]).collect();
    assert!(gaps.len() <= 2, "even: {gaps:?}");
    // No two labels overlap on screen.
    let plot = p3.plot;
    let boxes: Vec<[f64; 4]> = labels
        .iter()
        .map(|l| {
            screen_box(
                &v.camera,
                CSS,
                &plot,
                p3.spacing,
                Orientation::Along,
                f64::from(l.lane),
                l.width,
            )
            .unwrap_or_else(|| panic!("behind"))
        })
        .collect();
    for (i, a) in boxes.iter().enumerate() {
        for b in &boxes[i + 1..] {
            let hit = a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
            assert!(!hit, "overlap: {a:?} {b:?}");
        }
    }
    let more = label_runs(&v)
        .into_iter()
        .find(|r| r.text.starts_with('+'))
        .unwrap_or_else(|| panic!("no more hint"));
    assert_eq!(more.text, format!("+{} more", 2000 - labels.len()));
    // Past the deepest label, up the depth edge, on the canvas and clear of every label.
    assert!(more.lane > f32::from(labels.iter().map(|l| l.lane).max().unwrap_or(0)));
    let hb = screen_box(
        &v.camera,
        CSS,
        &plot,
        p3.spacing,
        Orientation::Along,
        f64::from(more.lane),
        dash_axes::labels::measure(&more.text),
    )
    .unwrap_or_else(|| panic!("behind"));
    assert!(
        hb[0] >= 0.0 && hb[1] >= 0.0 && hb[2] <= CSS.w && hb[3] <= CSS.h,
        "{hb:?}"
    );
    for b in &boxes {
        let hit = hb[0] < b[2] && b[0] < hb[2] && hb[1] < b[3] && b[1] < hb[3];
        assert!(!hit, "the hint overlaps {b:?}");
    }
}

#[test]
fn long_names_are_cut_in_the_middle() {
    let full = "{pod=\"checkout-service-7-very-long-deployment-name-west-europe-zone-b\"}";
    let cut = middle_ellipsis(full, max_label_css());
    assert!(cut.contains('…'), "{cut}");
    assert!(
        cut.starts_with("{pod=\"check") && cut.ends_with("zone-b\"}"),
        "{cut}"
    );
    assert!(dash_axes::labels::measure(&cut) <= max_label_css());
    assert_eq!(
        middle_ellipsis("{pod=\"a\"}", max_label_css()),
        "{pod=\"a\"}"
    );
    let v = viewport(3, LineSpec::new(Unit::None), true);
    let p3 = build_frame(&v)
        .pick
        .and_then(|p| p.three_d.clone())
        .unwrap_or_else(|| panic!("3d"));
    for l in &p3.labels {
        assert!(l.text.contains('…') && l.full.len() > l.text.len(), "{l:?}");
    }
}

#[test]
fn a_label_picks_its_lane_for_hover_and_click() {
    let v = viewport(6, LineSpec::new(Unit::None), false);
    let snap = build_frame(&v).pick.unwrap_or_else(|| panic!("pick"));
    let p3 = snap.three_d.clone().unwrap_or_else(|| panic!("3d"));
    for l in &p3.labels {
        let a = anchor_css(&v.camera, CSS, &p3.plot, p3.spacing, f64::from(l.lane))
            .unwrap_or_else(|| panic!("behind"));
        let hit = pick_item_3d(
            &snap,
            &v.camera,
            &dash_scene::hover::PickView::at(v.view.p),
            CSS,
            a.x - l.width / 2.0,
            a.y - 4.0,
        );
        match hit {
            Some(HoverItem::Point { key, .. }) => assert_eq!(key, format!("{:016x}", l.key)),
            None => panic!("lane {}: no pick", l.lane),
        }
    }
}

#[test]
fn a_hovered_unlabelled_lane_gets_its_label() {
    let v = viewport(2000, LineSpec::new(Unit::None), false);
    let snap = build_frame(&v).pick.unwrap_or_else(|| panic!("pick"));
    let p3 = snap.three_d.clone().unwrap_or_else(|| panic!("3d"));
    let labelled = p3.labels[0].key;
    // A labelled lane's hover label is its label again at full contrast (in `text`, untinted).
    let again = hover_label(&p3, labelled, Theme::Dark).unwrap_or_else(|| panic!("none"));
    assert_eq!(
        again.colour,
        dash_tokens::colour(Theme::Dark, dash_tokens::ColourRole::Text)
    );
    assert!(!again.scene);
    let it = &p3.items[0];
    let s = (0..it.shown)
        .find(|s| {
            !p3.labels
                .iter()
                .any(|l| l.key == it.chunk.series[*s].key_hash)
        })
        .unwrap_or_else(|| panic!("all labelled"));
    let run = hover_label(&p3, it.chunk.series[s].key_hash, Theme::Dark)
        .unwrap_or_else(|| panic!("no hover label"));
    assert_eq!(run.lane, f32::from(it.lanes[s]));
    assert!(
        run.fade && run.anchor == TextAnchor::Lane,
        "along the lane by default"
    );
}

#[test]
fn labels_use_the_hosts_display_names_and_keep_them_in_full() {
    // Owner decision 2026-11-30: the 2D legend's names (`laneNames`), the raw label set without.
    let mut spec = LineSpec::new(Unit::None);
    let long = "checkout-service · a-very-long-display-name-for-the-second-lane-of-the-board";
    spec.lane_names = [
        (
            format!("{:016x}", 0x1a00_0000u64),
            "api-a · select".to_owned(),
        ),
        (format!("{:016x}", 0x1a00_0001u64), long.to_owned()),
    ]
    .into_iter()
    .collect();
    let v = viewport(3, spec, false);
    let p3 = build_frame(&v)
        .pick
        .and_then(|p| p.three_d.clone())
        .unwrap_or_else(|| panic!("3d"));
    let by_key = |k: u64| {
        p3.labels
            .iter()
            .find(|l| l.key == k)
            .unwrap_or_else(|| panic!("lane {k:x} unlabelled"))
    };
    assert_eq!(by_key(0x1a00_0000).text, "api-a · select");
    let second = by_key(0x1a00_0001);
    assert!(
        second.text.contains('…'),
        "cut in the middle: {}",
        second.text
    );
    assert_eq!(second.full, long, "the full name kept");
    // A series the host did not name keeps its label set.
    assert_eq!(by_key(0x1a00_0002).text, "{pod=\"p2\"}");
    let runs = label_runs(&v);
    assert!(runs.iter().any(|r| r.text == "api-a · select"), "drawn");
}

#[test]
fn the_spec_reads_lane_names() {
    let json = r#"{"kind":"line","title":"t","unit":{"kind":"none"},"laneNames":{"00000000000000a1":"db-01 · select"}}"#;
    match VisSpec::from_json(json) {
        Ok(VisSpec::Line(l)) => assert_eq!(
            l.lane_names.get("00000000000000a1").map(String::as_str),
            Some("db-01 · select")
        ),
        other => panic!("{other:?}"),
    }
}

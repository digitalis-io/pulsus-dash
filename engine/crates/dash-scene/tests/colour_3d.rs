//! Colour by in 3D (#485; T30-001, T30-004): a Line item built in 3D or on the morph carries both
//! views' sources and the value-space rows its fragments read (CSS px, before `view_proj`): the
//! bands cut at the threshold rows in their state colours (the base in `ok`) and the ramp's rows;
//! the 2D build keeps the 2D source only; equal series ends carry nothing (the look's colouring).
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::{ColourMode, MarkItem};
use dash_scene::{
    Band, Camera, MorphCamera, OrbitCamera, PlotCamera, Range64, SelectionIn, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const CSS: Size64 = Size64 {
    w: 1118.0,
    h: 480.0,
};

fn chunk() -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0xc3d));
    let ts: Vec<f64> = (0..20).map(|k| T0 + 180_000.0 * f64::from(k)).collect();
    for s in 0..3u64 {
        let vs: Vec<f64> = (0..20).map(|k| f64::from(k % 5) + s as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x4850_0000_0000_0000 + s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

fn spec(d2: &str, d3: &str) -> VisSpec {
    let json = format!(
        r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}},
            "thresholds":[{{"value":3,"state":"watch","label":""}},{{"value":5,"state":"failing","label":""}}],
            "colourBy":{{"d2":"{d2}","d3":"{d3}","axis":"left"}}}}"#
    );
    VisSpec::from_json(&json).unwrap_or_else(|e| panic!("{e}"))
}

/// `t`: the morph's progress (None: 2D).
fn viewport(spec: VisSpec, t: Option<f64>) -> Viewport {
    let window = Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    };
    let plot = PlotCamera::idle(window, &spec);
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
        data: Some(chunk()),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::new(SelectionIn::default()),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs::default(),
    }
}

fn lines(v: &Viewport) -> Vec<MarkItem> {
    build_frame(v)
        .list
        .items
        .into_iter()
        .filter(|i| matches!(i, MarkItem::Line { .. }))
        .collect()
}

#[test]
fn a_3d_line_carries_both_sources_and_the_value_rows() {
    let v = viewport(spec("series", "thresholds"), Some(0.5));
    let items = lines(&v);
    assert!(!items.is_empty());
    let summary = build_frame(&viewport(spec("series", "thresholds"), None)).summary;
    let Some(summary) = summary else {
        panic!("no summary")
    };
    let (p, axis) = (
        summary.plot,
        summary.value_axis.unwrap_or_else(|| panic!("no axis")),
    );
    let row = |x: f64| p.y + p.height - (x - axis.min) / (axis.max - axis.min) * p.height;
    for i in &items {
        let MarkItem::Line { colour_morph, .. } = i else {
            continue;
        };
        let Some(m) = colour_morph else {
            panic!("no colour morph on a 3D line")
        };
        assert_eq!((m.d2, m.d3), (ColourMode::Series, ColourMode::Bands));
        assert_eq!(m.bands.len(), 3, "{:?}", m.bands);
        assert!((f64::from(m.bands[0].y1_css) - row(5.0)).abs() < 1e-3);
        assert!((f64::from(m.bands[1].y1_css) - row(3.0)).abs() < 1e-3);
        assert!(m.bands.iter().all(|b| b.colour.is_some()), "the base is ok");
    }
}

#[test]
fn series_and_thresholds_keep_the_series_colour_in_the_base_band() {
    // Owner decision 2026-12-01: the base band (below 3, the last band from the top) keeps the
    // series colours; the bands above take their state colours.
    for t in [Some(0.5), Some(1.0)] {
        for i in lines(&viewport(spec("series", "seriesThresholds"), t)) {
            let MarkItem::Line { colour_morph, .. } = i else {
                continue;
            };
            let Some(m) = colour_morph else {
                panic!("no colour morph on a 3D line")
            };
            assert_eq!((m.d2, m.d3), (ColourMode::Series, ColourMode::SeriesBands));
            assert_eq!(m.bands.len(), 3, "{:?}", m.bands);
            assert_eq!(m.base_band, Some(2), "the base band, below every step");
            let watch = dash_tokens::colour(Theme::Dark, dash_tokens::ColourRole::Watch).to_f32();
            assert_eq!(m.bands[1].colour, Some(watch));
        }
    }
}

#[test]
fn value_in_3d_carries_the_ramp_rows() {
    let items = lines(&viewport(spec("value", "value"), Some(1.0)));
    let Some(MarkItem::Line { colour_morph, .. }) = items.first() else {
        panic!("no line")
    };
    let Some(m) = colour_morph else {
        panic!("no colour morph")
    };
    assert_eq!((m.d2, m.d3), (ColourMode::Ramp, ColourMode::Ramp));
    let r = m.ramp.unwrap_or_else(|| panic!("no ramp rows"));
    assert!(r.lo_css > r.hi_css, "low values lie lower: {r:?}");
}

#[test]
fn the_2d_build_and_series_ends_carry_no_morph() {
    for (d2, d3, t) in [
        ("series", "thresholds", None),
        ("series", "series", Some(1.0)),
    ] {
        for i in lines(&viewport(spec(d2, d3), t)) {
            if let MarkItem::Line { colour_morph, .. } = i {
                assert!(colour_morph.is_none(), "{d2} {d3} {t:?}");
            }
        }
    }
}

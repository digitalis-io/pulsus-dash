//! A board panel's alerts in the engine's line build (#526 part B §3.2; T27-013 (c), T27-009 (c)):
//! the tint and range areas in the under-series `Overlay` item before the `Line` item, none in 3D,
//! nothing at all without them; and the problem series stroked again by one more `Line` item after
//! the main one, from its drawn geometry (the main items unchanged), never under a hover emphasis.
mod common;

use std::sync::Arc;

use common::{T0, viewport};
use dash_marks::desc::{MarkItem, OverlayShape};
use dash_scene::{Band, Camera, OrbitCamera, Range64, Theme, VisSpec, build_frame, emphasise_2d};
use dash_tokens::{ColourRole, colour};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const KEYS: [u64; 3] = [0xa1, 0xa2, 0xa3];

/// Three series of 61 samples one second apart from T0, at about 30, 20 and 10.
fn chunk() -> Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(21));
    let ts: Vec<f64> = (0..61).map(|k| T0 + 1000.0 * f64::from(k)).collect();
    for (j, key) in KEYS.iter().enumerate() {
        let vs: Vec<f64> = (0..61)
            .map(|k| 10.0 * (3.0 - j as f64) + (f64::from(k) / 5.0).sin())
            .collect();
        let meta = SeriesMeta {
            key_hash: *key,
            labels: vec![("k".into(), format!("{key:x}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    b.finish()
}

fn window() -> Range64 {
    Range64 {
        lo: T0,
        hi: T0 + 60_000.0,
    }
}

fn list(spec: &str) -> Vec<MarkItem> {
    list_of(spec, false, None)
}

fn list_of(spec: &str, three_d: bool, hover: Option<u64>) -> Vec<MarkItem> {
    let s = match VisSpec::from_json(spec) {
        Ok(VisSpec::Line(l)) => l,
        other => panic!("{other:?}"),
    };
    let mut v = viewport(chunk(), s, window(), Band::Measure);
    if three_d {
        let plot = *v.camera.plot();
        v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot, 2.5, 0.72));
    }
    let mut l = build_frame(&v).list;
    if let Some(key) = hover {
        emphasise_2d(&mut l, key, Theme::Dark);
    }
    l.items
}

fn spec(extra: &str) -> String {
    format!(r#"{{"kind":"line","title":"T","unit":{{"kind":"none"}}{extra}}}"#)
}

fn alerts(body: &str) -> String {
    format!(r#","alerts":{{{body}}}"#)
}

/// The tint's colour: failing at `opacity.alert-span`.
fn tinted(shape: &OverlayShape) -> bool {
    let c = colour(Theme::Dark, ColourRole::Failing).0;
    let a = (f32::from(c[3]) * dash_tokens::opacity::ALERT_SPAN).round() as u8;
    matches!(shape, OverlayShape::Rect { colour, .. } if colour.0 == [c[0], c[1], c[2], a])
}

#[test]
fn under_before_series() {
    let body = format!(
        r#""tint":[{{"fromMs":{},"toMs":{},"state":"failing"}}],"areas":[{{"lo":5,"hi":15,"state":"watch"}}],"laneRows":0,"problem":[]"#,
        T0 + 10_000.0,
        T0 + 20_000.0
    );
    let items = list(&spec(&alerts(&body)));
    let under = items
        .iter()
        .position(|i| matches!(i, MarkItem::Overlay { shapes } if shapes.iter().any(tinted)));
    let line = items
        .iter()
        .position(|i| matches!(i, MarkItem::Line { .. }));
    assert!(under.is_some(), "no tint in an Overlay item");
    assert!(
        under < line,
        "the tint after the line: {under:?} vs {line:?}"
    );
    // 3D: none.
    let orbit = list_of(&spec(&alerts(&body)), true, None);
    assert!(
        !orbit.iter().any(|i| match i {
            MarkItem::Overlay { shapes } => shapes.iter().any(tinted),
            _ => false,
        }),
        "a tint in 3D"
    );
    // No alerts, or empty ones: today's list.
    let empty = alerts(r#""tint":[],"areas":[],"laneRows":0,"problem":[]"#);
    assert_eq!(
        format!("{:?}", list(&spec(&empty))),
        format!("{:?}", list(&spec("")))
    );
}

fn lines(items: &[MarkItem]) -> Vec<&MarkItem> {
    items
        .iter()
        .filter(|i| matches!(i, MarkItem::Line { .. }))
        .collect()
}

#[test]
fn problem_pass() {
    let stack = r#","style":{"fill":{"opacity":40,"gradient":"none"},"stack":{"mode":"normal","group":"A"}}"#;
    let own_group = format!(
        r#"{stack},"seriesStyle":{{"{:016x}":{{"stack":{{"mode":"normal","group":"B"}}}}}}"#,
        KEYS[1]
    );
    let problem = alerts(&format!(
        r#""tint":[],"areas":[],"laneRows":0,"problem":["{:016x}"]"#,
        KEYS[0]
    ));
    for (what, extra) in [
        ("(a) unstacked", String::new()),
        ("(b) stack: normal", stack.to_owned()),
        ("(c) a per-series stack group", own_group),
    ] {
        let plain = list(&spec(&extra));
        let marked = list(&spec(&format!("{extra}{problem}")));
        let (a, b) = (lines(&plain), lines(&marked));
        assert_eq!(b.len(), a.len() + 1, "{what}: one more Line item");
        assert_eq!(
            format!("{:?}", &marked[..plain.len() - trailing(&plain)]),
            format!("{:?}", &plain[..plain.len() - trailing(&plain)]),
            "{what}: the items before the pass"
        );
        let Some(MarkItem::Line {
            chunk,
            series,
            area,
            emphasis,
            ..
        }) = b.last().copied()
        else {
            panic!("{what}: no Line item");
        };
        assert_eq!(series.len(), 1, "{what}: one series");
        assert_eq!(
            chunk.series[0].key_hash, KEYS[0],
            "{what}: the problem series"
        );
        assert!(
            area.is_none() && emphasis.is_none(),
            "{what}: no area, no emphasis"
        );
        // On its drawn geometry: the stack's top of the first series is its own value.
        let main = match a[0] {
            MarkItem::Line { chunk, .. } => Arc::clone(chunk),
            _ => unreachable!(),
        };
        assert_eq!(
            chunk.series_values(0),
            main.series_values(0),
            "{what}: drawn values"
        );
    }
    // (d) a hover emphasis: no extra pass.
    let hovered = list_of(&spec(&problem), false, Some(KEYS[1]));
    let plain = list_of(&spec(""), false, Some(KEYS[1]));
    assert_eq!(lines(&hovered).len(), lines(&plain).len(), "(d) hover");
}

/// The items after the series (overlay, text) a problem pass is pushed before.
fn trailing(items: &[MarkItem]) -> usize {
    items
        .iter()
        .rev()
        .take_while(|i| {
            !matches!(
                i,
                MarkItem::Line { .. } | MarkItem::Marks { .. } | MarkItem::Fill { .. }
            )
        })
        .count()
}

//! unit:engine-frames (plan #68 C1 §3.3, §3.4, §5; VIZ-001, D-ROUTE): the render worker's frame
//! table, without a GPU. A line frame builds its draw list and reports `a11y` once per change,
//! with the TS `FrameSummary` keys; a kind the engine does not draw clears and reports an empty
//! summary; data errors carry the TS issue codes. Part C2a1 (§4.3, §5 `frames_apply`,
//! `presentation_capture`, `seq`, `dispose`): input records set the camera and the size, each
//! presentation reports the state it was submitted with, the acks are one per frame per tick, and
//! a frame id is never taken twice. Part C2a2 (§3.3, §5 `stage_presented`, `stage_zero_size`): a
//! completed presentation of the frame's current Resize reports the stage it was submitted with,
//! once per change, before its `drawn`.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use std::collections::BTreeSet;
use std::sync::Arc;

use dash_axes::{VisKind, layout_plot};
use dash_core::events;
use dash_core::frames::{CameraIn, Frames, Presented};
use dash_core::input::{Decoded, Record};
use dash_marks::MarkItem;
use dash_scene::{Range64, SelectionIn, Theme};
use dash_tokens::{ColourRole, colour};
use dash_wire::Chunk;
use pulsus_synth::{GALLERY_WINDOW, GalleryLine, gallery_line};
use serde_json::Value;

const TS_SUMMARY_KEYS: [&str; 12] = [
    "kind",
    "seriesTotal",
    "seriesShown",
    "fromMs",
    "toMs",
    "min",
    "max",
    "last",
    "plot",
    "valueAxis",
    "thresholdLabels",
    "eventLabels",
];

fn line50() -> (Chunk, String) {
    let (chunk, spec) = gallery_line(GalleryLine::Line50, GALLERY_WINDOW);
    let unit = serde_json::to_string(&spec.unit).unwrap_or_default();
    let json = format!(r#"{{"kind":"line","title":"50 series","unit":{unit}}}"#);
    (chunk, json)
}

fn parse(json: &str) -> Value {
    serde_json::from_str(json).unwrap_or(Value::Null)
}

fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => serde_json::json!(n.as_f64()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

fn keys(v: &Value) -> BTreeSet<String> {
    v.as_object()
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default()
}

/// The idle camera of the gallery window.
fn window() -> CameraIn {
    CameraIn {
        view: Range64::from(GALLERY_WINDOW),
        value: None,
        band: None,
    }
}

fn line_frame(f: &mut Frames, id: u32, json: &str) {
    assert!(f.create(id, Some("f1".into())));
    assert!(f.set_spec(id, json).is_ok());
    f.set_camera(id, window());
    f.resize(id, (1118.0, 240.0), 1.0, (1118, 240), 1);
}

fn resize_rec(frame: u32, seq: u32, w: f32, h: f32, dpr: f32) -> Decoded {
    Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::Resize {
            frame,
            css_w: w,
            css_h: h,
            dpr,
            device_w: (w * dpr).round() as u32,
            device_h: (h * dpr).round() as u32,
        },
    }
}

fn camera_rec(frame: u32, seq: u32, view: (f64, f64), value: (f64, f64), band: f64) -> Decoded {
    Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::Camera {
            frame,
            view,
            value,
            band,
        },
    }
}

const NAN2: (f64, f64) = (f64::NAN, f64::NAN);

fn a11y_of(f: &mut Frames, id: u32) -> Value {
    f.build(id)
        .and_then(|(_, a, _)| a)
        .map_or(Value::Null, |a| parse(&a))
}

#[test]
fn a_line_frame_reports_a11y_once_per_change() {
    let (chunk, json) = line50();
    let want = fixture::load("summary.json")
        .into_iter()
        .find(|r| r["id"] == "line-50")
        .map(|r| r["summary"].clone());
    let Some(want) = want else {
        panic!("summary.json has no line-50")
    };
    let mut f = Frames::new();
    line_frame(&mut f, 3, &json);
    f.set_chunk(3, Some(Arc::new(chunk)));
    let Some((list, a11y, _)) = f.build(3) else {
        panic!("no build")
    };
    assert!(
        list.items
            .iter()
            .any(|i| matches!(i, MarkItem::Line { .. })),
        "{:?}",
        list.items.len()
    );
    let a11y = parse(&a11y.unwrap_or_default());
    let want_keys: BTreeSet<String> = TS_SUMMARY_KEYS.iter().map(|k| (*k).to_owned()).collect();
    assert_eq!(keys(&a11y), want_keys);
    assert_eq!(norm(&a11y["plot"]), norm(&want["plot"]));
    assert_eq!(norm(&a11y["valueAxis"]), norm(&want["valueAxis"]));
    assert_eq!(a11y["seriesShown"], serde_json::json!(50));
    assert_eq!(a11y["thresholdLabels"], serde_json::json!([]));
    // Unchanged: no a11y; a theme change redraws but the summary is the same.
    assert!(matches!(f.build(3), Some((_, None, _))));
    f.set_theme(3, Theme::Light);
    let Some((light, again, _)) = f.build(3) else {
        panic!("no build after set_theme")
    };
    assert_eq!(again, None);
    assert_eq!(light.clear, colour(Theme::Light, ColourRole::Surface1));
    assert_eq!(f.size(3), Some(((1118.0, 240.0), 1.0, (1118, 240))));
    f.dispose(3);
    assert!(f.build(3).is_none());
}

#[test]
fn series_data_builds_a_local_chunk() {
    let (chunk, json) = line50();
    let mut direct = Frames::new();
    line_frame(&mut direct, 1, &json);
    direct.set_chunk(1, Some(Arc::new(chunk.clone())));
    let want = direct.build(1).and_then(|(_, a, _)| a);
    let mut f = Frames::new();
    line_frame(&mut f, 1, &json);
    f.data_begin(1);
    for (s, meta) in chunk.series.iter().enumerate() {
        let values = chunk.series_values(s);
        let t: Vec<f64> = (0..values.len()).map(|k| chunk.t_ms(s, k)).collect();
        let (names, vals): (Vec<String>, Vec<String>) = meta.labels.iter().cloned().unzip();
        let key = format!("{:016x}", meta.key_hash);
        assert!(f.data_series(1, &key, names, vals, &t, values).is_ok());
    }
    assert!(f.data_end(1).is_ok());
    let Some((list, got, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(
        got.map(|j| norm(&parse(&j))),
        want.map(|j| norm(&parse(&j)))
    );
    let id = list.items.iter().find_map(|i| match i {
        MarkItem::Line { chunk, .. } => Some(chunk.id.0),
        _ => None,
    });
    assert!(id.is_some_and(|id| id >= 1 << 63), "local id space: {id:?}");
    f.data_clear(1);
    assert!(matches!(f.build(1), Some((ref l, _, _)) if l.items.is_empty()));
}

#[test]
fn an_unsupported_kind_clears_and_reports_an_empty_summary() {
    let bars = r#"{"kind":"bars","title":"b","unit":{"kind":"none"},"stacking":"normal","categoryLabel":"level","categoryOrder":[]}"#;
    let mut f = Frames::new();
    assert!(f.create(4, None));
    assert!(f.set_spec(4, bars).is_ok());
    f.set_camera(4, window());
    f.resize(4, (300.0, 150.0), 1.0, (300, 150), 1);
    let Some((list, a11y, _)) = f.build(4) else {
        panic!("no build")
    };
    assert!(list.items.is_empty());
    let a = parse(&a11y.unwrap_or_default());
    assert_eq!(a["kind"], "bars");
    assert_eq!(
        (a["seriesTotal"].clone(), a["seriesShown"].clone()),
        (0.into(), 0.into())
    );
    for k in ["min", "max", "last", "valueAxis"] {
        assert!(a[k].is_null(), "{k}: {a}");
    }
    assert_eq!(
        norm(&a["plot"]),
        norm(&serde_json::json!({"x": 0, "y": 0, "width": 300, "height": 150}))
    );
    assert_eq!(keys(&a).len(), TS_SUMMARY_KEYS.len());
}

#[test]
fn data_and_spec_errors_carry_their_codes() {
    let (_, json) = line50();
    let mut f = Frames::new();
    line_frame(&mut f, 2, &json);
    f.data_begin(2);
    let e = f.data_series(2, "XYZ", vec![], vec![], &[1.0], &[1.0]);
    assert_eq!(e.err().map(|e| e.to_string()).as_deref(), Some("key"));
    f.data_begin(2);
    let e = f.data_series(
        2,
        "00000000000000aa",
        vec![],
        vec![],
        &[1.0, 2.0, 3.0],
        &[1.0, 2.0],
    );
    assert_eq!(e.err().map(|e| e.to_string()).as_deref(), Some("length"));
    assert!(f.set_spec(2, r#"{"kind":"pie"}"#).is_err());
    assert!(matches!(f.build(2), Some((ref l, None, _)) if l.items.is_empty()));
}

#[test]
fn events_have_the_ts_shapes() {
    let a = parse(&events::a11y(3, r#"{"kind":"line"}"#));
    assert_eq!(
        a,
        serde_json::json!({"t": "a11y", "id": 3, "ev": {"kind": "line"}})
    );
    let p = Presented {
        seq: 9,
        rseq: 4,
        css: (1118.0, 240.0),
        dpr: 1.0,
        series: 50,
        stage: None,
        pick: None,
        camera: None,
        p: 0.0,
        hover: None,
    };
    let d = parse(&events::drawn(3, &p, 10.5, 12.0));
    assert_eq!(
        norm(&d),
        norm(
            &serde_json::json!({"t": "drawn", "id": 3, "ev": {"cssWidth": 1118, "cssHeight": 240, "dpr": 1}, "startMs": 10.5, "endMs": 12, "series": 50, "seq": 9, "rseq": 4})
        )
    );
    assert_eq!(
        parse(&events::created(3)),
        serde_json::json!({"t": "created", "id": 3})
    );
    assert_eq!(
        parse(&events::applied(3, 0xFFFF_FFFF)),
        serde_json::json!({"t": "applied", "id": 3, "seq": 4_294_967_295_u32})
    );
    let fl = parse(&events::failed(3, events::FailReason::Readback));
    assert_eq!(
        fl,
        serde_json::json!({"t": "failed", "id": 3, "reason": "readback"})
    );
    let s = parse(&events::failed(1, events::FailReason::Surface));
    assert_eq!(s["reason"], "surface");
}

#[test]
fn frames_apply() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    // No camera yet: the frame is cleared and reports nothing.
    let Some((list, a11y, _)) = f.build(1) else {
        panic!("no build")
    };
    assert!(list.items.is_empty());
    assert_eq!(a11y, None);
    // 12:00:00.25–12:59:59.75: the summary's window is the camera's view, unrounded.
    let view = (GALLERY_WINDOW.0 + 250.0, GALLERY_WINDOW.1 - 250.0);
    assert_eq!(f.apply(&camera_rec(1, 2, view, NAN2, f64::NAN)), Some(1));
    let a = a11y_of(&mut f, 1);
    assert_eq!(
        (a["fromMs"].as_f64(), a["toMs"].as_f64()),
        (Some(view.0), Some(view.1))
    );
    assert_eq!(a["valueAxis"]["manual"], false);
    let measured_x = a["plot"]["x"].as_f64();
    // A value range: the axis is manual at 0..10.
    assert_eq!(
        f.apply(&camera_rec(1, 3, view, (0.0, 10.0), f64::NAN)),
        Some(1)
    );
    let a = a11y_of(&mut f, 1);
    assert_eq!(
        norm(&a["valueAxis"]),
        norm(&serde_json::json!({"min": 0, "max": 10, "manual": true}))
    );
    // A fixed band of 60 px.
    assert_eq!(f.apply(&camera_rec(1, 4, view, (0.0, 10.0), 60.0)), Some(1));
    let a = a11y_of(&mut f, 1);
    assert_eq!(
        a["plot"]["x"].as_f64(),
        Some(layout_plot(VisKind::Line, 1118.0, 240.0, 60.0, 0.0, 0.0).x)
    );
    // NaN band: measured again.
    assert_eq!(f.apply(&camera_rec(1, 5, view, NAN2, f64::NAN)), Some(1));
    let a = a11y_of(&mut f, 1);
    assert_eq!(a["plot"]["x"].as_f64(), measured_x);
    assert!(measured_x.is_some());
    // hi = lo: rejected and counted; the camera stays, the frame presents again.
    assert_eq!(f.bad(), 0);
    assert_eq!(
        f.apply(&camera_rec(1, 6, (view.0, view.0), NAN2, f64::NAN)),
        Some(1)
    );
    assert_eq!(f.bad(), 1);
    // An unknown (disposed) frame: ignored, not bad.
    assert_eq!(f.apply(&camera_rec(9, 1, view, NAN2, f64::NAN)), None);
    assert_eq!(f.apply(&resize_rec(9, 2, 10.0, 10.0, 1.0)), None);
    assert_eq!(f.bad(), 1);
    // The value range and band checks of `from_record`.
    assert!(CameraIn::from_record((1.0, 2.0), (f64::NAN, 1.0), f64::NAN).is_none());
    assert!(CameraIn::from_record((1.0, 2.0), (3.0, 3.0), f64::NAN).is_none());
    assert!(CameraIn::from_record((1.0, 2.0), NAN2, -1.0).is_none());
    assert!(CameraIn::from_record((f64::INFINITY, 2.0), NAN2, f64::NAN).is_none());
    assert_eq!(
        CameraIn::from_record((1.0, 2.0), (0.0, 5.0), 0.0),
        Some(CameraIn {
            view: Range64 { lo: 1.0, hi: 2.0 },
            value: Some(Range64 { lo: 0.0, hi: 5.0 }),
            band: Some(0.0)
        })
    );
}

fn drawn_of(events: &[String]) -> Vec<Value> {
    events
        .iter()
        .map(|e| parse(e))
        .filter(|v| v["t"] == "drawn")
        .collect()
}

#[test]
fn presentation_capture() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    let view = GALLERY_WINDOW;
    assert_eq!(f.apply(&resize_rec(1, 1, 300.0, 150.0, 1.0)), Some(1));
    assert_eq!(f.apply(&camera_rec(1, 2, view, NAN2, f64::NAN)), Some(1));
    assert!(f.build(1).is_some());
    let Some(p1) = f.submit(1) else {
        panic!("no presentation")
    };
    // Applied while p1 is in flight: p1 still reports what it was submitted with.
    assert_eq!(
        f.apply(&camera_rec(1, 3, (view.0, view.1 - 1.0), NAN2, f64::NAN)),
        Some(1)
    );
    assert_eq!(f.apply(&resize_rec(1, 4, 300.0, 150.0, 2.0)), Some(1));
    let d1 = drawn_of(&f.complete(1, &p1, 1.0, 2.0));
    assert_eq!(d1.len(), 1);
    assert_eq!(
        norm(&d1[0]["ev"]),
        norm(&serde_json::json!({"cssWidth": 300, "cssHeight": 150, "dpr": 1}))
    );
    assert_eq!(
        (d1[0]["seq"].as_u64(), d1[0]["rseq"].as_u64()),
        (Some(2), Some(1))
    );
    assert_eq!(d1[0]["series"], 50);
    assert!(f.build(1).is_some());
    let Some(p2) = f.submit(1) else {
        panic!("no presentation")
    };
    let d2 = drawn_of(&f.complete(1, &p2, 3.0, 4.0));
    assert_eq!(d2.len(), 1);
    assert_eq!(
        norm(&d2[0]["ev"]),
        norm(&serde_json::json!({"cssWidth": 300, "cssHeight": 150, "dpr": 2}))
    );
    assert_eq!(
        (d2[0]["seq"].as_u64(), d2[0]["rseq"].as_u64()),
        (Some(4), Some(4))
    );
    // A presentation dropped by its read-back (Rerun) is never completed: nothing is emitted for
    // it, and the acks are only `applied`.
    let _dropped = f.submit(1);
    assert!(drawn_of(&f.take_applied()).is_empty());
}

#[test]
fn seq_applied_once_per_frame_per_tick() {
    let mut f = Frames::new();
    assert!(f.create(5, None));
    assert!(f.create(6, None));
    // A zero-size frame Z = 5: records apply and are acked though it never draws.
    for cycle in 0..20u32 {
        let base = cycle * 1_500;
        for s in 1..=1_500u32 {
            let seq = base + s;
            assert_eq!(
                f.apply(&camera_rec(
                    5,
                    seq,
                    (1.0, 2.0 + f64::from(seq)),
                    NAN2,
                    f64::NAN
                )),
                Some(5)
            );
        }
        if cycle == 0 {
            assert_eq!(f.apply(&resize_rec(6, 1, 0.0, 0.0, 1.0)), Some(6));
        }
        let acks: Vec<Value> = f.take_applied().iter().map(|e| parse(e)).collect();
        let mut want = vec![serde_json::json!({"t": "applied", "id": 5, "seq": base + 1_500})];
        if cycle == 0 {
            want.push(serde_json::json!({"t": "applied", "id": 6, "seq": 1}));
        }
        assert_eq!(acks, want, "cycle {cycle}");
        assert!(f.take_applied().is_empty(), "none without records");
        let Some(p) = f.submit(5) else {
            panic!("no presentation")
        };
        assert!(f.complete(5, &p, 0.0, 0.0).is_empty(), "no drawn at size 0");
    }
}

#[test]
fn dispose_and_frame_ids() {
    let (_, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(3, None));
    assert!(f.set_spec(3, &json).is_ok());
    f.set_camera(3, window());
    // An id at or below the highest seen is refused; the first 3 is untouched.
    assert!(!f.create(3, Some("again".into())));
    assert!(!f.create(2, None));
    assert_eq!(f.frame_id(3), None);
    assert!(f.contains(3));
    assert!(f.create(4, None));
    // A disposed id is never taken again, and its later records are ignored.
    f.dispose(3);
    assert!(!f.create(3, None));
    assert_eq!(f.apply(&camera_rec(3, 7, (1.0, 2.0), NAN2, f64::NAN)), None);
    assert_eq!(f.bad(), 0);
    assert!(f.take_applied().is_empty());
}

/// Review r1 MINOR: a rejected Camera after a completed presentation still presents, so its seq
/// reaches a `drawn` (the adapter's settle) while the camera stays as it was.
#[test]
fn a_rejected_camera_still_presents() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 300.0, 150.0, 1.0)), Some(1));
    assert_eq!(
        f.apply(&camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN)),
        Some(1)
    );
    let before = a11y_of(&mut f, 1);
    assert_eq!(
        (before["fromMs"].as_f64(), before["toMs"].as_f64()),
        (Some(GALLERY_WINDOW.0), Some(GALLERY_WINDOW.1))
    );
    let Some(p) = f.submit(1) else {
        panic!("no presentation")
    };
    let d = drawn_of(&f.complete(1, &p, 1.0, 2.0));
    assert_eq!(d[0]["seq"].as_u64(), Some(2));
    assert_eq!(f.take_applied().len(), 1);
    // The previous presentation completed; now a rejected Camera (hi < lo).
    let reversed = (GALLERY_WINDOW.1, GALLERY_WINDOW.0);
    assert_eq!(
        f.apply(&camera_rec(1, 3, reversed, NAN2, f64::NAN)),
        Some(1),
        "the frame presents again"
    );
    assert_eq!(f.bad(), 1);
    let Some((_, a11y, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(a11y, None, "the camera is unchanged");
    let Some(p) = f.submit(1) else {
        panic!("no presentation")
    };
    let d = drawn_of(&f.complete(1, &p, 3.0, 4.0));
    assert_eq!(d.len(), 1);
    assert_eq!(
        (d[0]["seq"].as_u64(), d[0]["rseq"].as_u64()),
        (Some(3), Some(1))
    );
    let acks: Vec<Value> = f.take_applied().iter().map(|e| parse(e)).collect();
    assert_eq!(
        acks,
        [serde_json::json!({"t": "applied", "id": 1, "seq": 3})]
    );
}

fn events_of(events: &[String]) -> Vec<Value> {
    events.iter().map(|e| parse(e)).collect()
}

/// Builds and submits frame `id`: the presentation, its list's CSS size and its summary.
fn present(f: &mut Frames, id: u32) -> (Presented, (f64, f64), Value) {
    let Some((list, a11y, _)) = f.build(id) else {
        panic!("no build")
    };
    let Some(p) = f.submit(id) else {
        panic!("no presentation")
    };
    (p, list.css, a11y.map_or(Value::Null, |a| parse(&a)))
}

/// The `stage` events of a completion, and whether each came before the `drawn`.
fn stages_of(events: &[Value]) -> Vec<Value> {
    let drawn_at = events.iter().position(|e| e["t"] == "drawn");
    events
        .iter()
        .enumerate()
        .filter(|(_, e)| e["t"] == "stage")
        .map(|(k, e)| {
            assert!(
                drawn_at.is_some_and(|d| k < d),
                "stage before its drawn: {events:?}"
            );
            e.clone()
        })
        .collect()
}

/// The stage of a line-50 presentation (C2b: with its pick count, line-50's 1 440 samples).
fn stage_json(plot: dash_axes::PlotRect, domain: (f64, f64), label_w: f64) -> Value {
    norm(&serde_json::json!({
        "plot": {"x": plot.x, "y": plot.y, "width": plot.width, "height": plot.height},
        "domain": {"min": domain.0, "max": domain.1},
        "labelW": label_w,
        "pickCount": 1440,
        // #69 Part 1: the 3D form's box depth (the gallery's 50 series; dash-scene `box_depth`).
        "boxDepth": dash_scene::depth::box_depth(50),
    }))
}

fn domain_of(a: &Value) -> (f64, f64) {
    (
        a["valueAxis"]["min"].as_f64().unwrap_or(f64::NAN),
        a["valueAxis"]["max"].as_f64().unwrap_or(f64::NAN),
    )
}

/// Plan #68 C2a2 §5 `stage_presented` (r1 #1, #2): the stage of a completed presentation, never of
/// a dropped or pending one, null for an empty plot, re-reported only when it changes.
#[test]
fn stage_presented() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    let view = GALLERY_WINDOW;
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    assert_eq!(f.apply(&camera_rec(1, 2, view, NAN2, 60.0)), Some(1));
    let (p1, _, a1) = present(&mut f, 1);
    let e1 = events_of(&f.complete(1, &p1, 1.0, 2.0));
    let s1 = stages_of(&e1);
    assert_eq!(s1.len(), 1, "{e1:?}");
    assert_eq!(
        (s1[0]["id"].as_u64(), s1[0]["rseq"].as_u64()),
        (Some(1), Some(1))
    );
    let plot = layout_plot(VisKind::Line, 1118.0, 240.0, 60.0, 0.0, 0.0);
    assert_eq!(
        norm(&s1[0]["stage"]),
        stage_json(plot, domain_of(&a1), 60.0)
    );

    // (a) A Resize whose presentation is dropped (Retry): nothing for it; the next one reports.
    assert_eq!(f.apply(&resize_rec(1, 3, 600.0, 240.0, 1.0)), Some(1));
    // The summary changes with the first build after the Resize (p2's).
    let (_p2, _, a3) = present(&mut f, 1);
    let (p3, _, _) = present(&mut f, 1);
    let s3 = stages_of(&events_of(&f.complete(1, &p3, 3.0, 4.0)));
    assert_eq!(s3.len(), 1);
    assert_eq!(s3[0]["rseq"].as_u64(), Some(3));
    let plot600 = layout_plot(VisKind::Line, 600.0, 240.0, 60.0, 0.0, 0.0);
    assert_eq!(
        norm(&s3[0]["stage"]),
        stage_json(plot600, domain_of(&a3), 60.0)
    );

    // (b) Awaiting its read-back: nothing until it completes.
    assert_eq!(f.apply(&resize_rec(1, 4, 900.0, 240.0, 1.0)), Some(1));
    let (p4, _, a4) = present(&mut f, 1);
    assert!(stages_of(&events_of(&f.take_applied())).is_empty());
    let s4 = stages_of(&events_of(&f.complete(1, &p4, 5.0, 6.0)));
    assert_eq!(s4.len(), 1);
    let plot900 = layout_plot(VisKind::Line, 900.0, 240.0, 60.0, 0.0, 0.0);
    assert_eq!(
        norm(&s4[0]["stage"]),
        stage_json(plot900, domain_of(&a4), 60.0)
    );

    // (c) An empty plot withdraws the stage; a valid size reports it again.
    assert_eq!(f.apply(&resize_rec(1, 5, 10.0, 10.0, 1.0)), Some(1));
    let (p6, css6, _) = present(&mut f, 1);
    assert_eq!(css6, (10.0, 10.0));
    let s6 = stages_of(&events_of(&f.complete(1, &p6, 7.0, 8.0)));
    assert_eq!(s6.len(), 1);
    assert_eq!(s6[0]["stage"], Value::Null);
    assert_eq!(s6[0]["rseq"].as_u64(), Some(5));
    assert_eq!(f.apply(&resize_rec(1, 6, 1118.0, 240.0, 1.0)), Some(1));
    let (p7, _, a7) = present(&mut f, 1);
    let s7 = stages_of(&events_of(&f.complete(1, &p7, 9.0, 10.0)));
    assert_eq!(s7.len(), 1);
    assert_eq!(
        norm(&s7[0]["stage"]),
        stage_json(plot, domain_of(&a7), 60.0)
    );

    // (d) A NaN band: the measured width; the same stage is not reported again.
    assert_eq!(f.apply(&camera_rec(1, 7, view, NAN2, f64::NAN)), Some(1));
    let (p8, _, a8) = present(&mut f, 1);
    let s8 = stages_of(&events_of(&f.complete(1, &p8, 11.0, 12.0)));
    assert_eq!(s8.len(), 1);
    let x = a8["plot"]["x"].as_f64().unwrap_or(f64::NAN);
    let measured = s8[0]["stage"]["labelW"].as_f64().unwrap_or(f64::NAN);
    assert_eq!(
        layout_plot(VisKind::Line, 1118.0, 240.0, measured, 0.0, 0.0).x,
        x
    );
    assert_ne!(
        measured, 60.0,
        "precondition: the measured band is not the held one"
    );
    let (p9, _, _) = present(&mut f, 1);
    let e9 = events_of(&f.complete(1, &p9, 13.0, 14.0));
    assert!(stages_of(&e9).is_empty(), "{e9:?}");
    assert_eq!(e9.iter().filter(|e| e["t"] == "drawn").count(), 1);
}

/// Plan #68 C2a2 §5 `stage_zero_size` (r3 #4): a completion of an older Resize never reports; the
/// first completion after any applied Resize always does, also with the same content.
#[test]
fn stage_zero_size() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 800.0, 240.0, 1.0)), Some(1));
    assert_eq!(
        f.apply(&camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN)),
        Some(1)
    );
    let (p1, _, _) = present(&mut f, 1);
    let s1 = stages_of(&events_of(&f.complete(1, &p1, 1.0, 2.0)));
    assert_eq!(s1.len(), 1);
    let stage1 = s1[0]["stage"].clone();
    assert!(stage1.is_object());
    // An r1 submission in flight; then Resize 0×240 (r2): the worker presents nothing at r2.
    let (late, _, _) = present(&mut f, 1);
    assert_eq!(f.apply(&resize_rec(1, 3, 0.0, 240.0, 1.0)), Some(1));
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(list.css.0, 0.0, "no presentation at size 0");
    let e = events_of(&f.complete(1, &late, 3.0, 4.0));
    assert!(stages_of(&e).is_empty(), "a stale completion: {e:?}");
    // r3, then r4: each reports S1 with its own rseq.
    for (seq, at) in [(4u32, 5.0), (5, 7.0)] {
        assert_eq!(f.apply(&resize_rec(1, seq, 800.0, 240.0, 1.0)), Some(1));
        let (p, _, _) = present(&mut f, 1);
        let s = stages_of(&events_of(&f.complete(1, &p, at, at + 1.0)));
        assert_eq!(s.len(), 1, "rseq {seq}");
        assert_eq!(s[0]["rseq"].as_u64(), Some(u64::from(seq)));
        assert_eq!(s[0]["stage"], stage1);
    }
}

// Plan #68 C2b §5: hover, select and the overlay on engine frames.

/// C2a2 §5's `lineData`: 61 samples over 12:00–13:00, value `30·i/60`, key `…a1`.
const T0: f64 = GALLERY_WINDOW.0;
const W0: (f64, f64) = (GALLERY_WINDOW.0, GALLERY_WINDOW.0 + 3_600_000.0);

fn line_data(f: &mut Frames, id: u32, n: usize) {
    let t: Vec<f64> = (0..n).map(|i| T0 + 60_000.0 * i as f64).collect();
    let v: Vec<f64> = (0..n).map(|i| 30.0 * i as f64 / 60.0).collect();
    f.data_begin(id);
    if n > 0 {
        let r = f.data_series(id, "00000000000000a1", Vec::new(), Vec::new(), &t, &v);
        assert!(r.is_ok(), "{r:?}");
    }
    assert!(f.data_end(id).is_ok());
}

const LINE: &str = r#"{"kind":"line","title":"T","unit":{"kind":"none"}}"#;

fn overlay_rec(frame: u32, seq: u32, hover: u8, x: f64, y: f64, key: u32) -> Decoded {
    Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::Overlay {
            frame,
            hover,
            boxed: 0,
            x,
            y,
            key,
            box_x0: 0.0,
            box_x: 0.0,
        },
    }
}

fn select_rec(frame: u32, seq: u32, x: f64, y: f64) -> Decoded {
    Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::Select { frame, x, y },
    }
}

/// A presented line frame (Resize s1 800×240, Camera s2 at `view`), completed: its presentation.
fn presented(f: &mut Frames, data: impl FnOnce(&mut Frames), view: (f64, f64)) -> Presented {
    assert!(f.create(1, None));
    assert!(f.set_spec(1, LINE).is_ok());
    data(f);
    assert_eq!(f.apply(&resize_rec(1, 1, 800.0, 240.0, 1.0)), Some(1));
    assert_eq!(f.apply(&camera_rec(1, 2, view, NAN2, f64::NAN)), Some(1));
    let (p, _, _) = present(f, 1);
    let _ = f.complete(1, &p, 1.0, 2.0);
    let _ = f.take_applied();
    p
}

fn plot_of(p: &Presented) -> dash_axes::PlotRect {
    match &p.stage {
        Some(s) => s.plot,
        None => panic!("no stage"),
    }
}

/// The overlay item of a list: the last item (#69 Part 1: the layer's own Overlay, the time axis's
/// ticks, comes before it).
fn overlay_of(list: &dash_marks::DrawList) -> Vec<dash_marks::OverlayShape> {
    match list.items.last() {
        Some(MarkItem::Overlay { shapes }) => shapes.clone(),
        other => panic!("the overlay is last: {other:?}"),
    }
}

/// Builds frame `id`: its list and its `hover` event (parsed).
fn build_hover(f: &mut Frames, id: u32) -> (dash_marks::DrawList, Value) {
    let Some((list, _, hover)) = f.build(id) else {
        panic!("no build")
    };
    (list, hover.map_or(Value::Null, |h| parse(&h)))
}

/// Plan #68 C2b §5 `overlay_order` (r1 #1, T02-024): the list drawn in a tick carries the hover
/// that tick emits.
#[test]
fn overlay_order() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    assert_eq!(
        f.apply(&camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN)),
        Some(1)
    );
    let (p, _, _) = present(&mut f, 1);
    let _ = f.complete(1, &p, 1.0, 2.0);
    let plot = plot_of(&p);
    let mid = plot.y + plot.height / 2.0;
    let mut seen = Vec::new();
    for (seq, frac) in [(3u32, 0.3), (4, 0.6)] {
        let x = plot.x + frac * plot.width;
        assert_eq!(f.apply(&overlay_rec(1, seq, 1, x, mid, 0)), Some(1));
        let (list, h) = build_hover(&mut f, 1);
        assert_eq!(h["oseq"].as_u64(), Some(u64::from(seq)), "{h}");
        let x_css = h["ev"]["xCss"].as_f64().unwrap_or(f64::NAN);
        assert!(x_css.is_finite(), "a hover at {frac}: {h}");
        let shapes = overlay_of(&list);
        let Some(dash_marks::OverlayShape::Rect { css, .. }) = shapes.first() else {
            panic!("no crosshair: {shapes:?}")
        };
        assert_eq!(css[0], dash_scene::camera::js_round(x_css) as f32, "{frac}");
        seen.push(css[0]);
    }
    assert_ne!(seen[0], seen[1]);
    assert_eq!(f.apply(&overlay_rec(1, 5, 0, 0.0, 0.0, 0)), Some(1));
    let (list, h) = build_hover(&mut f, 1);
    assert_eq!(h["oseq"].as_u64(), Some(5));
    assert!(h["ev"].is_null(), "{h}");
    assert!(overlay_of(&list).is_empty(), "no crosshair and no dot");
}

/// T27-016: a pointer's moves before a tick give one `hover`, the last one's, and the lines stay the
/// picture kept of the same layer build from tick to tick, whichever of them is hovered.
#[test]
fn a_burst_of_moves_is_one_hover() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    f.set_keeps(true);
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    let camera = camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN);
    assert_eq!(f.apply(&camera), Some(1));
    let (p, _, _) = present(&mut f, 1);
    let _ = f.complete(1, &p, 1.0, 2.0);
    assert!(f.take_kept(1).is_none(), "no pointer, nothing kept");
    let plot = plot_of(&p);
    let builds = f.layer_builds();
    let mut seq = 2;
    let mut lanes = Vec::new();
    for from in [0.1, 0.4, 0.7] {
        for k in 0..20 {
            seq += 1;
            let x = plot.x + (from + f64::from(k) * 0.01) * plot.width;
            let y = plot.y + (0.1 + from) * plot.height;
            assert_eq!(f.apply(&overlay_rec(1, seq, 1, x, y, 0)), Some(1));
        }
        let (_, h) = build_hover(&mut f, 1);
        assert_eq!(h["oseq"].as_u64(), Some(u64::from(seq)), "the last: {h}");
        assert!(build_hover(&mut f, 1).1.is_null(), "one hover, not twenty");
        lanes.push(h["ev"]["lane"].clone());
        let Some((build, kept)) = f.take_kept(1) else {
            panic!("the lines are kept")
        };
        assert_eq!((build, f.layer_builds()), (builds, builds));
        let hovered = !lanes[lanes.len() - 1].is_null();
        assert_eq!(kept.variant != 0, hovered, "dimmed for a hovered line");
    }
    assert!(lanes.iter().any(|l| !l.is_null()), "a line was hovered");
    // A new layer under a resting pointer: drawn whole first, kept from the next tick on.
    for (k, tick) in [2u32, 3].into_iter().enumerate() {
        seq += 1;
        let window = (GALLERY_WINDOW.0 + f64::from(tick), GALLERY_WINDOW.1);
        let camera = camera_rec(1, seq, window, NAN2, f64::NAN);
        assert_eq!(f.apply(&camera), Some(1));
        let _ = f.build(1);
        assert!(f.take_kept(1).is_none(), "{k}: it moves");
    }
    let _ = f.build(1);
    assert!(f.take_kept(1).is_some(), "it rests");
    f.set_keeps(false);
    let _ = f.build(1);
    assert!(f.take_kept(1).is_none(), "not on T1");
}

/// T27-016: with one dot the line in hand is the nearest within reach, not only the one right under the pointer.
#[test]
fn one_dot_emphasises_the_nearest() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    let camera = camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN);
    assert_eq!(f.apply(&camera), Some(1));
    let (p, _, _) = present(&mut f, 1);
    let plot = plot_of(&p);
    let lit = |list: &dash_marks::DrawList| {
        list.items.iter().any(
            |i| matches!(i, MarkItem::Line { emphasis: Some(e), .. } if e.matched.contains(&true)),
        )
    };
    let mut off = 0;
    let mut seq = 2;
    for k in 0..40 {
        seq += 1;
        let y = plot.y + f64::from(k) * 6.0;
        let x = plot.x + 0.4 * plot.width;
        assert_eq!(f.apply(&overlay_rec(1, seq, 1, x, y, 0)), Some(1));
        f.set_one_dot(1, false);
        let (all, h) = build_hover(&mut f, 1);
        f.set_one_dot(1, true);
        let (one, _) = build_hover(&mut f, 1);
        let (lane, near) = (&h["ev"]["lane"], &h["ev"]["nearest"]);
        assert_eq!(lit(&all), !lane.is_null(), "all: {h}");
        assert_eq!(lit(&one), !lane.is_null() || !near.is_null(), "one: {h}");
        off += u32::from(lane.is_null() && !near.is_null());
    }
    assert!(off > 0, "some place is off the line and in its reach");
}

/// Plan #68 C2b §5 `frames_overlay` (T02-024): one `hover` per applied Overlay, from the build
/// after it; an Overlay does not rebuild the layer, a Camera does; a bad Overlay is counted.
#[test]
fn frames_overlay() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    assert_eq!(
        f.apply(&camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN)),
        Some(1)
    );
    let (p, _, _) = present(&mut f, 1);
    let _ = f.complete(1, &p, 1.0, 2.0);
    let Some(pick) = p.pick.clone() else {
        panic!("the presentation has no pick")
    };
    let plot = plot_of(&p);
    let (x, y) = (plot.x + 0.3 * plot.width, plot.y + 20.0);
    let builds = f.layer_builds();
    assert_eq!(f.apply(&overlay_rec(1, 5, 1, x, y, 0)), Some(1));
    let (_, h) = build_hover(&mut f, 1);
    let want = dash_scene::hover::hover_at(&pick, dash_scene::hover::HoverAt::Pointer { x, y });
    assert!(want.is_some(), "precondition: a hover there");
    assert_eq!(
        norm(&h),
        norm(&serde_json::json!({"t": "hover", "id": 1, "oseq": 5, "ev": want}))
    );
    // The next build emits nothing: no Overlay since.
    let (_, h) = build_hover(&mut f, 1);
    assert!(h.is_null(), "{h}");
    assert_eq!(f.apply(&overlay_rec(1, 6, 0, 0.0, 0.0, 0)), Some(1));
    let (_, h) = build_hover(&mut f, 1);
    assert_eq!(
        norm(&h),
        norm(&serde_json::json!({"t": "hover", "id": 1, "oseq": 6, "ev": null}))
    );
    assert_eq!(
        f.layer_builds(),
        builds,
        "an Overlay does not rebuild the layer"
    );
    // hover 3: rejected, counted, acked.
    let bad = f.bad();
    assert_eq!(f.apply(&overlay_rec(1, 7, 3, x, y, 0)), Some(1));
    assert_eq!(f.bad(), bad + 1);
    assert_eq!(
        events_of(&f.take_applied()),
        [serde_json::json!({"t": "applied", "id": 1, "seq": 7})]
    );
    let (_, h) = build_hover(&mut f, 1);
    assert!(h.is_null(), "a bad Overlay emits no hover: {h}");
    // Non-finite pointer and box coordinates are rejected too.
    for d in [
        overlay_rec(1, 8, 1, f64::NAN, y, 0),
        Decoded {
            seq: 9,
            t_ms: 0.0,
            rec: Record::Overlay {
                frame: 1,
                hover: 0,
                boxed: 1,
                x: 0.0,
                y: 0.0,
                key: 0,
                box_x0: 10.0,
                box_x: f64::INFINITY,
            },
        },
        Decoded {
            seq: 10,
            t_ms: 0.0,
            rec: Record::Overlay {
                frame: 1,
                hover: 0,
                boxed: 2,
                x: 0.0,
                y: 0.0,
                key: 0,
                box_x0: 0.0,
                box_x: 0.0,
            },
        },
    ] {
        let before = f.bad();
        assert_eq!(f.apply(&d), Some(1));
        assert_eq!(f.bad(), before + 1, "{d:?}");
    }
    // A Camera rebuilds the layer and emits no hover.
    let before = f.layer_builds();
    assert_eq!(
        f.apply(&camera_rec(
            1,
            11,
            (GALLERY_WINDOW.0, GALLERY_WINDOW.1 + 1.0),
            NAN2,
            f64::NAN
        )),
        Some(1)
    );
    let (_, h) = build_hover(&mut f, 1);
    assert!(h.is_null(), "{h}");
    assert_eq!(f.layer_builds(), before + 1);
}

/// Plan #68 C2b §5 `frames_select` (ADR-0025, T25-005): a click picks on the presentation on
/// screen, never a newer state; nothing without one.
#[test]
fn frames_select() {
    // (a) No completion yet: no event, but the frame is dirtied and the record acked.
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, LINE).is_ok());
    line_data(&mut f, 1, 61);
    assert_eq!(f.apply(&resize_rec(1, 1, 800.0, 240.0, 1.0)), Some(1));
    assert_eq!(f.apply(&camera_rec(1, 2, W0, NAN2, f64::NAN)), Some(1));
    assert_eq!(f.apply(&select_rec(1, 3, 300.0, 100.0)), Some(1));
    assert!(f.take_events().is_empty());
    assert_eq!(
        events_of(&f.take_applied()),
        [serde_json::json!({"t": "applied", "id": 1, "seq": 3})]
    );

    // (b) p1 (W0) completed; Camera W1 applied and p2 submitted, not completed: W0's pick.
    let mut f = Frames::new();
    let p1 = presented(&mut f, |f| line_data(f, 1, 61), W0);
    let plot = plot_of(&p1);
    let w1 = (W0.0 + 1_800_000.0, W0.1 + 1_800_000.0);
    assert_eq!(f.apply(&camera_rec(1, 3, w1, NAN2, f64::NAN)), Some(1));
    let (_p2, _, _) = present(&mut f, 1);
    let x = plot.x + 0.3 * plot.width;
    let Some(s) = p1.pick.as_ref() else {
        panic!("p1 has no pick")
    };
    let y = s.axis.y(9.0);
    assert_eq!(f.apply(&select_rec(1, 4, x, y)), Some(1));
    let ev = events_of(&f.take_events());
    assert_eq!(
        norm(&serde_json::Value::Array(ev)),
        norm(&serde_json::json!([{"t": "select", "id": 1, "item": {
            "kind": "point", "key": "00000000000000a1", "tMs": T0 + 18.0 * 60_000.0, "value": 9.0
        }}]))
    );

    // (c) A zero-size presentation completed: nothing is on screen.
    assert_eq!(f.apply(&resize_rec(1, 5, 0.0, 240.0, 1.0)), Some(1));
    let (p0, css, _) = present(&mut f, 1);
    assert_eq!(css.0, 0.0);
    let _ = f.complete(1, &p0, 3.0, 4.0);
    assert_eq!(f.apply(&select_rec(1, 6, x, y)), Some(1));
    assert!(f.take_events().is_empty());

    // (d) A non-finite click is rejected.
    let bad = f.bad();
    assert_eq!(f.apply(&select_rec(1, 7, f64::NAN, y)), Some(1));
    assert_eq!(f.bad(), bad + 1);
    assert!(f.take_events().is_empty());
}

/// Plan #68 C2b §5 `stage_pick_count`: the stage carries the samples of series 0 (the keyboard
/// crosshair's range), 0 without a series.
#[test]
fn stage_pick_count() {
    for (n, want) in [(61usize, 61u64), (0, 0)] {
        let mut f = Frames::new();
        assert!(f.create(1, None));
        assert!(f.set_spec(1, LINE).is_ok());
        line_data(&mut f, 1, n);
        assert_eq!(f.apply(&resize_rec(1, 1, 800.0, 240.0, 1.0)), Some(1));
        assert_eq!(f.apply(&camera_rec(1, 2, W0, NAN2, f64::NAN)), Some(1));
        let (p, _, _) = present(&mut f, 1);
        let s = stages_of(&events_of(&f.complete(1, &p, 1.0, 2.0)));
        assert_eq!(s.len(), 1, "{n} samples");
        assert_eq!(
            s[0]["stage"]["pickCount"].as_u64(),
            Some(want),
            "{n} samples: {s:?}"
        );
    }
}

/// Code review r1 (plan #68 C2b): a key index from the previous stage's `pickCount` after
/// `setData` shortened series 0 (the new stage not yet on main) is clamped to the last sample of
/// the presented data: a finite hover of the new data's last sample, never a NaN time. With no
/// sample at all there is no hover.
#[test]
fn key_index_past_new_data() {
    let mut f = Frames::new();
    let _ = presented(&mut f, |f| line_data(f, 1, 61), W0);
    // The data shrinks to 31 samples; main still has pickCount 61 and sends End (60).
    line_data(&mut f, 1, 31);
    assert_eq!(f.apply(&overlay_rec(1, 3, 2, 0.0, 0.0, 60)), Some(1));
    let (_, h) = build_hover(&mut f, 1);
    let ev = &h["ev"];
    assert_eq!(ev["source"], "keyboard", "{h}");
    assert_eq!(ev["tMs"].as_f64(), Some(T0 + 30.0 * 60_000.0), "{h}");
    assert!(ev["xCss"].as_f64().is_some_and(f64::is_finite), "{h}");
    assert_eq!(ev["rows"][0]["value"].as_f64(), Some(15.0), "{h}");
    // No series left: no hover.
    line_data(&mut f, 1, 0);
    assert_eq!(f.apply(&overlay_rec(1, 4, 2, 0.0, 0.0, 30)), Some(1));
    let (_, h) = build_hover(&mut f, 1);
    assert!(h["ev"].is_null(), "{h}");
}

/// Plan #68 C2c1 §5 `frames_events` (§4.2, ADR-0023): `set_events` is a layer input; the band moves
/// the stage's plot down by `EVENT_BAND` (18 px) at the next completion, and back without events;
/// the summary's label boxes stay empty until #69; an Overlay alone after it reuses the layer.
#[test]
fn frames_events() {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    assert_eq!(
        f.apply(&camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN)),
        Some(1)
    );
    let (p0, _, _) = present(&mut f, 1);
    let _ = f.complete(1, &p0, 1.0, 2.0);
    let plot0 = plot_of(&p0);
    let builds = f.layer_builds();
    f.set_events(1, vec![GALLERY_WINDOW.0 + 1_800_000.0]);
    let (p1, _, a1) = present(&mut f, 1);
    assert_eq!(f.layer_builds(), builds + 1, "events rebuild the layer");
    assert_eq!(a1["thresholdLabels"], serde_json::json!([]), "{a1}");
    assert_eq!(a1["eventLabels"], serde_json::json!([]), "{a1}");
    let s1 = stages_of(&events_of(&f.complete(1, &p1, 3.0, 4.0)));
    assert_eq!(s1.len(), 1, "the band flip is reported");
    assert_eq!(s1[0]["stage"]["plot"]["y"].as_f64(), Some(plot0.y + 18.0));
    assert_eq!(
        s1[0]["stage"]["plot"]["height"].as_f64(),
        Some(plot0.height - 18.0)
    );
    // An Overlay alone: the layer (with its event line) is reused, the hover overlay after it.
    let builds = f.layer_builds();
    let plot1 = plot_of(&p1);
    let x = plot1.x + 0.3 * plot1.width;
    assert_eq!(
        f.apply(&overlay_rec(1, 3, 1, x, plot1.y + 20.0, 0)),
        Some(1)
    );
    let (list, _) = build_hover(&mut f, 1);
    assert_eq!(
        f.layer_builds(),
        builds,
        "an Overlay does not rebuild the layer"
    );
    let overlays = list
        .items
        .iter()
        .filter(|i| matches!(i, MarkItem::Overlay { .. }))
        .count();
    assert_eq!(overlays, 2, "the layer Overlay, then the hover's");
    // No events: the band goes.
    f.set_events(1, Vec::new());
    let (p2, _, _) = present(&mut f, 1);
    assert_eq!(f.layer_builds(), builds + 1);
    let s2 = stages_of(&events_of(&f.complete(1, &p2, 5.0, 6.0)));
    assert_eq!(s2.len(), 1);
    assert_eq!(s2[0]["stage"]["plot"]["y"].as_f64(), Some(plot0.y));
}

/// Plan #68 C2c2 §5 `frames_selection`: the selection is a layer input. Setting it rebuilds the
/// layer once (the Line item gains its emphasis, the band its rect); an Overlay alone reuses it.
#[test]
fn frames_selection() {
    let (chunk, json) = line50();
    let key3 = format!("{:016x}", chunk.series[3].key_hash);
    let mut f = Frames::new();
    assert!(f.create(1, None));
    assert!(f.set_spec(1, &json).is_ok());
    f.set_chunk(1, Some(Arc::new(chunk)));
    assert_eq!(f.apply(&resize_rec(1, 1, 1118.0, 240.0, 1.0)), Some(1));
    assert_eq!(
        f.apply(&camera_rec(1, 2, GALLERY_WINDOW, NAN2, f64::NAN)),
        Some(1)
    );
    let (p0, _, _) = present(&mut f, 1);
    let _ = f.complete(1, &p0, 1.0, 2.0);
    let builds = f.layer_builds();
    let t0 = GALLERY_WINDOW.0;
    f.set_selection(
        1,
        dash_scene::SelectionIn::new(
            [key3.as_str()],
            Some(t0 + 600_000.0),
            Some(t0 + 1_200_000.0),
        ),
        false,
    );
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(
        f.layer_builds(),
        builds + 1,
        "a selection rebuilds the layer"
    );
    let matched = list.items.iter().find_map(|i| match i {
        MarkItem::Line { emphasis, .. } => emphasis.as_ref().map(|e| e.matched.clone()),
        _ => None,
    });
    let want: Vec<bool> = (0..50).map(|i| i == 3).collect();
    assert_eq!(matched, Some(want), "the Line item's emphasis");
    let band = colour(Theme::Dark, ColourRole::Selection);
    let band_drawn = list.items.iter().any(|i| match i {
        MarkItem::Overlay { shapes } => shapes
            .iter()
            .any(|s| matches!(s, dash_marks::OverlayShape::Rect { colour, .. } if *colour == band)),
        _ => false,
    });
    assert!(band_drawn, "the band");
    let builds = f.layer_builds();
    let Some(stage) = p0.stage.as_ref() else {
        panic!("no stage")
    };
    let x = stage.plot.x + 0.3 * stage.plot.width;
    assert_eq!(
        f.apply(&overlay_rec(1, 3, 1, x, stage.plot.y + 20.0, 0)),
        Some(1)
    );
    let (list, _) = build_hover(&mut f, 1);
    assert_eq!(
        f.layer_builds(),
        builds,
        "an Overlay does not rebuild the layer"
    );
    assert!(
        list.items.iter().any(|i| matches!(
            i,
            MarkItem::Line {
                emphasis: Some(_),
                ..
            }
        )),
        "the reused layer keeps the emphasis"
    );
}

/// Plan #68 C2d1 §5 `probe_synth` (the probe build): `synth_f1c` makes F1c's grid in the frame
/// (`f1a`'s values, key hashes 0..series), on two frames; an impossible size fails without a
/// trap and leaves the frame's data as it was; a repeat replaces the chunk with an equal one and
/// drops the old one.
#[cfg(feature = "probe")]
#[test]
fn probe_synth() {
    let json = r#"{"kind":"line","title":"F1c","unit":{"kind":"none"}}"#;
    let mut f = Frames::new();
    line_frame(&mut f, 1, json);
    assert!(f.create(2, None));
    assert!(f.set_spec(2, json).is_ok());
    let want = match pulsus_synth::reference::f1a(10, 1000) {
        Ok(r) => r.chunk,
        Err(e) => panic!("f1a: {e}"),
    };
    let same = |got: &Chunk| {
        assert_eq!(got.time, want.time, "the grid");
        assert_eq!(got.offsets, want.offsets, "10 series × 1 000");
        assert_eq!(got.series, want.series, "the series metas");
        assert_eq!(got.finite, want.finite, "the finite range");
        assert!(
            got.values
                .iter()
                .zip(&want.values)
                .all(|(a, b)| a.to_bits() == b.to_bits())
                && got.values.len() == want.values.len(),
            "f1a's values"
        );
        let keys: Vec<u64> = got.series.iter().map(|s| s.key_hash).collect();
        assert_eq!(keys, (0..10).collect::<Vec<u64>>(), "key hashes 0..9");
    };
    let _ = f.build(1);
    let builds = f.layer_builds();
    assert!(f.synth_f1c(1, 10, 1000), "synth on frame 1");
    let Some(first) = f.chunk(1) else {
        panic!("frame 1 has no chunk")
    };
    same(&first);
    assert!(f.build(1).is_some());
    assert_eq!(f.layer_builds(), builds + 1, "the frame is dirty");
    assert!(f.synth_f1c(2, 10, 1000), "synth on frame 2");
    match f.chunk(2) {
        Some(c) => same(&c),
        None => panic!("frame 2 has no chunk"),
    }
    // An impossible size: false, no trap, the data unchanged and the frame not dirtied.
    let _ = f.build(1);
    let builds = f.layer_builds();
    assert!(
        !f.synth_f1c(1, u32::MAX, u32::MAX),
        "an impossible size fails"
    );
    match f.chunk(1) {
        Some(c) => assert!(Arc::ptr_eq(&c, &first), "the data unchanged"),
        None => panic!("frame 1 lost its chunk"),
    }
    assert!(f.build(1).is_some());
    assert_eq!(
        f.layer_builds(),
        builds,
        "a failed synth does not dirty the frame"
    );
    // Unknown frame.
    assert!(!f.synth_f1c(9, 10, 1000), "no frame 9");
    // Repeated: an equal chunk, and the old one has no other owner.
    assert!(f.synth_f1c(1, 10, 1000), "synth again");
    match f.chunk(1) {
        Some(c) => {
            same(&c);
            assert!(!Arc::ptr_eq(&c, &first), "a new chunk");
        }
        None => panic!("frame 1 has no chunk"),
    }
    assert_eq!(Arc::strong_count(&first), 1, "the old chunk was dropped");
}

/// (lanes, front move) of the first Line item of frame 1's current build.
fn front_of(f: &mut Frames) -> (Vec<u16>, (u32, u32, f32)) {
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    list.items
        .iter()
        .find_map(|i| match i {
            MarkItem::Line { lanes, depth, .. } => {
                Some((lanes.clone().unwrap_or_default(), depth.front_move))
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no line"))
}

/// Frame 1 with line-50's first four series in the oblique 3D view, at rest.
fn waterfall() -> Frames {
    let (chunk, json) = line50();
    let mut f = Frames::new();
    line_frame(&mut f, 1, &json);
    f.set_chunk(1, Some(Arc::new(chunk)));
    let view = Decoded {
        seq: 2,
        t_ms: 0.0,
        rec: Record::View {
            frame: 1,
            mode: 2,
            projection: 2,
            v: [1.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.5, 0.0, 0.6, 1.0],
        },
    };
    f.apply(&view);
    f.set_now(0.0);
    let _ = f.build(1);
    f
}

#[test]
fn a_new_selection_moves_its_series_to_the_front_over_the_motion_token() {
    let mut f = waterfall();
    let key = |s: usize| format!("{:016x}", line50().0.series[s].key_hash);
    f.set_selection(1, SelectionIn::new([key(2).as_str()], None, None), false);
    f.set_now(0.0);
    let (lanes, mv) = front_of(&mut f);
    assert_eq!(&lanes[..4], &[1, 2, 0, 3], "the new order");
    assert_eq!((mv.0, mv.1), (0, 2), "from series 0 in front to series 2");
    assert!(
        mv.2 < 0.05,
        "the move starts where the old order was: {mv:?}"
    );
    f.set_now(150.0);
    let (_, mid) = front_of(&mut f);
    assert!(mid.2 > 0.2 && mid.2 < 0.8, "halfway: {mid:?}");
    f.set_now(310.0);
    let (_, end) = front_of(&mut f);
    assert_eq!(end.2, 1.0, "done after motion.morph-3d");
}

#[test]
fn under_reduced_motion_the_front_cuts() {
    let mut f = waterfall();
    let key = format!("{:016x}", line50().0.series[2].key_hash);
    f.set_selection(1, SelectionIn::new([key.as_str()], None, None), true);
    f.set_now(0.0);
    let (lanes, mv) = front_of(&mut f);
    assert_eq!(&lanes[..4], &[1, 2, 0, 3]);
    assert_eq!(mv.2, 1.0, "no move: {mv:?}");
}

#[test]
fn a_click_in_3d_picks_the_lane_as_presented() {
    let mut f = waterfall();
    let key2 = line50().0.series[2].key_hash;
    let Some(p) = f.submit(1) else {
        panic!("no presentation")
    };
    let _ = f.complete(1, &p, 1.0, 2.0);
    let snap = p.pick.clone().unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    let plot = p3.plot;
    let (z, y) = p3
        .lane_and_y(key2, GALLERY_WINDOW.0 + 1_800_000.0)
        .unwrap_or_else(|| panic!("series 2 not drawn"));
    let cam = p.camera.unwrap_or_else(|| panic!("no presented camera"));
    let css = dash_scene::Size64 {
        w: f64::from(p.css.0),
        h: f64::from(p.css.1),
    };
    let world = glam::DVec3::new(0.5 * plot.width / plot.height, y, z);
    let at = dash_scene::camera::world_to_css(&cam, css, &plot, world)
        .unwrap_or_else(|| panic!("behind"));
    let click = Decoded {
        seq: 9,
        t_ms: 0.0,
        rec: Record::Select {
            frame: 1,
            x: at.x,
            y: at.y,
        },
    };
    f.apply(&click);
    let events = f.take_events();
    let ev = parse(events.last().unwrap_or_else(|| panic!("no select")));
    assert_eq!(ev["item"]["key"], format!("{key2:016x}"));
}

#[test]
fn a_new_look_builds_again_for_its_label_placement_and_a_new_pose_does_not() {
    // Owner decision 2026-11-30: the lane labels are placed for the look's pose.
    let mut f = waterfall();
    let builds = f.layer_builds();
    let view = |seq: u32, projection: u8, yaw: f64| Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::View {
            frame: 1,
            mode: 2,
            projection,
            v: [1.0, 1.0, yaw, 0.3, 1.0, 1.0, 0.5, 0.0, 0.4, 1.0],
        },
    };
    f.apply(&view(3, 2, 0.0));
    let _ = f.build(1);
    assert_eq!(f.layer_builds(), builds, "the same look: no build");
    f.apply(&view(4, 3, 0.2));
    let _ = f.build(1);
    assert_eq!(f.layer_builds(), builds + 1, "the perspective look builds");
    f.apply(&view(5, 3, 0.5));
    let _ = f.build(1);
    assert_eq!(f.layer_builds(), builds + 1, "an orbit moves the view only");
}

#[test]
fn an_orbit_places_the_lane_labels_again_without_a_build() {
    // Owner bug 2026-12-03: the labels follow the camera; only their runs and the pick's change.
    let mut f = waterfall();
    let view = |seq: u32, yaw: f64, pitch: f64| Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::View {
            frame: 1,
            mode: 2,
            projection: 3,
            v: [1.0, 1.0, yaw, pitch, 1.0, 1.0, 0.5, 0.0, 0.4, 1.0],
        },
    };
    let labelled = |f: &mut Frames| {
        let Some((list, _, _)) = f.build(1) else {
            panic!("no build")
        };
        let runs: Vec<f32> = list
            .items
            .iter()
            .filter_map(|i| match i {
                dash_marks::MarkItem::Text { runs, .. } => Some(runs),
                _ => None,
            })
            .flatten()
            .filter(|r| dash_scene::lane_labels::is_lane_run(r) && !r.text.starts_with('+'))
            .map(|r| r.lane)
            .collect();
        let p = f.submit(1).unwrap_or_else(|| panic!("no presentation"));
        let picked: Vec<f32> = p
            .pick
            .as_ref()
            .and_then(|s| s.three_d.as_ref())
            .map(|p3| p3.labels.iter().map(|l| f32::from(l.lane)).collect())
            .unwrap_or_default();
        assert_eq!(
            runs, picked,
            "the drawn labels are the ones a click picks on"
        );
        runs
    };
    f.apply(&view(3, 0.2, 0.3));
    let a = labelled(&mut f);
    let builds = f.layer_builds();
    f.apply(&view(4, 1.2, 0.9));
    let b = labelled(&mut f);
    assert_eq!(f.layer_builds(), builds, "an orbit builds no layer");
    assert_ne!(a, b, "placed again for the new pose");
    f.apply(&view(5, 0.2, 0.3));
    let c = labelled(&mut f);
    assert!(!c.is_empty() && c.contains(&0.0), "the front lane: {c:?}");
}

/// Frame 1 in the waterfall at rest, presented, and the CSS point on series `s`'s line.
fn on_lane(f: &mut Frames, s: usize) -> glam::DVec2 {
    let key = line50().0.series[s].key_hash;
    let Some(p) = f.submit(1) else {
        panic!("no presentation")
    };
    let _ = f.complete(1, &p, 1.0, 2.0);
    let snap = p.pick.clone().unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    let (z, y) = p3
        .lane_and_y(key, GALLERY_WINDOW.0 + 1_800_000.0)
        .unwrap_or_else(|| panic!("series {s} not drawn"));
    let cam = p.camera.unwrap_or_else(|| panic!("no presented camera"));
    let css = dash_scene::Size64 {
        w: f64::from(p.css.0),
        h: f64::from(p.css.1),
    };
    let world = glam::DVec3::new(0.5 * p3.plot.width / p3.plot.height, y, z);
    dash_scene::camera::world_to_css(&cam, css, &p3.plot, world).unwrap_or_else(|| panic!("behind"))
}

/// The list's hover emphasis after the pointer rests at `at` (None: leaves).
fn hover_after(f: &mut Frames, seq: u32, at: Option<glam::DVec2>) -> Option<(u32, f32)> {
    let (hover, x, y) = at.map_or((0, 0.0, 0.0), |a| (1, a.x, a.y));
    f.apply(&overlay_rec(1, seq, hover, x, y, 0));
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    list.view.hover
}

#[test]
fn the_hovered_lane_is_emphasised_over_the_motion_token_and_clears_on_leave() {
    // Owner decision 2026-11-30: no lane is emphasised at rest; the hover brings one in.
    let mut f = waterfall();
    let at = on_lane(&mut f, 2);
    let Some((rest, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(rest.view.hover, None, "nothing at rest");
    f.set_now(1000.0);
    let (lane, k0) = hover_after(&mut f, 10, Some(at)).unwrap_or_else(|| panic!("no hover"));
    assert!(k0 < 0.05, "it starts: {k0}");
    assert!(f.hover_moving(1), "the frame keeps presenting");
    f.set_now(1060.0);
    let (_, mid) = f
        .build(1)
        .and_then(|(l, _, _)| l.view.hover)
        .unwrap_or_else(|| panic!("no hover"));
    assert!(mid > 0.3 && mid < 0.7, "halfway: {mid}");
    f.set_now(1130.0);
    let (l2, whole) = f
        .build(1)
        .and_then(|(l, _, _)| l.view.hover)
        .unwrap_or_else(|| panic!("no hover"));
    assert_eq!((l2, whole), (lane, 1.0), "whole after 120 ms");
    assert!(!f.hover_moving(1));
    assert_eq!(hover_after(&mut f, 11, None), None, "cleared on leave");
}

#[test]
fn under_reduced_motion_the_hover_emphasis_cuts() {
    let mut f = waterfall();
    f.set_selection(
        1,
        SelectionIn::new(std::iter::empty::<&str>(), None, None),
        true,
    );
    let at = on_lane(&mut f, 1);
    f.set_now(500.0);
    let (_, k) = hover_after(&mut f, 10, Some(at)).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(k, 1.0);
    assert!(!f.hover_moving(1));
}

#[test]
fn with_nothing_selected_no_lane_is_drawn_as_selected() {
    // Owner decision 2026-11-30: the front lane is no selection of its own.
    let mut f = waterfall();
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    let depths: Vec<_> = list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { depth, .. } => Some(*depth),
            _ => None,
        })
        .collect();
    assert!(!depths.is_empty() && depths.iter().all(|d| !d.selected));
    let key = format!("{:016x}", line50().0.series[2].key_hash);
    f.set_selection(1, SelectionIn::new([key.as_str()], None, None), true);
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert!(
        list.items
            .iter()
            .any(|i| matches!(i, MarkItem::Line { depth, .. } if depth.selected))
    );
}

/// The emphasis of each Line item of `list` (#535).
fn emphases(list: &dash_marks::DrawList) -> Vec<Option<dash_marks::Emphasis>> {
    list.items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { emphasis, .. } => Some(emphasis.clone()),
            _ => None,
        })
        .collect()
}

/// The shown series a hover emphasises on `list`, and its mode; None for no emphasis.
fn emphasised(list: &dash_marks::DrawList) -> Option<(Vec<usize>, dash_marks::EmphasisMode)> {
    let e = emphases(list).into_iter().flatten().next()?;
    let on = e
        .matched
        .iter()
        .enumerate()
        .filter_map(|(s, m)| m.then_some(s))
        .collect();
    Some((on, e.mode))
}

fn build_list(f: &mut Frames) -> dash_marks::DrawList {
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    list
}

#[test]
fn a_2d_hover_emphasises_the_line_under_the_pointer_else_the_hosts_series() {
    use dash_marks::EmphasisMode::{Hover, Selection};
    let (chunk, json) = line50();
    let mut f = Frames::new();
    line_frame(&mut f, 1, &json);
    f.set_chunk(1, Some(Arc::new(chunk.clone())));
    assert_eq!(emphasised(&build_list(&mut f)), None, "nothing at rest");
    // The host's series (a legend row, the keyboard's row).
    let key = |s: usize| format!("{:016x}", chunk.series[s].key_hash);
    f.set_emphasis(1, Some(&key(3)));
    assert_eq!(emphasised(&build_list(&mut f)), Some((vec![3], Hover)));
    // The pointer on series 7's sample at the middle: its line wins, and the hover names it.
    let Some(p) = f.submit(1) else {
        panic!("no presentation")
    };
    let _ = f.complete(1, &p, 1.0, 2.0);
    let snap = p.pick.clone().unwrap_or_else(|| panic!("no pick"));
    let k = 400;
    let t = chunk.t_ms(7, k);
    let x = snap.axis.plot.x
        + (t - snap.view.lo) / (snap.view.hi - snap.view.lo) * snap.axis.plot.width;
    let y = snap.axis.y(chunk.series_values(7)[k]);
    f.apply(&overlay_rec(1, 10, 1, x, y, 0));
    let Some((list, _, hover)) = f.build(1) else {
        panic!("no build")
    };
    let hover = parse(&hover.unwrap_or_default());
    assert_eq!(
        hover["ev"]["lane"].as_str(),
        Some(key(7).as_str()),
        "{hover}"
    );
    assert_eq!(emphasised(&list), Some((vec![7], Hover)));
    // Away from every line: the host's again; it cleared: none.
    let far = snap.axis.plot.y - 50.0;
    f.apply(&overlay_rec(1, 11, 1, x, far, 0));
    assert_eq!(emphasised(&build_list(&mut f)), Some((vec![3], Hover)));
    f.set_emphasis(1, None);
    assert_eq!(emphasised(&build_list(&mut f)), None);
    // An active selection wins over the hover.
    f.set_emphasis(1, Some(&key(3)));
    f.set_selection(1, SelectionIn::new([key(5).as_str()], None, None), true);
    assert_eq!(emphasised(&build_list(&mut f)), Some((vec![5], Selection)));
}

#[test]
fn the_keyboard_crosshairs_row_emphasises_its_lane_in_3d_as_the_pointer_does() {
    // #535: stepping the keyboard crosshair's row gives the pointer hover's emphasis.
    let mut f = waterfall();
    let at = on_lane(&mut f, 2);
    f.set_now(1000.0);
    let (lane, _) = hover_after(&mut f, 10, Some(at)).unwrap_or_else(|| panic!("no hover"));
    assert_eq!(hover_after(&mut f, 11, None), None);
    let key = format!("{:016x}", line50().0.series[2].key_hash);
    f.apply(&overlay_rec(1, 12, 2, 0.0, 0.0, 10));
    f.set_emphasis(1, Some(&key));
    f.set_now(2000.0);
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(
        list.view.hover.map(|(l, _)| l),
        Some(lane),
        "the row's lane"
    );
    f.set_now(2200.0);
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(list.view.hover, Some((lane, 1.0)), "whole after 120 ms");
    f.set_emphasis(1, None);
    let Some((list, _, _)) = f.build(1) else {
        panic!("no build")
    };
    assert_eq!(list.view.hover, None, "cleared with the row");
}

/// #410 r2 (finding 6): the presented lists share the cached layer's fill mesh and dashed lanes'
/// chunk: a camera change in the look and a hover clone references, never the mesh.
#[test]
fn camera_and_hover_frames_share_the_layers_fill_mesh() {
    let (chunk, json) = line50();
    let json = json.replacen(
        "{",
        r#"{"style":{"fill":{"opacity":30,"gradient":"opacity"},"dash":[6,3]},"#,
        1,
    );
    let mut f = Frames::new();
    line_frame(&mut f, 1, &json);
    f.set_chunk(1, Some(Arc::new(chunk)));
    let view = |seq: u32, yaw: f64| Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::View {
            frame: 1,
            mode: 2,
            projection: 3,
            v: [1.0, 1.0, yaw, 0.3, 1.0, 1.0, 0.5, 0.0, 0.4, 1.0],
        },
    };
    f.apply(&view(2, 0.2));
    f.set_now(0.0);
    let mesh = |f: &mut Frames| {
        let Some((list, _, _)) = f.build(1) else {
            panic!("no build")
        };
        let fill = list.items.iter().find_map(|i| match i {
            MarkItem::Fill {
                vertices,
                lanes: Some(l),
                ..
            } => Some((vertices.clone(), l.below_css.clone())),
            _ => None,
        });
        let line = list.items.iter().find_map(|i| match i {
            MarkItem::Line { chunk, .. } => Some(chunk.clone()),
            _ => None,
        });
        match (fill, line) {
            (Some(m), Some(c)) => (m, c),
            _ => panic!("no lane fill or line"),
        }
    };
    let ((v0, b0), c0) = mesh(&mut f);
    let builds = f.layer_builds();
    // An orbit in the same look, then a hover on it.
    f.apply(&view(3, 0.5));
    let ((v1, b1), c1) = mesh(&mut f);
    f.apply(&overlay_rec(1, 4, 1, 500.0, 120.0, 0));
    let ((v2, b2), c2) = mesh(&mut f);
    assert_eq!(f.layer_builds(), builds, "no layer build");
    assert!(
        Arc::ptr_eq(&v0, &v1) && Arc::ptr_eq(&v0, &v2),
        "the fill's vertices"
    );
    assert!(
        Arc::ptr_eq(&b0, &b1) && Arc::ptr_eq(&b0, &b2),
        "the fill's distances"
    );
    assert!(
        Arc::ptr_eq(&c0, &c1) && Arc::ptr_eq(&c0, &c2),
        "the dashed lanes' chunk"
    );
}

/// #410 part 2: the 3D marks' shapes (bars' boxes) are shared, not copied, by every presented
/// list of a layer: an orbit and a hover reuse the layer's allocation.
#[test]
fn camera_and_hover_frames_share_the_layers_marks() {
    let (chunk, json) = line50();
    let json = json.replacen("{", r#"{"style":{"draw":"bars"},"#, 1);
    let mut f = Frames::new();
    line_frame(&mut f, 1, &json);
    f.set_chunk(1, Some(Arc::new(chunk)));
    let view = |seq: u32, yaw: f64| Decoded {
        seq,
        t_ms: 0.0,
        rec: Record::View {
            frame: 1,
            mode: 2,
            projection: 3,
            v: [1.0, 1.0, yaw, 0.3, 1.0, 1.0, 0.5, 0.0, 0.4, 1.0],
        },
    };
    f.apply(&view(2, 0.2));
    f.set_now(0.0);
    let shapes = |f: &mut Frames| {
        let Some((list, _, _)) = f.build(1) else {
            panic!("no build")
        };
        match list.items.iter().find_map(|i| match i {
            MarkItem::Marks {
                shapes,
                lanes: Some(_),
                ..
            } => Some(shapes.clone()),
            _ => None,
        }) {
            Some(s) => s,
            None => panic!("no lane marks"),
        }
    };
    let s0 = shapes(&mut f);
    let builds = f.layer_builds();
    f.apply(&view(3, 0.5));
    let s1 = shapes(&mut f);
    f.apply(&overlay_rec(1, 4, 1, 500.0, 120.0, 0));
    let s2 = shapes(&mut f);
    assert_eq!(f.layer_builds(), builds, "no layer build");
    assert!(!s0.is_empty());
    assert!(
        Arc::ptr_eq(&s0, &s1) && Arc::ptr_eq(&s0, &s2),
        "the marks' shapes"
    );
}

//! The JSON events the render worker posts to the main thread (plan #68 C1 §3.4): `a11y` (the TS
//! `FrameSummary`), `drawn` (ADR-0019, with the times and series count of the `chart-draw`
//! measure) and `failed` (the frame falls back to Canvas 2D). Part C2a1 (§3.4) adds `created` (the
//! frame's input records may be published), `applied` (the ack of a frame's records in one tick)
//! and the seqs of a `drawn`'s presentation. Part C2b (§3.3) adds `hover` and `select`, and the
//! stage's `pickCount`. `engine_tick` joins them into one JSON array per frame.

use dash_marks::DrawnEvent;
use dash_scene::StageInfo;
use dash_scene::hover::{HoverItem, HoverOut};
use serde_json::{Value, json};

use crate::frames::Presented;

/// Why a frame falls back to Canvas 2D.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailReason {
    /// Its surface could not be configured or presented.
    Surface,
    /// Its status read-back failed three times in a row.
    Readback,
    /// A device restore landed on another tier than its canvas was set up for.
    Tier,
}

impl FailReason {
    pub fn as_str(self) -> &'static str {
        match self {
            FailReason::Surface => "surface",
            FailReason::Readback => "readback",
            FailReason::Tier => "tier",
        }
    }
}

/// `{"t":"a11y","id":…,"ev":<summary>}`; `summary_json` is one JSON object.
pub fn a11y(id: u32, summary_json: &str) -> String {
    format!(r#"{{"t":"a11y","id":{id},"ev":{summary_json}}}"#)
}

/// `{"t":"drawn","id":…,"ev":{"cssWidth","cssHeight","dpr"},"startMs":…,"endMs":…,"series":…,
/// "seq":…,"rseq":…}` of the presentation `p` (its CSS size, DPR and series as captured at submit);
/// the times are on the main thread's time origin.
pub fn drawn(id: u32, p: &Presented, start_ms: f64, end_ms: f64) -> String {
    let ev = DrawnEvent {
        css_width: f64::from(p.css.0),
        css_height: f64::from(p.css.1),
        dpr: f64::from(p.dpr),
    };
    json!({
        "t": "drawn",
        "id": id,
        "ev": ev,
        "startMs": start_ms,
        "endMs": end_ms,
        "series": p.series,
        "seq": p.seq,
        "rseq": p.rseq,
    })
    .to_string()
}

/// `{"t":"stage","id":…,"rseq":…,"stage":{"plot":{x,y,width,height},"domain":{min,max}|null,
/// "labelW":…,"pickCount":…}|null}` (plan #68 C2a2 §3.3, C2b §3.3): the stage of a completed
/// presentation of Resize `rseq`; null withdraws it.
pub fn stage(id: u32, rseq: u32, stage: Option<&StageInfo>) -> String {
    let st = stage.map_or(Value::Null, |s| {
        json!({
            "plot": s.plot,
            "domain": s.domain.map_or(Value::Null, |d| json!({"min": d.lo, "max": d.hi})),
            "labelW": s.band_w,
            "pickCount": s.pick_count,
            "boxDepth": s.box_depth,
        })
    });
    json!({"t": "stage", "id": id, "rseq": rseq, "stage": st}).to_string()
}

/// `{"t":"hover","id":…,"oseq":…,"ev":<HoverEvent>|null}` (plan #68 C2b §3.3): the hover of the
/// frame's Overlay record `oseq`, from the build of the tick that applied it.
pub fn hover(id: u32, oseq: u32, ev: Option<&HoverOut>) -> String {
    json!({"t": "hover", "id": id, "oseq": oseq, "ev": ev}).to_string()
}

/// `{"t":"select","id":…,"item":<HoverItem>|null}` (plan #68 C2b §3.3): a Select record answered
/// against the presentation on screen.
pub fn select(id: u32, item: Option<&HoverItem>) -> String {
    json!({"t": "select", "id": id, "item": item}).to_string()
}

/// `{"t":"box","id":…,"box":…|null,"click":…}` (ADR-0100): the box now under the pointer, or the one
/// that was pressed.
pub fn boxed(id: u32, box_id: Option<u32>, click: bool) -> String {
    json!({"t": "box", "id": id, "box": box_id, "click": click}).to_string()
}

/// `{"t":"places","id":…,"at":[[x,y,0|1],…]}` (ADR-0100): where a scene's names go, CSS px to a
/// tenth, and whether each is in sight.
pub fn places(id: u32, at: &[(glam::DVec2, bool)]) -> String {
    let tenth = |v: f64| (v * 10.0).round() / 10.0;
    let at: Vec<Value> = at
        .iter()
        .map(|(p, seen)| json!([tenth(p.x), tenth(p.y), u8::from(*seen)]))
        .collect();
    json!({"t": "places", "id": id, "at": at}).to_string()
}

/// `{"t":"created","id":…}`: `frame_create` took the id.
pub fn created(id: u32) -> String {
    json!({"t": "created", "id": id}).to_string()
}

/// `{"t":"applied","id":…,"seq":…}`: the last seq of the frame's records applied this tick.
pub fn applied(id: u32, seq: u32) -> String {
    json!({"t": "applied", "id": id, "seq": seq}).to_string()
}

/// `{"t":"tier","tier":"t1"|"t2","status":1|2,"adapter":…}`: the engine's tier, runtime status
/// (T03 §9.3) and adapter after a device restore changed the tier.
pub fn tier(t: dash_gpu::Tier, adapter: &str) -> String {
    let (name, status) = match t {
        dash_gpu::Tier::T1 => ("t1", 1),
        dash_gpu::Tier::T2 => ("t2", 2),
    };
    json!({"t": "tier", "tier": name, "status": status, "adapter": adapter}).to_string()
}

/// `{"t":"failed","id":…,"reason":"surface"|"readback"|"tier"}`.
pub fn failed(id: u32, reason: FailReason) -> String {
    json!({"t": "failed", "id": id, "reason": reason.as_str()}).to_string()
}

/// `{"t":"fatal","reason":…}`: the engine cannot go on (a second device loss within 60 s); the
/// main thread treats it as a second trap (plan #68 C1 §4.3).
pub fn fatal(reason: &str) -> String {
    json!({"t": "fatal", "reason": reason}).to_string()
}

/// The events of one tick as a JSON array, or "" when there are none.
pub fn batch(events: &[String]) -> String {
    if events.is_empty() {
        return String::new();
    }
    let mut s = String::from("[");
    s.push_str(&events.join(","));
    s.push(']');
    s
}

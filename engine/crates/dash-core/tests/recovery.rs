//! unit:engine-recovery-policy (plan #68 C1 §4.3, review r1 #2, #3): device loss while idle,
//! repeated loss within 60 s, a failed restore and a restore on another tier.
use dash_core::recovery::{
    FatalCategory, GpuErrorKind, InitFailure, LossAction, LossPolicy, LostReason, Restored, lines,
    restore_events, restored, surface_failed,
};
use dash_gpu::Tier;
use serde_json::{Value, json};

fn parse(events: &[String]) -> Vec<Value> {
    events
        .iter()
        .map(|e| serde_json::from_str(e).unwrap_or(Value::Null))
        .collect()
}

#[test]
fn a_second_loss_within_60_s_is_fatal() {
    let mut p = LossPolicy::default();
    assert_eq!(p.on_lost(1_000.0), LossAction::Restore);
    assert_eq!(p.on_lost(60_999.0), LossAction::Fatal);
    let mut q = LossPolicy::default();
    assert_eq!(q.on_lost(1_000.0), LossAction::Restore);
    assert_eq!(
        q.on_lost(61_000.0),
        LossAction::Restore,
        "60 s later is a first loss again"
    );
}

#[test]
fn a_failed_restore_is_fatal() {
    assert_eq!(restored(Tier::T1, None), Restored::Failed);
    assert_eq!(
        parse(&restore_events(&[1, 2], Restored::Failed, "")),
        [json!({"t": "fatal", "reason": "restore-failed"})],
        "#611: a failed restore has its own category"
    );
}

#[test]
fn fatal_categories_are_allowlisted_codes() {
    // #611 (T05-013): the reason is a code, never a message.
    for (c, want) in [
        (
            FatalCategory::DeviceLost(LostReason::Unknown),
            "device-lost:unknown",
        ),
        (
            FatalCategory::DeviceLost(LostReason::Destroyed),
            "device-lost:destroyed",
        ),
        (FatalCategory::RestoreFailed, "restore-failed"),
    ] {
        assert_eq!(c.as_str(), want);
    }
    for r in [LostReason::Unknown, LostReason::Destroyed] {
        assert_eq!(LostReason::from_code(r.code()), r);
    }
    assert_eq!(LostReason::from_code(0), LostReason::Unknown);
}

#[test]
fn the_same_tier_redraws_in_place() {
    assert_eq!(restored(Tier::T2, Some(Tier::T2)), Restored::Same);
    assert!(restore_events(&[1, 2], Restored::Same, "").is_empty());
}

#[test]
fn a_t1_loss_with_only_t2_left_moves_the_frames_to_canvas_2d() {
    let r = restored(Tier::T1, Some(Tier::T2));
    assert_eq!(r, Restored::TierChanged(Tier::T2));
    assert_eq!(
        parse(&restore_events(&[3, 5], r, "llvmpipe")),
        [
            json!({"t": "tier", "tier": "t2", "status": 2, "adapter": "llvmpipe"}),
            json!({"t": "failed", "id": 3, "reason": "tier"}),
            json!({"t": "failed", "id": 5, "reason": "tier"}),
        ]
    );
}

#[test]
fn the_worker_failure_lines_are_fixed_texts() {
    // #611 (T05-013): the worker's console lines of a panic, a device loss and a GPU error take a
    // category only, so no payload, driver message or path can reach them.
    assert_eq!(lines::PANIC, "pulsus engine: panic");
    assert_eq!(
        lines::lost(LostReason::Unknown),
        "pulsus engine: device-lost:unknown"
    );
    assert_eq!(
        lines::lost(LostReason::Destroyed),
        "pulsus engine: device-lost:destroyed"
    );
    for (k, want) in [
        (GpuErrorKind::OutOfMemory, "pulsus engine: gpu error: oom"),
        (
            GpuErrorKind::Validation,
            "pulsus engine: gpu error: validation",
        ),
        (GpuErrorKind::Internal, "pulsus engine: gpu error: internal"),
    ] {
        assert_eq!(lines::gpu_error(k), want);
    }
}

#[test]
fn a_gpu_start_failure_logs_its_category_only() {
    // #611 (T05-013): a device or surface error carrying a driver's message, a label and a path is
    // reduced where it is made; the retry and the final log name the category only.
    let leaky = "SENTINEL_LABEL_job=checkout SENTINEL_TOKEN_s3cr3t /src/SENTINEL/path.rs";
    let device = InitFailure::device(leaky.to_owned());
    let surface = InitFailure::surface(leaky);
    assert_eq!(
        lines::webgpu_retry(device),
        "pulsus engine: webgpu unavailable (device); trying webgl2"
    );
    assert_eq!(lines::no_gpu(surface), "pulsus engine: no gpu (surface)");
    assert_eq!(
        lines::no_gpu(InitFailure::NoAdapter),
        "pulsus engine: no gpu (no-adapter)"
    );
    for line in [lines::webgpu_retry(device), lines::no_gpu(surface)] {
        assert!(!line.contains("SENTINEL"), "{line}");
    }
}

#[test]
fn a_frame_surface_failure_logs_surface_and_falls_back() {
    // #611 r6: the render worker's create-surface error branch (`surface_failed`, what
    // `Engine::create` calls). A getContext() that throws carries the browser's exception text:
    // the warning is the fixed line, and the frame's failed{surface} is queued once (it moves the
    // frame to Canvas 2D).
    let mut failed = std::collections::BTreeSet::new();
    let mut queued = Vec::new();
    let leaky = "SENTINEL_LABEL_job=checkout SENTINEL_TOKEN_s3cr3t /src/SENTINEL/path.rs";
    let line = surface_failed(&mut failed, &mut queued, 7, leaky.to_owned());
    assert_eq!(line, "pulsus engine: surface");
    assert_eq!(
        parse(&queued),
        [json!({"t": "failed", "id": 7, "reason": "surface"})]
    );
    assert!(failed.contains(&7));
    // A second failure of the same frame queues nothing more.
    let again = surface_failed(&mut failed, &mut queued, 7, leaky);
    assert_eq!(again, "pulsus engine: surface");
    assert_eq!(queued.len(), 1);
    assert!(queued.iter().all(|e| !e.contains("SENTINEL")));
}

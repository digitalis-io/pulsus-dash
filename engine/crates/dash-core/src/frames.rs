//! The render worker's frame table (plan #68 C1 §3.4): one viewport per ChartFrame, built into a
//! draw list and an `a11y` summary. Data enters only through [`Frames::set_chunk`] (the Part D
//! seam); the `data_*` calls build a chunk in the local id space (`2⁶³..2⁶⁴`) from the TS series,
//! so the decoder's stream ids never collide with them in a renderer's caches.
//!
//! A kind the engine does not draw yet (`bars`, `heatmap`, `stat`) clears and reports an empty
//! summary (no series, null values and axis, the whole canvas as the plot) until #69. A spec that
//! does not parse clears the frame and reports nothing.
//!
//! Part C2a1 (§3.2, §4.3): the camera and the size come from the input ring ([`Frames::apply`]);
//! a frame without a camera is cleared and reports nothing. Each applied record sets the frame's
//! ack seq, reported once per tick by [`Frames::take_applied`]. A presentation captures the state
//! it draws when it is submitted ([`Frames::submit`]), and its `drawn` reports exactly that
//! ([`Frames::complete`]), whatever was applied while it was in flight. Frame ids are never taken
//! twice: a `create` at or below the highest id seen is refused.
//!
//! Part C2a2 (§3.3): each build keeps its stage (plot, value domain, band), each presentation
//! captures it at submit, and a completion reports it as `stage` before its `drawn`, only when the
//! presentation is of the frame's current Resize and its (rseq, stage) differs from the frame's
//! last reported one: the first completion after any applied Resize always reports, a stale one
//! never does. A dropped or never-completed submission changes nothing.
//!
//! Part C2b (§4.3): an Overlay record sets the frame's hover and box band and dirties the frame,
//! but not its layer: the build reuses the cached layer list unless a layer input (spec, data,
//! events, theme, Resize, Camera) changed, recomputes the hover when an Overlay was applied since the last
//! build (one `hover` event, with that Overlay's seq), then appends the overlay item, so the list
//! drawn in a tick carries the hover that tick emits (T02-024). A Select record is answered at
//! once against the presentation on screen (the last completed one, `onscreen`), never a newer
//! state (ADR-0025): one `select` event, none while nothing is on screen.
//!
//! Part C2c1 (§4.2): the event markers' times ([`Frames::set_events`]) are a layer input; the
//! layer list carries the threshold and event lines as an `Overlay` item before the hover's.
//! Part C2c2 (§4.2): the page selection ([`Frames::set_selection`]) is a layer input too: the Line
//! item's emphasis and the band, first in that `Overlay` item.

use std::collections::BTreeMap;
use std::sync::Arc;

use dash_marks::{DrawList, MarkItem};
use dash_scene::forms::{Info3d, apply_view};
use dash_scene::hover::{
    Dots, HoverAt, HoverOut, PickSnap, PickView, crosshair_3d, hover_at, hover_at_3d, key_on,
    overlay_item, pick_item, pick_item_3d,
};
use dash_scene::{
    Band, Camera, Comparison, DepthPlan, EventMark, FADE_MS, Fade, MorphCamera, OrbitCamera,
    PlotCamera, Projection, Range64, SelectionIn, Size64, StageInfo, Theme, ViewInputs, Viewport,
    VisKind, VisSpec, YRange, build_frame,
};
use dash_wire::{Chunk, ChunkBuilder, ChunkError, IdAlloc, IdSpace, SeriesMeta};
use serde_json::{Value, json};

use crate::CoreError;
use crate::events;
use crate::input::{Decoded, Record};
use dash_scene::reveal::REVEAL_MS;
use dash_scene::style::{Stacked, stack_spec};

/// How a frame's next data replaces the data drawn (`frame_crossfade`'s mode).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transition {
    /// At once.
    Cut,
    /// ADR-0039: the previous data fades out as the new fades in over 150 ms.
    Crossfade,
    /// The range morph: the new data sweeps in over the previous, which then fades out.
    Reveal,
}

impl Transition {
    /// The wire mode: 1 crossfade, 2 reveal, anything else a cut.
    pub fn from_mode(mode: u32) -> Self {
        match mode {
            1 => Self::Crossfade,
            2 => Self::Reveal,
            _ => Self::Cut,
        }
    }
}

/// The camera of a Camera record: the time range, a manual value range (None = auto) and a fixed
/// value-label band in CSS px (None = measured).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CameraIn {
    pub view: Range64,
    pub value: Option<Range64>,
    pub band: Option<f64>,
}

impl CameraIn {
    /// None: view not finite or hi ≤ lo; value: both NaN (auto) or finite with min < max; band:
    /// NaN (measured) or finite ≥ 0.
    pub fn from_record(view: (f64, f64), value: (f64, f64), band: f64) -> Option<Self> {
        let (lo, hi) = view;
        if !(lo.is_finite() && hi.is_finite() && hi > lo) {
            return None;
        }
        let value = match value {
            (a, b) if a.is_nan() && b.is_nan() => None,
            (a, b) if a.is_finite() && b.is_finite() && a < b => Some(Range64 { lo: a, hi: b }),
            _ => return None,
        };
        let band = match band {
            b if b.is_nan() => None,
            b if b.is_finite() && b >= 0.0 => Some(b),
            _ => return None,
        };
        Some(Self {
            view: Range64 { lo, hi },
            value,
            band,
        })
    }
}

/// The overlay of an Overlay record (plan #68 C2b §3.1): the hover and the box band's ends, CSS px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OverlayIn {
    pub hover: HoverAt,
    pub box_x: Option<(f64, f64)>,
}

impl OverlayIn {
    /// None: hover > 2, box > 1, a non-finite pointer x or y (hover 1), or a non-finite box end
    /// (box 1). Fields a mode does not use are ignored.
    #[allow(clippy::too_many_arguments)]
    pub fn from_record(
        hover: u8,
        boxed: u8,
        x: f64,
        y: f64,
        key: u32,
        box_x0: f64,
        box_x: f64,
    ) -> Option<Self> {
        let hover = match hover {
            0 => HoverAt::None,
            1 if x.is_finite() && y.is_finite() => HoverAt::Pointer { x, y },
            2 => HoverAt::Key(key),
            _ => return None,
        };
        let box_x = match boxed {
            0 => None,
            1 if box_x0.is_finite() && box_x.is_finite() => Some((box_x0, box_x)),
            _ => return None,
        };
        Some(Self { hover, box_x })
    }
}

/// How long a hovered 3D lane's emphasis takes to come in, ms (owner decision 2026-11-30).
pub const HOVER_EMPHASIS_MS: f64 = 120.0;

/// Places `f`'s 3D lane labels again for `camera` at `css` when either or the hovered lane changed
/// since they were last placed ([`dash_scene::lane_labels::relabel`]): the label runs of its cached
/// layer and the labels its pick picks on.
fn relabel_3d(f: &mut Frame, camera: Camera, css: Size64) {
    let end = match camera {
        Camera::Morph(m) => Camera::Orbit3D(m.to),
        c => c,
    };
    let Some(pick) = f.pick.as_ref() else {
        return;
    };
    let Some(p3) = pick.three_d.as_ref() else {
        return;
    };
    // The pointer's own lane (#410 part 2: a comparison layer's is not its series'), else the
    // emphasised series'.
    let hovered = f.last_hover.as_ref().and_then(|h| h.hit_lane).or_else(|| {
        f.last_hover
            .as_ref()
            .and_then(|h| h.lane.clone())
            .or_else(|| f.emphasis.clone())
            .and_then(|k| hovered_lane(p3, &k))
            .and_then(|l| u16::try_from(l).ok())
    });
    let key = (end, css, hovered);
    if f.placed == Some(key) {
        return;
    }
    f.placed = Some(key);
    let labels = dash_scene::lane_labels::relabel(p3, &end, css, hovered);
    if let Some(layer) = f.layer.as_mut() {
        dash_scene::lane_labels::swap_runs(layer, &labels, &p3.plot, f.theme, p3.orientation);
    }
    if labels.labels != p3.labels {
        let mut snap = PickSnap::clone(pick);
        if let Some(t) = snap.three_d.as_mut() {
            t.labels = labels.labels;
        }
        f.pick = Some(Arc::new(snap));
    }
}

/// The lane (in the front order) of the series with key `hex` in the 3D layout; None when not drawn.
fn hovered_lane(p3: &dash_scene::hover::Pick3d, hex: &str) -> Option<u32> {
    let key = u64::from_str_radix(hex, 16).ok()?;
    p3.items.iter().find_map(|it| {
        (0..it.shown.min(it.lanes.len()))
            .find(|s| it.chunk.series[*s].key_hash == key)
            .map(|s| u32::from(it.lanes[s]))
    })
}

/// The 3D view of a View record (#69 Part 1, plan §3.2, §3.6; ADR-0044).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ViewIn {
    Flat,
    /// The morph at eased progress `t` (linear `p`) toward `pose`.
    Morph {
        t: f64,
        p: f64,
        pose: PoseIn,
    },
    Orbit {
        pose: PoseIn,
    },
}

/// An orbit pose from main: yaw, pitch (radians), distance, target, projection and box depth.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PoseIn {
    pub yaw: f64,
    pub pitch: f64,
    pub distance: f64,
    pub target: [f64; 3],
    pub projection: Projection,
    pub depth: f64,
}

impl ViewIn {
    /// The look of a 3D view: its projection's kind (None in 2D).
    pub fn look(&self) -> Option<std::mem::Discriminant<Projection>> {
        match self {
            ViewIn::Flat => None,
            ViewIn::Morph { pose, .. } | ViewIn::Orbit { pose } => {
                Some(std::mem::discriminant(&pose.projection))
            }
        }
    }

    /// None: an unknown mode or projection, a t or p outside [0, 1], a non-finite field, or a
    /// distance, lens or depth not above 0.
    pub fn from_record(mode: u8, projection: u8, v: [f64; 10]) -> Option<Self> {
        if mode == 0 {
            return Some(ViewIn::Flat);
        }
        if v.iter().any(|x| !x.is_finite()) {
            return None;
        }
        let [t, p, yaw, pitch, distance, tx, ty, tz, lens, depth] = v;
        if !(0.0..=1.0).contains(&t) || !(0.0..=1.0).contains(&p) {
            return None;
        }
        if distance <= 0.0 || lens <= 0.0 || depth <= 0.0 {
            return None;
        }
        let projection = match projection {
            0 => Projection::Perspective { fov_y: lens },
            1 => Projection::Orthographic { half_height: lens },
            // #69 Part 1: the line's oblique waterfall (its shear follows from the box depth).
            2 => Projection::Oblique { half_height: lens },
            // The line's perspective view: the pitch as a lens shift (owner decision 2026-11-30).
            3 => Projection::Upright { fov_y: lens },
            _ => return None,
        };
        let pose = PoseIn {
            yaw,
            pitch,
            distance,
            target: [tx, ty, tz],
            projection,
            depth,
        };
        match mode {
            1 => Some(ViewIn::Morph { t, p, pose }),
            2 => Some(ViewIn::Orbit { pose }),
            _ => None,
        }
    }

    fn is_3d(&self) -> bool {
        !matches!(self, ViewIn::Flat)
    }

    /// The camera over the 2D camera `plot`, and the linear progress p.
    fn camera(&self, plot: PlotCamera) -> (Camera, f64) {
        let orbit = |pose: &PoseIn| OrbitCamera {
            plot,
            yaw: pose.yaw,
            pitch: pose.pitch,
            distance: pose.distance,
            target: glam::DVec3::from_array(pose.target),
            projection: pose.projection,
            depth: pose.depth,
        };
        match self {
            ViewIn::Flat => (Camera::Plot2D(plot), 0.0),
            ViewIn::Morph { t, p, pose } => (
                Camera::Morph(MorphCamera {
                    from: plot,
                    to: orbit(pose),
                    t: *t,
                }),
                *p,
            ),
            ViewIn::Orbit { pose } => (Camera::Orbit3D(orbit(pose)), 1.0),
        }
    }
}

const NO_OVERLAY: OverlayIn = OverlayIn {
    hover: HoverAt::None,
    box_x: None,
};

/// What one submitted presentation shows, captured at submit (C2a2 adds `stage`): the frame's
/// last applied seq, the seq of its last applied Resize, its CSS size and DPR, and the series its
/// draw list draws.
#[derive(Clone, Debug, PartialEq)]
pub struct Presented {
    pub seq: u32,
    pub rseq: u32,
    pub css: (f32, f32),
    pub dpr: f32,
    pub series: u32,
    /// The stage of the list (plan #68 C2a2 §3.3): None = no plot.
    pub stage: Option<StageInfo>,
    /// What picking reads of the list (plan #68 C2b §3.2): Some exactly when `stage` is.
    pub pick: Option<Arc<PickSnap>>,
    /// The camera the list is presented under (#69 Part 1: a click in 3D picks through it).
    pub camera: Option<Camera>,
    /// The morph's linear progress it is presented at (#410 part 2: the lanes' fades a pick
    /// follows); 0 in 2D, 1 in 3D.
    pub p: f64,
    /// The lane emphasis it is presented with (`View3d::hover`): the lanes a pick sees dimmed or
    /// thickened.
    pub hover: Option<(u32, f32)>,
}

/// A Resize as applied: CSS px, DPR and device px.
pub type FrameSize = ((f32, f32), f32, (u32, u32));

/// The chunk being built from TS series.
#[derive(Debug)]
enum Building {
    Open(ChunkBuilder),
    /// No id was left (reported by `data_end`).
    NoIds,
    /// A series was rejected (reported by `data_series`); the rest of the chunk is ignored.
    Rejected,
}

/// One frame's state.
#[derive(Debug)]
struct Frame {
    frame_id: Option<String>,
    /// `None` before the first spec and after a spec error (the frame is cleared).
    spec: Option<VisSpec>,
    camera: Option<CameraIn>,
    theme: Theme,
    /// CSS px, DPR and device px of the last resize.
    size: Option<FrameSize>,
    data: Option<Arc<Chunk>>,
    /// The event markers' times, ms (plan #68 C2c1 §3.1): a layer input.
    events: Arc<[f64]>,
    /// The page selection (plan #68 C2c2 §3.2): a layer input.
    selection: Arc<SelectionIn>,
    building: Option<Building>,
    /// The summary JSON reported last.
    last_a11y: Option<String>,
    /// The seq of the last record applied (the ack) and of the last Resize applied.
    seq: u32,
    rseq: u32,
    /// Records were applied since the last `take_applied`.
    applied: bool,
    /// Series the last built draw list draws.
    series: u32,
    /// The stage of the last built draw list.
    stage: Option<StageInfo>,
    /// What picking reads of the last built list (Some exactly when `stage` is).
    pick: Option<Arc<PickSnap>>,
    /// The last applied Overlay, its seq, and whether one was applied since the last build.
    overlay: OverlayIn,
    oseq: u32,
    overlay_dirty: bool,
    /// A layer input changed since the cached list was built.
    layer_dirty: bool,
    /// The last built list, without the overlay.
    layer: Option<DrawList>,
    /// The hover the overlay draws, until the next Overlay (Canvas 2D's `lastHover`).
    last_hover: Option<HoverOut>,
    /// What the presentation on screen picks on: set when one completes.
    onscreen: Option<Arc<PickSnap>>,
    /// The camera and CSS size of the presentation on screen (#69 Part 1: the 3D click).
    onscreen_view: Option<(Camera, PickView, Size64)>,
    /// The lane emphasis of the list built last (`View3d::hover`), for its presentation's pick.
    presented_hover: Option<(u32, f32)>,
    /// The line's auto-fit window (#304 §A.3): a layer input.
    fit: Option<Range64>,
    /// A data crossfade (ADR-0039) or the range morph's reveal: the previous chunk, when it
    /// started (NaN: at the next build) and its sweep, ms (0: the crossfade alone); cleared once
    /// over or by data without a transition. It is drawn under the live camera, so a camera change
    /// (the morph's tween, a gesture) keeps it.
    fade: Option<(Arc<Chunk>, f64, f64)>,
    /// #69 Part 1: the 3D view, whether the cached layer is the 3D form, and what a new view needs
    /// of it; the comparison layers, the ribbon → lanes crossfade's start; the time zone and the
    /// events' detail.
    view: ViewIn,
    layer_3d: bool,
    info: Option<Info3d>,
    plan: Option<DepthPlan>,
    comparison: Arc<[Comparison]>,
    compare_fade: Option<f64>,
    /// The waterfall's front series last built (#69 Part 1), its move (from series, start ms; NaN
    /// until its first frame) and whether the next change cuts (reduced motion).
    front: Option<u32>,
    front_move: Option<(u32, f64)>,
    front_cut: bool,
    /// The last motion preference the host sent with a selection: true cuts (reduced motion).
    motion_cut: bool,
    /// The hovered 3D lane and when its emphasis started (owner decision 2026-11-30).
    hover_lane: Option<(u32, f64)>,
    /// What the 3D lane labels in `layer` and `pick` were last placed for (owner bug 2026-12-03):
    /// the camera (a morph's end pose), the CSS size and the hovered lane; None after a build.
    placed: Option<(Camera, Size64, Option<u16>)>,
    /// The host's emphasised series (#535): a legend row under the pointer or the keyboard
    /// crosshair's row; the key as the host sent it. The pointer's own hovered line wins.
    emphasis: Option<String>,
    /// Only the series the host's tooltip is about has a dot on the crosshair (T27-016 `single`).
    one_dot: bool,
    /// Which layer build `layer` is, and the list built last in its two parts under a pointer.
    layer_build: u64,
    /// The layer build of the list before.
    built_before: Option<u64>,
    kept: Option<dash_scene::Kept>,
    zone: Arc<dash_axes::ZoneTable>,
    marks: Arc<[EventMark]>,
    /// `data` stacked under the spec's style (T27-004), built once per data and stack.
    stacked: Option<Arc<Stacked>>,
    /// The stack of the crossfade's previous chunk (the `stacked` it had).
    prev_stacked: Option<Arc<Stacked>>,
}

impl Frame {
    fn new(frame_id: Option<String>) -> Self {
        Self {
            frame_id,
            spec: None,
            camera: None,
            theme: Theme::Dark,
            size: None,
            data: None,
            events: Arc::from([]),
            selection: Arc::default(),
            building: None,
            last_a11y: None,
            seq: 0,
            rseq: 0,
            applied: false,
            series: 0,
            stage: None,
            pick: None,
            overlay: NO_OVERLAY,
            oseq: 0,
            overlay_dirty: false,
            layer_dirty: true,
            layer: None,
            placed: None,
            last_hover: None,
            onscreen: None,
            onscreen_view: None,
            presented_hover: None,
            fit: None,
            fade: None,
            view: ViewIn::Flat,
            layer_3d: false,
            info: None,
            plan: None,
            comparison: Arc::from([]),
            compare_fade: None,
            front: None,
            front_move: None,
            front_cut: false,
            motion_cut: false,
            hover_lane: None,
            emphasis: None,
            one_dot: false,
            layer_build: 0,
            built_before: None,
            kept: None,
            zone: Arc::default(),
            marks: Arc::from([]),
            stacked: None,
            prev_stacked: None,
        }
    }
}

/// `data` as drawn under `spec`'s style (stacked, negated, its missing data handled): `cache` when
/// it is of this data, stack and transforms, else built with a fresh local chunk id (and cached); None when the spec draws
/// the data's own values.
fn stack_cached(
    cache: &mut Option<Arc<Stacked>>,
    spec: &VisSpec,
    data: Option<&Arc<Chunk>>,
    ids: &mut IdAlloc,
) -> Option<Arc<Stacked>> {
    let (VisSpec::Line(spec), Some(data)) = (spec, data) else {
        return None;
    };
    let built = stack_spec(spec, data, cache.as_ref(), || ids.next());
    if built.is_some() {
        cache.clone_from(&built);
    }
    built
}

/// Every frame of the page, by the adapter's id.
#[derive(Debug)]
pub struct Frames {
    frames: BTreeMap<u32, Frame>,
    ids: IdAlloc,
    /// The highest frame id created (ids are never reused, §3.1).
    highest: u32,
    /// Camera records rejected by `apply`.
    bad: u32,
    /// Per frame, the (rseq, stage) of its last `stage` event.
    reported: BTreeMap<u32, (u32, Option<StageInfo>)>,
    /// `select` events of the records applied since the last `take_events`, in apply order.
    events: Vec<String>,
    /// `build_frame` calls (the layer builds).
    layer_builds: u64,
    /// The renderer keeps pictures under a pointer (T2).
    keeps: bool,
    /// The worker's clock at the current tick (the crossfade, ADR-0039).
    now_ms: f64,
}

impl Default for Frames {
    fn default() -> Self {
        Self {
            frames: BTreeMap::new(),
            ids: IdAlloc::new(IdSpace::Local),
            highest: 0,
            bad: 0,
            reported: BTreeMap::new(),
            events: Vec::new(),
            layer_builds: 0,
            keeps: false,
            now_ms: 0.0,
        }
    }
}

/// One TS series as a chunk of its own in the local id space (a comparison layer, #69 Part 1);
/// None when it does not make a chunk.
pub fn series_chunk(
    key: &str,
    names: Vec<String>,
    values: Vec<String>,
    t_ms: &[f64],
    v: &[f64],
) -> Option<Arc<Chunk>> {
    // Comparison chunks take ids from the top of the local space, apart from the frames' own.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX);
    let id = NEXT.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    let mut b = ChunkBuilder::explicit(dash_wire::ChunkId(id));
    let meta = SeriesMeta {
        key_hash: key_hash(key).ok()?,
        labels: names.into_iter().zip(values).collect::<Vec<_>>().into(),
    };
    b.push_series(meta, Some(t_ms), v).ok()?;
    Some(Arc::new(b.finish()))
}

/// Series a draw list draws.
pub fn series_of(list: &DrawList) -> u32 {
    list.items
        .iter()
        .map(|i| match i {
            // The 3D stack's group total (#410 part 2) is no series of the data.
            MarkItem::Line { colour_slots, .. }
                if colour_slots.iter().all(|c| *c == dash_marks::MUTED_SLOT) =>
            {
                0
            }
            MarkItem::Line { series, .. } => series.end.saturating_sub(series.start),
            MarkItem::Marks { series, .. } => *series,
            MarkItem::Guides { .. }
            | MarkItem::Overlay { .. }
            | MarkItem::Fill { .. }
            | MarkItem::Text { .. }
            | MarkItem::Sweep
            | MarkItem::Planes { .. } => 0,
        })
        .sum()
}

/// `key` as the series key hash: exactly 16 lower-case hex digits (the TS `KEY_PATTERN`).
fn key_hash(key: &str) -> Result<u64, CoreError> {
    let hex = key.len() == 16
        && key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !hex {
        return Err(CoreError::Key);
    }
    u64::from_str_radix(key, 16).map_err(|_| CoreError::Key)
}

/// The summary of a kind the engine does not draw: no series, null values and axis, the whole
/// canvas as the plot.
fn unsupported_summary(kind: VisKind, window: (f64, f64), css: Size64) -> Value {
    json!({
        "kind": kind,
        "seriesTotal": 0,
        "seriesShown": 0,
        "fromMs": window.0,
        "toMs": window.1,
        "min": null,
        "max": null,
        "last": null,
        "plot": {"x": 0, "y": 0, "width": css.w, "height": css.h},
        "valueAxis": null,
        "thresholdLabels": [],
        "eventLabels": [],
    })
}

impl Frames {
    pub fn new() -> Self {
        Self::default()
    }

    /// A new frame; false (nothing changes) when `id` is at or below the highest id seen.
    pub fn create(&mut self, id: u32, frame_id: Option<String>) -> bool {
        if id <= self.highest {
            return false;
        }
        self.highest = id;
        self.frames.insert(id, Frame::new(frame_id));
        true
    }

    /// Applies one input record: the frame it dirtied, or None. A record of an unknown frame (one
    /// disposed after the publish) is ignored. A Camera that `CameraIn::from_record` rejects is
    /// counted in [`Frames::bad`] and leaves the camera unchanged, but still dirties the frame: the
    /// ack seq moves to the record's and the next presentation carries it. The same holds for an
    /// Overlay `OverlayIn::from_record` rejects and a Select with a non-finite point (plan #68 C2b
    /// §3.1). A valid Select is answered at once from the presentation on screen.
    pub fn apply(&mut self, d: &Decoded) -> Option<u32> {
        match d.rec {
            Record::Resize {
                frame,
                css_w,
                css_h,
                dpr,
                device_w,
                device_h,
            } => {
                let f = self.frames.get_mut(&frame)?;
                f.size = Some(((css_w, css_h), dpr, (device_w, device_h)));
                f.rseq = d.seq;
                f.seq = d.seq;
                f.applied = true;
                f.layer_dirty = true;
                Some(frame)
            }
            Record::Camera {
                frame,
                view,
                value,
                band,
            } => {
                let f = self.frames.get_mut(&frame)?;
                f.seq = d.seq;
                f.applied = true;
                match CameraIn::from_record(view, value, band) {
                    Some(c) => {
                        f.camera = Some(c);
                        f.layer_dirty = true;
                        Some(frame)
                    }
                    // Rejected: counted, the camera unchanged, but the frame still presents, so
                    // the next `drawn` carries the consumed seq and the adapter's settle resolves.
                    None => {
                        self.bad = self.bad.saturating_add(1);
                        Some(frame)
                    }
                }
            }
            Record::Overlay {
                frame,
                hover,
                boxed,
                x,
                y,
                key,
                box_x0,
                box_x,
            } => {
                let f = self.frames.get_mut(&frame)?;
                f.seq = d.seq;
                f.applied = true;
                match OverlayIn::from_record(hover, boxed, x, y, key, box_x0, box_x) {
                    Some(o) => {
                        f.overlay = o;
                        f.oseq = d.seq;
                        f.overlay_dirty = true;
                    }
                    None => self.bad = self.bad.saturating_add(1),
                }
                Some(frame)
            }
            Record::View {
                frame,
                mode,
                projection,
                v,
            } => {
                let f = self.frames.get_mut(&frame)?;
                f.seq = d.seq;
                f.applied = true;
                match ViewIn::from_record(mode, projection, v) {
                    Some(view) => {
                        // Entering or leaving 3D builds the other form; a new pose or progress
                        // only moves the view (plan §3.1).
                        if view.is_3d() != f.view.is_3d() {
                            f.layer_dirty = true;
                        }
                        // A new look places the lane labels for its pose (owner decision
                        // 2026-11-30): its first record builds again.
                        if view.look() != f.view.look() {
                            f.layer_dirty = true;
                        }
                        f.view = view;
                    }
                    None => self.bad = self.bad.saturating_add(1),
                }
                Some(frame)
            }
            Record::Select { frame, x, y } => {
                let f = self.frames.get_mut(&frame)?;
                f.seq = d.seq;
                f.applied = true;
                if !(x.is_finite() && y.is_finite()) {
                    self.bad = self.bad.saturating_add(1);
                } else if let Some(s) = f.onscreen.as_deref() {
                    // In 3D the click picks on the lanes as presented (#69 Part 1).
                    let item = match (s.three_d.as_ref(), f.onscreen_view) {
                        (Some(_), Some((cam, pv, css))) => pick_item_3d(s, &cam, &pv, css, x, y),
                        _ => pick_item(s, x, y),
                    };
                    self.events.push(events::select(frame, item.as_ref()));
                }
                // Dirtied either way, so the next `drawn` carries the record's seq.
                Some(frame)
            }
        }
    }

    /// Records rejected by `apply` so far.
    pub fn bad(&self) -> u32 {
        self.bad
    }

    /// The `select` events of the records applied since the last call, in apply order.
    pub fn take_events(&mut self) -> Vec<String> {
        std::mem::take(&mut self.events)
    }

    /// Test hook: `build_frame` calls so far (an Overlay alone reuses the cached layer).
    pub fn layer_builds(&self) -> u64 {
        self.layer_builds
    }

    /// The state of the list being drawn: call it when the frame's draw list is submitted.
    pub fn submit(&self, id: u32) -> Option<Presented> {
        let f = self.frames.get(&id)?;
        let (css, dpr, _) = f.size.unwrap_or(((0.0, 0.0), 1.0, (0, 0)));
        Some(Presented {
            seq: f.seq,
            rseq: f.rseq,
            css,
            dpr,
            series: f.series,
            stage: f.stage.clone(),
            pick: f.pick.clone(),
            camera: f.camera.map(|c| {
                f.view
                    .camera(PlotCamera {
                        x: c.view,
                        y: c.value.map_or(YRange::Auto, YRange::Manual),
                    })
                    .0
            }),
            hover: f.presented_hover,
            p: f.camera.map_or(0.0, |c| {
                f.view
                    .camera(PlotCamera {
                        x: c.view,
                        y: c.value.map_or(YRange::Auto, YRange::Manual),
                    })
                    .1
            }),
        })
    }

    /// The presentation `p` is complete: its `stage` when it is of the frame's current Resize and
    /// differs from the last reported (rseq, stage), then its `drawn` (ADR-0019), from `p` only;
    /// none for a frame gone since, or at size 0. It is now what is on screen: clicks pick on it
    /// (nothing at size 0 or without a plot).
    pub fn complete(&mut self, id: u32, p: &Presented, start_ms: f64, end_ms: f64) -> Vec<String> {
        let Some(f) = self.frames.get_mut(&id) else {
            return Vec::new();
        };
        if !(p.css.0 > 0.0 && p.css.1 > 0.0) {
            f.onscreen = None;
            return Vec::new();
        }
        f.onscreen = p.pick.clone();
        f.onscreen_view = p.camera.map(|c| {
            (
                c,
                PickView {
                    p: p.p,
                    hover: p.hover,
                    dpr: f64::from(p.dpr),
                },
                Size64 {
                    w: f64::from(p.css.0),
                    h: f64::from(p.css.1),
                },
            )
        });
        let mut out = Vec::with_capacity(2);
        let now = (p.rseq, p.stage.clone());
        if p.rseq == f.rseq && self.reported.get(&id) != Some(&now) {
            out.push(events::stage(id, p.rseq, p.stage.as_ref()));
            self.reported.insert(id, now);
        }
        out.push(events::drawn(id, p, start_ms, end_ms));
        out
    }

    /// The end of a tick: one `applied` per frame with records applied since the last call.
    pub fn take_applied(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        for (id, f) in &mut self.frames {
            if std::mem::take(&mut f.applied) {
                out.push(events::applied(*id, f.seq));
            }
        }
        out
    }

    pub fn contains(&self, id: u32) -> bool {
        self.frames.contains_key(&id)
    }

    /// The frame's `FrameInit.id` (ADR-0019; diagnostic only).
    pub fn frame_id(&self, id: u32) -> Option<&str> {
        self.frames.get(&id)?.frame_id.as_deref()
    }

    /// The TS `VisSpec` JSON. A spec that does not parse clears the frame.
    pub fn set_spec(&mut self, id: u32, json: &str) -> Result<(), CoreError> {
        let f = self.frames.get_mut(&id).ok_or(CoreError::NoFrame)?;
        match VisSpec::from_json(json) {
            Ok(spec) => {
                f.spec = Some(spec);
                f.layer_dirty = true;
                Ok(())
            }
            Err(e) => {
                f.spec = None;
                f.layer_dirty = true;
                Err(CoreError::Spec(e))
            }
        }
    }

    pub fn set_camera(&mut self, id: u32, c: CameraIn) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.camera = Some(c);
            f.layer_dirty = true;
        }
    }

    pub fn set_theme(&mut self, id: u32, theme: Theme) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.theme = theme;
            f.layer_dirty = true;
        }
    }

    /// CSS px, DPR and device px; `rseq` is the Resize record's seq.
    pub fn resize(&mut self, id: u32, css: (f32, f32), dpr: f32, device: (u32, u32), rseq: u32) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.size = Some((css, dpr, device));
            f.rseq = rseq;
            f.layer_dirty = true;
        }
    }

    /// CSS px, DPR and device px of the last resize.
    pub fn size(&self, id: u32) -> Option<FrameSize> {
        self.frames.get(&id)?.size
    }

    /// What a scene of boxes (ADR-0100) takes of its frame; None before its size.
    pub fn box_in(&self, id: u32) -> Option<crate::boxes::BoxIn> {
        let f = self.frames.get(&id)?;
        let (css, dpr, _) = f.size?;
        Some(crate::boxes::BoxIn {
            css,
            dpr,
            view: f.view,
            hover: f.overlay.hover,
            theme: f.theme,
        })
    }

    pub fn dispose(&mut self, id: u32) {
        self.frames.remove(&id);
        self.reported.remove(&id);
    }

    /// The frame's data (the Part D seam): `None` clears it.
    pub fn set_chunk(&mut self, id: u32, chunk: Option<Arc<Chunk>>) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.data = chunk;
            f.layer_dirty = true;
        }
    }

    /// The line's auto-fit window (#304 §A.3): `None` = every sample.
    pub fn set_fit(&mut self, id: u32, fit: Option<Range64>) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.fit = fit;
            f.layer_dirty = true;
        }
    }

    /// How the next data replaces the frame's current chunk: [`Transition::Crossfade`] fades it in
    /// (ADR-0039), [`Transition::Reveal`] sweeps it in first (the range morph); without a chunk
    /// drawn, nothing. [`Transition::Cut`]: the next data cuts (any transition in progress ends).
    pub fn set_crossfade(&mut self, id: u32, mode: Transition) {
        if let Some(f) = self.frames.get_mut(&id) {
            let sweep = match mode {
                Transition::Cut => {
                    f.fade = None;
                    return;
                }
                Transition::Crossfade => 0.0,
                Transition::Reveal => REVEAL_MS,
            };
            f.fade = f.data.clone().map(|c| (c, f64::NAN, sweep));
            f.prev_stacked = f.stacked.clone();
        }
    }

    /// The worker's clock for this tick's builds.
    pub fn set_now(&mut self, now_ms: f64) {
        self.now_ms = now_ms;
    }

    /// The frame is fading: it is built again on the next tick.
    pub fn fading(&self, id: u32) -> bool {
        self.frames.get(&id).is_some_and(|f| f.fade.is_some())
    }

    /// A 3D lane's hover emphasis is still coming in (owner decision 2026-11-30): the frame keeps
    /// presenting until it is whole.
    pub fn hover_moving(&self, id: u32) -> bool {
        self.frames.get(&id).is_some_and(|f| {
            !f.motion_cut
                && f.hover_lane
                    .is_some_and(|(_, t0)| self.now_ms - t0 < HOVER_EMPHASIS_MS)
        })
    }

    /// The frame's event markers' times, ms (plan #68 C2c1 §3.1), in call order: a layer input.
    pub fn set_events(&mut self, id: u32, at_ms: Vec<f64>) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.events = Arc::from(at_ms);
            f.layer_dirty = true;
        }
    }

    /// The frame's comparison layers (#69 Part 1 §4.5): a layer input in 3D. Leaving the ribbon for
    /// lanes starts the 150 ms crossfade.
    pub fn set_comparison(&mut self, id: u32, layers: Vec<Comparison>) {
        let now = self.now_ms;
        if let Some(f) = self.frames.get_mut(&id) {
            let was = dash_scene::forms::comparison_mode(&ViewInputs {
                comparison: f.comparison.clone(),
                ..ViewInputs::default()
            })
            .0;
            f.comparison = Arc::from(layers);
            let now_ribbon = dash_scene::forms::comparison_mode(&ViewInputs {
                comparison: f.comparison.clone(),
                ..ViewInputs::default()
            })
            .0;
            if was && !now_ribbon {
                f.compare_fade = Some(if now > 0.0 { now } else { f64::NAN });
            }
            f.layer_dirty = true;
        }
    }

    /// The time zone of the frame's time axis (#69 Part 1 §4.1): a layer input.
    pub fn set_zone(&mut self, id: u32, transitions: Vec<(f64, f64)>) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.zone = Arc::new(dash_axes::ZoneTable { transitions });
            f.layer_dirty = true;
        }
    }

    /// The events' detail (#69 Part 1: labels, ranged events): a layer input.
    pub fn set_marks(&mut self, id: u32, marks: Vec<EventMark>) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.marks = Arc::from(marks);
            f.layer_dirty = true;
        }
    }

    /// The frame is in 3D or morphing.
    pub fn in_3d(&self, id: u32) -> bool {
        self.frames.get(&id).is_some_and(|f| f.view.is_3d())
    }

    /// The test build's `probe-instances` (#69 Part 1 §5): the frame built at progress `p` of its
    /// morph to the default pose: its series drawn, every lane, the fade start, the alpha of the
    /// faded lanes and of the planes, the plane count, and whether a ribbon is drawn.
    pub fn probe_instances(&self, id: u32, p: f64) -> Option<serde_json::Value> {
        let f = self.frames.get(&id)?;
        let ((w, h), dpr, _) = f.size?;
        let c = f.camera?;
        let plot_cam = PlotCamera {
            x: c.view,
            y: c.value.map_or(YRange::Auto, YRange::Manual),
        };
        let flat = Viewport {
            id,
            frame_id: None,
            css: Size64 {
                w: f64::from(w),
                h: f64::from(h),
            },
            dpr,
            theme: f.theme,
            camera: Camera::Plot2D(plot_cam),
            spec: f.spec.clone()?,
            data: f.data.clone(),
            band: c.band.map_or(Band::Measure, Band::Fixed),
            events: f.events.clone(),
            selection: f.selection.clone(),
            fit: f.fit,
            fade: None,
            stacked: f.stacked.clone(),
            view: ViewInputs {
                p,
                comparison: f.comparison.clone(),
                compare_fade: None,
                zone: f.zone.clone(),
                marks: f.marks.clone(),
                front_move: None,
            },
        };
        let mut v = flat.clone();
        if p > 0.0 {
            let plot = build_frame(&flat).stage?.plot;
            let to = OrbitCamera::oblique_pose(plot_cam, plot.width / plot.height, 1.0);
            v.camera = if p >= 1.0 {
                Camera::Orbit3D(to)
            } else {
                Camera::Morph(MorphCamera {
                    from: plot_cam,
                    to,
                    t: p,
                })
            };
        }
        let b = build_frame(&v);
        let mut series = 0u32;
        let mut lanes: Vec<u16> = Vec::new();
        let mut fade_from = u32::MAX;
        let mut ribbon = false;
        let mut planes = 0usize;
        for i in &b.list.items {
            match i {
                MarkItem::Line {
                    series: s,
                    lanes: l,
                    depth,
                    ..
                } => {
                    series += s.end - s.start;
                    lanes.extend(l.iter().flatten());
                    fade_from = fade_from.min(depth.fade_from);
                    ribbon |= depth.ribbon;
                }
                MarkItem::Planes { quads } => {
                    planes += quads.iter().filter(|q| q.fade).count();
                }
                _ => {}
            }
        }
        // Only lanes of the series' own chunk count (a comparison lane is not a series).
        let plan = b.plan?;
        lanes.sort_unstable();
        lanes.dedup();
        if p <= 0.0 {
            lanes = vec![0];
        }
        Some(json!({
            "series": if p > 0.0 { plan.lanes.len() as u32 } else { series },
            "lanes": if p > 0.0 { plan.lanes.clone() } else { lanes },
            "fadeFrom": if fade_from == u32::MAX { serde_json::Value::Null } else { json!(fade_from) },
            "fadeAlpha": dash_scene::lane_alpha(fade_from, fade_from, p),
            "planeAlpha": dash_scene::plane_alpha(p),
            "planes": planes,
            "ribbon": ribbon,
        }))
    }

    /// The frame's selection (plan #68 C2c2 §3.2): a layer input.
    /// `cut` (reduced motion, #69 Part 1): the waterfall's front changes at once, else it moves
    /// over `motion.morph-3d`.
    pub fn set_selection(&mut self, id: u32, s: SelectionIn, cut: bool) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.front_cut = cut;
            f.motion_cut = cut;
            f.selection = Arc::new(s);
            f.layer_dirty = true;
        }
    }

    /// The host's emphasised series (#535): a legend row under the pointer, or the row the
    /// keyboard crosshair selected; None clears it. Not a layer input: the next build draws it
    /// from the cached layer (in 2D the hovered series' passes, in 3D the lane uniform), so no
    /// data is uploaded again. The pointer's own hovered line or lane wins over it.
    pub fn set_emphasis(&mut self, id: u32, key: Option<&str>) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.emphasis = key.map(str::to_owned);
        }
    }

    /// Whether lists under a pointer are split for a picture to be kept ([`Self::take_kept`]): on T2.
    pub fn set_keeps(&mut self, keeps: bool) {
        self.keeps = keeps;
    }

    /// The list built last in its two parts, and the layer build they are of: under a pointer in 2D.
    pub fn take_kept(&mut self, id: u32) -> Option<(u64, dash_scene::Kept)> {
        let f = self.frames.get_mut(&id)?;
        f.kept.take().map(|k| (f.layer_build, k))
    }

    /// One dot on the crosshair, or every row's (T27-016). Not a layer input.
    pub fn set_one_dot(&mut self, id: u32, one: bool) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.one_dot = one;
        }
    }

    /// Starts a chunk from TS series in the local id space.
    pub fn data_begin(&mut self, id: u32) {
        let next = self.ids.next();
        if let Some(f) = self.frames.get_mut(&id) {
            f.building = Some(match next {
                Some(cid) => Building::Open(ChunkBuilder::explicit(cid)),
                None => Building::NoIds,
            });
        }
    }

    /// One TS series of the chunk being built. On an error the frame's data is cleared and the
    /// rest of this chunk is ignored.
    pub fn data_series(
        &mut self,
        id: u32,
        key: &str,
        names: Vec<String>,
        values: Vec<String>,
        t_ms: &[f64],
        v: &[f64],
    ) -> Result<(), CoreError> {
        let f = self.frames.get_mut(&id).ok_or(CoreError::NoFrame)?;
        let Some(Building::Open(b)) = f.building.as_mut() else {
            return Ok(());
        };
        let pushed = key_hash(key).and_then(|key_hash| {
            let labels: Vec<(String, String)> = names.into_iter().zip(values).collect();
            let meta = SeriesMeta {
                key_hash,
                labels: labels.into(),
            };
            b.push_series(meta, Some(t_ms), v).map_err(CoreError::Chunk)
        });
        if let Err(e) = pushed {
            f.data = None;
            f.layer_dirty = true;
            f.building = Some(Building::Rejected);
            return Err(e);
        }
        Ok(())
    }

    /// Ends the chunk and makes it the frame's data (through [`Frames::set_chunk`]).
    pub fn data_end(&mut self, id: u32) -> Result<(), CoreError> {
        let f = self.frames.get_mut(&id).ok_or(CoreError::NoFrame)?;
        f.layer_dirty = true;
        match f.building.take() {
            Some(Building::Open(b)) => {
                f.data = Some(Arc::new(b.finish()));
                Ok(())
            }
            Some(Building::NoIds) => {
                f.data = None;
                Err(CoreError::Chunk(ChunkError::Ids))
            }
            // A series error was reported already.
            Some(Building::Rejected) | None => Ok(()),
        }
    }

    /// No data (heatmap and scalar frames send none to the engine).
    pub fn data_clear(&mut self, id: u32) {
        if let Some(f) = self.frames.get_mut(&id) {
            f.data = None;
            f.building = None;
            f.layer_dirty = true;
        }
    }

    /// The frame ids, in order.
    pub fn ids(&self) -> Vec<u32> {
        self.frames.keys().copied().collect()
    }

    /// The draw list of frame `id`, its `a11y` summary JSON when it changed since the last build
    /// and its `hover` event when an Overlay was applied since the last build (plan #68 C2b §4.3);
    /// `None` for an unknown frame. The layer is rebuilt only when a layer input changed; the
    /// overlay item, last, draws the hover this build emits.
    #[allow(clippy::type_complexity)]
    pub fn build(&mut self, id: u32) -> Option<(DrawList, Option<String>, Option<String>)> {
        let now = self.now_ms;
        let f = self.frames.get_mut(&id)?;
        let mut changed = None;
        let ((w, h), dpr, _) = f.size.unwrap_or(((0.0, 0.0), 1.0, (0, 0)));
        let css = Size64 {
            w: f64::from(w),
            h: f64::from(h),
        };
        let window = f
            .camera
            .map_or((f64::NAN, f64::NAN), |c| (c.view.lo, c.view.hi));
        let plot_cam = PlotCamera {
            x: Range64::from(window),
            y: f.camera
                .and_then(|c| c.value)
                .map_or(YRange::Auto, YRange::Manual),
        };
        let (camera, p) = f.view.camera(plot_cam);
        let three_d = f.view.is_3d();
        // The ribbon → lanes crossfade (#69 Part 1 §4.5): 150 ms from its first frame.
        let mut compare_fade = None;
        if let Some(start) = f.compare_fade.as_mut() {
            if start.is_nan() {
                *start = now;
            }
            let k = ((now - *start) / FADE_MS).clamp(0.0, 1.0);
            if k >= 1.0 {
                f.compare_fade = None;
            } else {
                compare_fade = Some(k);
                f.layer_dirty = true;
            }
        }
        // The waterfall's front move (#69 Part 1): `motion.morph-3d`, smoothstep-eased.
        let mut front_move = None;
        if let Some((from, start)) = f.front_move.as_mut() {
            if start.is_nan() {
                *start = now;
            }
            let x = ((now - *start) / f64::from(dash_tokens::motion::MORPH_3D)).clamp(0.0, 1.0);
            if x >= 1.0 || !three_d {
                f.front_move = None;
                f.layer_dirty = true;
            } else {
                front_move = Some((*from, x * x * (3.0 - 2.0 * x)));
                f.layer_dirty = true;
            }
        }
        if f.layer_dirty || f.layer.is_none() || f.layer_3d != three_d {
            let spec = f
                .spec
                .clone()
                .unwrap_or(VisSpec::Unsupported(VisKind::Line));
            let mut v = Viewport {
                id,
                frame_id: f.frame_id.clone(),
                css,
                dpr,
                theme: f.theme,
                camera,
                spec: spec.clone(),
                data: f.data.clone(),
                band: f
                    .camera
                    .and_then(|c| c.band)
                    .map_or(Band::Measure, Band::Fixed),
                events: f.events.clone(),
                selection: f.selection.clone(),
                fit: f.fit,
                fade: None,
                stacked: None,
                view: ViewInputs {
                    p,
                    comparison: f.comparison.clone(),
                    compare_fade,
                    zone: f.zone.clone(),
                    marks: f.marks.clone(),
                    front_move,
                },
            };
            v.stacked = stack_cached(&mut f.stacked, &spec, f.data.as_ref(), &mut self.ids);
            if let Some((prev, started, sweep)) = f.fade.as_mut() {
                if started.is_nan() {
                    *started = self.now_ms;
                }
                if self.now_ms - *started >= *sweep + FADE_MS {
                    f.fade = None;
                } else {
                    v.fade = Some(Fade {
                        prev: prev.clone(),
                        prev_fit: None,
                        started_ms: *started,
                        now_ms: self.now_ms,
                        sweep_ms: *sweep,
                        prev_stacked: f.prev_stacked.clone(),
                    });
                }
            }
            let mut built = build_frame(&v);
            self.layer_builds += 1;
            // A new front in 3D moves there from the old one, unless the change cuts.
            if let (true, Some(old), Some(new)) = (three_d, f.front, built.front)
                && old != new
                && !f.front_cut
            {
                f.front_move = Some((old, now));
                v.view.front_move = Some((old, 0.0));
                built = build_frame(&v);
                self.layer_builds += 1;
            }
            f.front = if three_d { built.front } else { None };
            f.front_cut = false;
            f.series = series_of(&built.list);
            f.stage = built.stage;
            f.pick = built.pick;
            f.info = built.view3d;
            f.plan = built.plan;
            let summary = match (&f.spec, built.summary) {
                (None, _) => None,
                (Some(VisSpec::Unsupported(kind)), _) => f
                    .camera
                    .map(|c| unsupported_summary(*kind, (c.view.lo, c.view.hi), css)),
                // #69 Part 1: the engine lays its threshold and event labels out itself.
                (Some(VisSpec::Line(_)), Some(s)) => serde_json::to_value(s).ok(),
                (Some(VisSpec::Line(_)), None) => None,
            };
            let text = summary.map(|s| s.to_string());
            changed = match &text {
                Some(t) if f.last_a11y.as_deref() != Some(t.as_str()) => {
                    f.last_a11y = Some(t.clone());
                    Some(t.clone())
                }
                _ => None,
            };
            f.layer = Some(built.list);
            f.layer_build = self.layer_builds;
            f.placed = None;
            f.layer_3d = three_d;
            f.layer_dirty = f.fade.is_some() || f.compare_fade.is_some() || f.front_move.is_some();
        }
        // The hover of the last Overlay, on this list's pick (none without a plot); a key index
        // from an older stage is clamped to this pick's samples (`key_on`).
        let hover = if std::mem::take(&mut f.overlay_dirty) {
            // In 3D (owner decision 2026-11-30) the hover resolves on the lanes as presented.
            let onscreen = f.onscreen_view;
            f.last_hover = f.pick.as_deref().and_then(|p| {
                let at = key_on(p, f.overlay.hover);
                match (three_d, onscreen) {
                    (true, Some((cam, pv, css))) => hover_at_3d(p, &cam, &pv, css, at),
                    _ => hover_at(p, at),
                }
            });
            Some(events::hover(id, f.oseq, f.last_hover.as_ref()))
        } else {
            None
        };
        // The 3D lane labels follow the camera (owner bug 2026-12-03): placed again for a new pose
        // (a morph's end pose), size or hovered lane, each region thinned only as much as it needs
        // there and the labels shown so far keeping their places until they touch. Only the label
        // runs of the cached layer and the pick's labels change.
        if three_d {
            relabel_3d(f, camera, css);
        }
        let mut list = f.layer.clone()?;
        // A new view moves only the uniforms (plan §3.1): the same items, another view.
        if let Some(info) = f.info.as_ref() {
            apply_view(&mut list, &camera, p, css, info);
        }
        // The emphasised series (#535): the pointer's own hovered line or lane, else the host's
        // (a legend row, the keyboard crosshair's row).
        let emphasis = f
            .last_hover
            .as_ref()
            .and_then(|h| {
                // With one dot the series the card is about, which may be a little way off.
                let near = h.nearest.as_ref().filter(|_| f.one_dot);
                h.lane.as_ref().or(near).cloned()
            })
            .or_else(|| f.emphasis.clone());
        if let Some(p) = f.pick.as_deref()
            && !three_d
        {
            // In 2D its passes: wider over the others dimmed (a selection wins).
            let key = emphasis
                .as_deref()
                .and_then(|k| u64::from_str_radix(k, 16).ok());
            // Under a pointer that moves the lines are the same picture in every frame.
            let pointed = f.last_hover.is_some() || f.overlay.box_x.is_some();
            // A layer that changes from tick to tick (a glide, a pan) is no picture to keep.
            let rests = f.built_before == Some(f.layer_build) && !f.layer_dirty;
            f.kept = if self.keeps && pointed && rests {
                dash_scene::keep_2d(&list, key, f.theme)
            } else {
                None
            };
            if let Some(key) = key {
                dash_scene::emphasise_2d(&mut list, key, f.theme);
            }
            let dots = match f.last_hover.as_ref() {
                Some(h) if f.one_dot => Dots::one(h, f.emphasis.as_deref()),
                _ => Dots::All,
            };
            let overlay = overlay_item(p, f.last_hover.as_ref(), dots, f.overlay.box_x, f.theme);
            if let Some(k) = f.kept.as_mut() {
                k.over.items.push(overlay.clone());
            }
            list.items.push(overlay);
        }
        // No emphasised lane (or 3D left): the emphasis clears at once.
        if !three_d || emphasis.is_none() {
            f.hover_lane = None;
        }
        f.presented_hover = None;
        // The emphasised lane (owner decision 2026-11-30; the keyboard's and a legend row's too,
        // #535): only a uniform changes.
        if let (Some(p3), true) = (f.pick.as_deref().and_then(|p| p.three_d.as_ref()), three_d) {
            // The pointer's own lane (#410 part 2), else the emphasised series'.
            let lane = f
                .last_hover
                .as_ref()
                .and_then(|h| h.hit_lane)
                .map(u32::from)
                .or_else(|| emphasis.as_deref().and_then(|k| hovered_lane(p3, k)));
            f.hover_lane = match (lane, f.hover_lane) {
                (Some(l), Some((was, t0))) if l == was => Some((was, t0)),
                (Some(l), _) => Some((l, now)),
                (None, _) => None,
            };
            list.view.hover = f.hover_lane.map(|(l, t0)| {
                let k = if f.motion_cut {
                    1.0
                } else {
                    ((now - t0) / HOVER_EMPHASIS_MS).clamp(0.0, 1.0)
                };
                (l, k as f32)
            });
            f.presented_hover = list.view.hover;
        }
        // The 3D crosshair: the emphasised lane's marker and the time slice on the floor.
        if let (Some(p), Some(h), true) = (f.pick.as_deref(), f.last_hover.as_ref(), three_d) {
            let c = dash_tokens::colour(f.theme, dash_tokens::ColourRole::TextMuted);
            // The keyboard's marker stands on the lane of its row (#535).
            let quads = if h.lane.is_none() && emphasis.is_some() {
                let mut on = h.clone();
                on.lane.clone_from(&emphasis);
                crosshair_3d(p, &on, c)
            } else {
                crosshair_3d(p, h, c)
            };
            if !quads.is_empty() {
                list.items.push(dash_marks::MarkItem::Planes { quads });
            }
        }
        // The emphasised lane's label when it has none (owner decision 2026-11-30).
        if three_d {
            let label = f
                .pick
                .as_deref()
                .and_then(|p| p.three_d.as_ref())
                .zip(emphasis.as_deref())
                .and_then(|(p3, k)| {
                    let key = u64::from_str_radix(k, 16).ok()?;
                    dash_scene::lane_labels::hover_label(p3, key, f.theme)
                });
            if let Some(run) = label {
                list.items.push(dash_marks::MarkItem::Text {
                    runs: vec![run],
                    shapes: Vec::new(),
                });
            }
        }
        f.built_before = Some(f.layer_build);
        Some((list, changed, hover))
    }
}

/// The probe build (plan #68 C2d1 §3.2): F1c built in the worker, so `bench:frame-line-1e8` can
/// hold 10⁸ points without a structured clone.
#[cfg(feature = "probe")]
impl Frames {
    /// F1c: `pulsus_synth::reference::f1a(series, points)`'s grid (key_hash = s, values from
    /// `f1a_value`) as the frame's data, through [`Frames::set_chunk`], with a local chunk id.
    /// Every buffer is reserved fallibly; false, with the frame unchanged, for an unknown frame, a
    /// grid the window cannot hold (`points` 0 or above 10⁶), more than 2³¹ samples or a failed
    /// allocation. On success the previous chunk is dropped (with the cached layer and pick that
    /// read it) and the frame is dirty.
    pub fn synth_f1c(&mut self, id: u32, series: u32, points: u32) -> bool {
        if !self.frames.contains_key(&id) {
            return false;
        }
        let Some(mut chunk) = f1c_chunk(series, points) else {
            return false;
        };
        let Some(cid) = self.ids.next() else {
            return false;
        };
        chunk.id = cid;
        // The previous chunk goes now: the data and the cached layer and pick that read it (the
        // next build remakes both; the presentation on screen keeps its own until replaced).
        if let Some(f) = self.frames.get_mut(&id) {
            f.data = None;
            f.layer = None;
            f.pick = None;
        }
        self.set_chunk(id, Some(Arc::new(chunk)));
        true
    }

    /// The frame's data (`probe_synth` checks the previous chunk was dropped).
    pub fn chunk(&self, id: u32) -> Option<Arc<Chunk>> {
        self.frames.get(&id)?.data.clone()
    }
}

/// Series `s`'s labels, `[("s", s)]` as `pulsus_synth::reference` makes them, with the strings and
/// the pair list reserved fallibly (None on a failure). The shared slice itself (`Arc<[_]>`, one
/// small allocation per series) has no fallible constructor on stable Rust: it is the one
/// infallible allocation left, made only after the values, offsets and metas were reserved.
#[cfg(feature = "probe")]
fn f1c_labels(s: usize) -> Option<std::sync::Arc<[(String, String)]>> {
    use std::fmt::Write;
    let mut name = String::new();
    name.try_reserve_exact(1).ok()?;
    name.push('s');
    let mut value = String::new();
    // usize::MAX has 20 decimal digits.
    value.try_reserve_exact(20).ok()?;
    write!(value, "{s}").ok()?;
    let mut pairs: Vec<(String, String)> = Vec::new();
    pairs.try_reserve_exact(1).ok()?;
    pairs.push((name, value));
    Some(pairs.into())
}

/// F1c's chunk as `pulsus_synth::reference`'s grid builds it (the same time axis, metas, offsets,
/// values and finite range), each buffer reserved with `try_reserve_exact`; None on a failure.
#[cfg(feature = "probe")]
fn f1c_chunk(series: u32, points: u32) -> Option<Chunk> {
    use dash_wire::TimeAxis;
    use dash_wire::chunk::MAX_SAMPLES;
    use pulsus_synth::reference::{WINDOW, f1a_value};
    if points == 0 {
        return None;
    }
    let step = (WINDOW.1 / f64::from(points)) as i64;
    if step < 1 {
        return None;
    }
    let n = series as usize;
    let total = n.checked_mul(points as usize)?;
    if total > MAX_SAMPLES {
        return None;
    }
    let mut values: Vec<f64> = Vec::new();
    values.try_reserve_exact(total).ok()?;
    let mut offsets: Vec<u32> = Vec::new();
    offsets.try_reserve_exact(n.checked_add(1)?).ok()?;
    let mut metas: Vec<SeriesMeta> = Vec::new();
    metas.try_reserve_exact(n).ok()?;
    offsets.push(0);
    let mut finite: Option<(f64, f64)> = None;
    for s in 0..n {
        for k in 0..points {
            let v = f1a_value(s, k);
            if v.is_finite() {
                finite = Some(finite.map_or((v, v), |(lo, hi)| (lo.min(v), hi.max(v))));
            }
            values.push(v);
        }
        // total ≤ 2³¹, so it fits u32.
        offsets.push(u32::try_from(values.len()).ok()?);
        metas.push(SeriesMeta {
            key_hash: s as u64,
            labels: f1c_labels(s)?,
        });
    }
    Some(Chunk {
        id: dash_wire::ChunkId(0),
        time: TimeAxis::Grid {
            start_ms: 0,
            step_ms: step,
            len: points,
        },
        series: metas,
        offsets,
        values,
        present: None,
        finite,
    })
}

#[cfg(test)]
mod stack_cache_tests {
    use std::sync::Arc;

    use dash_scene::VisSpec;
    use dash_wire::{ChunkBuilder, ChunkId, IdAlloc, IdSpace, SeriesMeta};

    use super::stack_cached;

    /// #410 part 2 (code review r3, finding New 2): the frame's stack cache is keyed on the stack's
    /// members, so a spec whose cap admits a second series stacks it, though the data and style
    /// are the same: two equal members of a percent stack share 50/50.
    #[test]
    fn a_new_series_cap_restacks_the_frames_cached_stack() {
        let mut b = ChunkBuilder::explicit(ChunkId(7));
        for k in 0..2u64 {
            let meta = SeriesMeta {
                key_hash: k,
                labels: vec![("pod".to_owned(), format!("p{k}"))].into(),
            };
            if let Err(e) = b.push_series(meta, Some(&[0.0, 1000.0]), &[5.0, 5.0]) {
                panic!("{e}");
            }
        }
        let data = Arc::new(b.finish());
        let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"style":{"fill":null,"stack":{"mode":"percent","group":"A"}}}"#;
        let spec = |cap: u32| match VisSpec::from_json(json) {
            Ok(VisSpec::Line(mut l)) => {
                l.max_series = cap;
                VisSpec::Line(l)
            }
            other => panic!("{other:?}"),
        };
        let mut cache = None;
        let mut ids = IdAlloc::new(IdSpace::Local);
        let one = stack_cached(&mut cache, &spec(1), Some(&data), &mut ids);
        let tops = |st: &dash_scene::style::Stacked, s: usize| st.chunk.series_values(s).to_vec();
        let Some(one) = one else { panic!("no stack") };
        assert_eq!(tops(&one, 0), vec![100.0, 100.0], "one member: all of it");
        let Some(two) = stack_cached(&mut cache, &spec(2), Some(&data), &mut ids) else {
            panic!("no stack")
        };
        assert_eq!(tops(&two, 0), vec![50.0, 50.0], "two members: 50/50");
        assert_eq!(tops(&two, 1), vec![100.0, 100.0]);
        assert_ne!(one.chunk.id, two.chunk.id, "another stack, another chunk");
    }
}

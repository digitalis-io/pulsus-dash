//! The line renderer (plan #68 §4.1, §4.2, A.11, A.15): the T1 compute passes P1–P5 with sizing
//! and ordered batching, the CPU path (`dash-scales::decimate`) for T2 and for far items, and one
//! capsule pipeline for both.
//!
//! Buffer lifetimes (A.15.1): encoded values are keyed (ChunkId, Encoding) and every key the draw
//! list does not reference is released before anything is allocated (L1, L4); values are encoded
//! through one reusable 16 MiB slab (L2); `ColOut`, counts, starts and status grow with the item and
//! are never shrunk, the instance buffer grows to a power of two ≥ the frame's instances (L3).
//! Column ranges are cached by (chunk, series, window, columns, DPR), so a theme or value-range
//! change never rebuilds them, and a pan, zoom or resize never re-encodes values.
//!
//! Sync (plan #68 C1 §3.1): `Block` (native) waits for uploads, batches and the status read-back;
//! `Defer` (the browser) never waits: queue order alone orders uploads and batches, and a T1 item
//! whose total is not known yet is drawn within the current capacity while the status header is
//! read back with `map_async` (`defer.rs`, [`Renderer::poll`]). On T2 no compute pipeline and no
//! storage or indirect buffer exist.
//!
//! The overlay (plan #68 C2b): a `MarkItem::Overlay` is drawn after every line and guide of the
//! list, in its own pass (`crate::overlay`), never scissored.
//!
//! The selection (plan #68 C2c2): a Line item with an emphasis is drawn in the lane passes of
//! `passes.rs`, the unmatched series through the dim layer; without one, in one pass as before.

use dash_gpu::{FrameTarget, GpuContext, Tier};
use dash_scales::ColumnRanges;
use dash_scales::decimate::{
    ColOut, Decimated, INST_KIND_SHIFT, INST_LANE_SHIFT, INST_SLOT, KIND_HLINE, LineInstance,
};
use dash_scales::encode::Encoding;
use dash_wire::{Chunk, ChunkId};

use super::defer::{Readbacks, Totals};
use super::passes::{Composite, CompositePipe, DimLayer, Pass, PassKind, Target, lanes_of};
use super::pipeline::{ComputePipelines, Pipelines, compute_pipelines, pipelines};
use super::t1::Compute;
use crate::desc::{
    ColourMode, ColourMorph, DrawList, DrawnEvent, LineBand, MAX_LINE_BANDS, MarkItem, RampRows,
};
use crate::fill::{Fill, FillPipe, FillTarget};
use crate::overlay::{Overlay, OverlayPipe};

/// The L2 staging slab: 16 MiB of encoded values.
pub(super) const STAGING_WORDS: usize = (16 << 20) / 4;
/// The instance buffer starts at 2^20 instances (capped at `max_instances`).
const MIN_INSTANCES: u64 = 1 << 20;
/// u32 words of `status` before the per-series base metas: draw-indirect args, total, padding.
pub(super) const STATUS_HEADER: u64 = 8;
pub(super) const INSTANCE_BYTES: u64 = 16;
pub(super) const COL_BYTES: u64 = 40;
/// The guide colour slot (`chart-grid`).
const GRID_SLOT: u32 = 8;
/// The baseline's colour slot (`chart-axis`, #282 Part 2b).
const AXIS_SLOT: u32 = 9;

/// How the renderer waits for the GPU (plan #68 C1 §3.1).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Sync {
    /// Native: block on uploads, batches and the status read-back.
    #[default]
    Block,
    /// The browser: never block; read the status back with `map_async` and report through
    /// [`Renderer::poll`].
    Defer,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RendererOptions {
    /// Test hook: force batching below the device limit.
    pub max_instances: Option<u64>,
    pub sync: Sync,
    /// Test hook: the largest 3D fill vertex buffer, bytes, below the device limit (#410).
    pub max_fill_buffer: Option<u64>,
    /// Test hook: the largest 3D marks instance buffer (boxes, sprites), bytes, below the device
    /// limit (#410).
    pub max_marks_buffer: Option<u64>,
}

/// The state of a deferred status read-back (`Sync::Defer`).
#[derive(Debug, PartialEq)]
pub enum Pending {
    /// Nothing outstanding.
    Idle,
    /// The read-back has not completed yet.
    Waiting,
    /// The frame drawn last was complete.
    Complete(DrawnEvent),
    /// The frame was under-sized or its read-back failed: draw it again.
    Rerun,
    /// The third read-back in a row failed.
    Failed,
}

/// Test hook counters (A.15.1).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DebugCounters {
    /// Column-range tables computed.
    pub ranges_builds: u64,
    /// (chunk, encoding) value slabs encoded.
    pub value_encodes: u64,
    /// The largest staging slice written (T1); 0 on T2, where the slab is the input.
    pub staging_bytes_max: u64,
    /// Peak value-upload bytes queued and not yet completed (L2: one slice, ≤ 16 MiB).
    pub staging_outstanding_max: u64,
    /// Peak bytes of CPU-path instance batches held at once (T2 and far items).
    pub cpu_instance_bytes_peak: u64,
    /// Value-upload slices submitted to the queue.
    pub value_slices_submitted: u64,
    /// Compute pipelines created (0 on T2).
    pub compute_pipelines: u32,
    /// Buffers created with STORAGE or INDIRECT usage (0 on T2).
    pub storage_buffers: u32,
    /// 3D fill geometry bytes uploaded (#410): only when a fill's geometry is new.
    pub fill_bytes: u64,
    /// Dashed lanes' geometry bytes uploaded (#410: capsules, their path flags, the scan's steps):
    /// only when the geometry is new; the phases are scanned on the GPU per draw.
    pub dash_bytes: u64,
    /// Bytes written to the shared instance buffer (decimated batches and guides drawn by the
    /// CPU, #410's accounting of a frame's instance uploads).
    pub instance_bytes: u64,
    /// 3D marks geometry bytes uploaded (#410: bars' boxes, points' sprites): only when a Marks
    /// item's geometry is new.
    pub marks_bytes: u64,
}

/// The P1–P5 uniform.
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub(super) struct PassU {
    pub(super) n: u32,
    pub(super) series: u32,
    pub(super) per_series_ranges: u32,
    pub(super) guides: u32,
    pub(super) window_lo: u32,
    pub(super) window_hi: u32,
    pub(super) pad: [u32; 2],
}

/// The waterfall's line widths against the item's (owner decision 2026-11-30): its back lanes thin,
/// its selected lane thicker.
const BACK_LANE_WIDTH: f32 = 0.6;
const FRONT_LANE_WIDTH: f32 = 1.5;

/// The draw uniform (`line.wgsl` `View`; plan #68 C2c2 appends the pass fields, the range morph
/// the reveal, #69 Part 1 the 3D fields).
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct ViewU {
    view_proj: [[f32; 4]; 4],
    device_px: [f32; 2],
    dpr: f32,
    width_css: f32,
    plot: [f32; 4],
    ku: f32,
    ou: f32,
    lane_z0: f32,
    lane_dz: f32,
    colours: [[f32; 4]; crate::desc::PALETTE_SLOTS],
    lane_only: u32,
    guides: u32,
    use_colour: u32,
    area_alpha: f32,
    colour: [f32; 4],
    /// The reveal's x and trail, device px (`passes::NO_REVEAL`: none).
    reveal: [f32; 2],
    /// (The row the area ends at, CSS px; 0).
    area_floor: [f32; 2],
    /// #69 Part 1: (fade alpha, item alpha, guides' z, lit).
    depth3d: [f32; 4],
    /// #69 Part 1: (fade_from, ribbon mode, depth-tested, angular).
    depth3u: [u32; 4],
    /// #69 Part 1: the depth cue (k_w, k_z, k_0, 0).
    cue: [f32; 4],
    /// The lane styling (selected lane (< 0: none), depth fade, back width, selected width).
    front: [f32; 4],
    /// The waterfall's back-lane, comparison and selected colours (owner decision 2026-11-30).
    wf_lane: [f32; 4],
    wf_compare: [f32; 4],
    wf_front: [f32; 4],
    /// (waterfall amount, perspective amount, comparison lane (< 0: none), deepest lane).
    style: [f32; 4],
    /// #69 Part 1: the front's move (from, to, progress, 0).
    front_move: [f32; 4],
    /// #69 Part 1: the right axis's lanes drawn in 2D (first natural lane, count, 0, 0).
    fade_right: [u32; 4],
    /// The background (the waterfall's hidden-line fill, ribbon mode 3).
    wf_bg: [f32; 4],
    /// The waterfall's back lanes' middle and back hues (`wf_lane` the front one).
    wf_mid: [f32; 4],
    wf_far: [f32; 4],
    /// The scene (owner decision 2026-11-30): (strength, back lanes' halo alpha, selected lane's
    /// halo alpha, the halo's reach in device px).
    scene: [f32; 4],
    /// The backdrop's top, floor and vignette, the guides' scene colour and the perspective lift.
    bg_top: [f32; 4],
    bg_floor: [f32; 4],
    bg_vignette: [f32; 4],
    scene_grid: [f32; 4],
    lift: [f32; 4],
    /// T27-003: the `scheme` bands' bottom rows in device px, top to bottom (all but the last).
    band_y: [[f32; 4]; 2],
    /// T27-003: (the band count, 0: none; 0, 0, 0).
    band_n: [u32; 4],
    /// T27-003: each band's stroke colour; alpha 0: the series colour.
    band_colours: [[f32; 4]; MAX_LINE_BANDS],
    /// T30-006: each band's stroke pattern (`BandPattern::code`), 4 per vec4.
    band_pat: [[u32; 4]; 3],
    /// T30-005: the value ramp: (1 when on, the LUT row's v coordinate, the domain's low and high
    /// values' device rows; in 3D their CSS rows).
    ramp: [f32; 4],
    /// T30-004, in 3D and over the morph: (the 2D view's source, the 3D view's: 0 the series or
    /// the look's colouring, 1 the ramp, 2 the bands; 1 when on; 1 when the comparison lane is
    /// dashed).
    cbm: [u32; 4],
    /// T30-004: (the morph's progress p, 0, 0, 0).
    cbp: [f32; 4],
    /// The hovered lane (< 0: none) and its emphasis 0..1 (owner decision 2026-11-30).
    hover: [f32; 4],
    /// #410: the stroke's pattern on screen (`LineDash::code`): (mode, on or period, off, 0).
    dash: [f32; 4],
}

/// How a Line item's strokes and area are painted (T27-003, T30): its bands and its value ramp.
#[derive(Clone, Copy, Debug)]
pub(super) struct Paint<'a> {
    pub(super) bands: &'a [LineBand],
    pub(super) ramp: Option<RampRows>,
    /// In 3D and over the morph (T30-004).
    pub(super) morph: Option<&'a ColourMorph>,
    /// The stroke's pattern on screen (#410).
    pub(super) dash: Option<crate::desc::LineDash>,
}

impl Paint<'_> {
    /// The series colours.
    pub(super) const NONE: Paint<'static> = Paint {
        bands: &[],
        ramp: None,
        morph: None,
        dash: None,
    };
}

/// The shader's code of a source (`common.wgsl` `source_rgb`).
fn mode_code(m: ColourMode) -> u32 {
    match m {
        ColourMode::Series => 0,
        ColourMode::Ramp => 1,
        ColourMode::Bands => 2,
        ColourMode::SeriesBands => 3,
    }
}

/// The band fields of the view uniform for a colour morph's bands (T30-004): their rows in CSS
/// px, compared with each fragment's value row before `view_proj`.
#[allow(clippy::type_complexity)]
fn css_band_fields(
    bands: &[LineBand],
    base: Option<usize>,
) -> (
    [[f32; 4]; 2],
    [u32; 4],
    [[f32; 4]; MAX_LINE_BANDS],
    [[u32; 4]; 3],
) {
    let mut ys = [[f32::MAX; 4]; 2];
    let mut colours = [[0.0; 4]; MAX_LINE_BANDS];
    let n = bands.len().min(MAX_LINE_BANDS);
    if n < 2 {
        return (ys, [0; 4], colours, [[0; 4]; 3]);
    }
    for (k, b) in bands.iter().take(n).enumerate() {
        if k + 1 < n {
            ys[k / 4][k % 4] = b.y1_css;
        }
        colours[k] = b.colour.map_or([0.0; 4], |c| [c[0], c[1], c[2], 1.0]);
    }
    // y: the base band + 1 (0: none), where `SeriesBands` keeps the series colour.
    let base = base.filter(|b| *b < n).map_or(0, |b| b as u32 + 1);
    (ys, [n as u32, base, 0, 0], colours, [[0; 4]; 3])
}

/// The LUT rows of the ramp texture (`Renderer::ramp`): one per theme.
pub(crate) const RAMP_ROWS: u32 = 2;

/// The ramp fields of the view uniform (T30-005): off in 3D or without a ramp.
fn ramp_fields(
    ramp: Option<RampRows>,
    view_proj: &[[f32; 4]; 4],
    device_h: f32,
    x: f32,
) -> [f32; 4] {
    ramp.map_or([0.0; 4], |r| {
        [
            1.0,
            (r.row as f32 + 0.5) / RAMP_ROWS as f32,
            device_y(view_proj, device_h, x, r.lo_css),
            device_y(view_proj, device_h, x, r.hi_css),
        ]
    })
}

/// `front.x` of styled lanes with nothing selected: a lane no instance has.
const NO_SELECTED_LANE: f32 = 1.0e9;

/// The device row of CSS `(x, y)` through `view_proj` (`common.wgsl` `device`).
fn device_y(view_proj: &[[f32; 4]; 4], device_h: f32, x: f32, y: f32) -> f32 {
    let m = view_proj;
    let clip_y = m[0][1] * x + m[1][1] * y + m[3][1];
    let clip_w = m[0][3] * x + m[1][3] * y + m[3][3];
    if clip_w.abs() < 1e-12 {
        return f32::MAX;
    }
    (1.0 - clip_y / clip_w) * 0.5 * device_h
}

/// The band fields of the view uniform for `bands` (T27-003): none in 3D or without bands.
#[allow(clippy::type_complexity)]
fn band_fields(
    bands: &[LineBand],
    view_proj: &[[f32; 4]; 4],
    device_h: f32,
    plot: [f32; 4],
) -> (
    [[f32; 4]; 2],
    [u32; 4],
    [[f32; 4]; MAX_LINE_BANDS],
    [[u32; 4]; 3],
) {
    let mut ys = [[f32::MAX; 4]; 2];
    let mut colours = [[0.0; 4]; MAX_LINE_BANDS];
    let mut pats = [[0u32; 4]; 3];
    let n = bands.len().min(MAX_LINE_BANDS);
    if n < 2 {
        return (ys, [0; 4], colours, pats);
    }
    for (k, b) in bands.iter().take(n).enumerate() {
        if k + 1 < n {
            ys[k / 4][k % 4] = device_y(view_proj, device_h, plot[0], b.y1_css);
        }
        colours[k] = b.colour.map_or([0.0; 4], |c| [c[0], c[1], c[2], 1.0]);
        pats[k / 4][k % 4] = b.pattern.code();
    }
    (ys, [n as u32, 0, 0, 0], colours, pats)
}

/// A buffer that grows on demand and is never shrunk (L3).
#[derive(Debug)]
pub(super) struct Grow {
    label: &'static str,
    usage: wgpu::BufferUsages,
    pub(super) buf: wgpu::Buffer,
}

impl Grow {
    pub(super) fn new(
        ctx: &GpuContext,
        label: &'static str,
        usage: wgpu::BufferUsages,
        size: u64,
        counters: &mut DebugCounters,
    ) -> Self {
        let buf = create(ctx, label, usage, size, counters);
        Self { label, usage, buf }
    }

    /// Reallocates when `size` exceeds the current size.
    pub(super) fn ensure(&mut self, ctx: &GpuContext, size: u64, counters: &mut DebugCounters) {
        if size > self.buf.size() {
            self.buf = create(ctx, self.label, self.usage, size, counters);
        }
    }
}

/// A buffer; STORAGE and INDIRECT ones are counted (T2 has none, plan #68 C1 §3.1).
pub(super) fn create(
    ctx: &GpuContext,
    label: &str,
    usage: wgpu::BufferUsages,
    size: u64,
    counters: &mut DebugCounters,
) -> wgpu::Buffer {
    if usage.intersects(wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::INDIRECT) {
        counters.storage_buffers += 1;
    }
    ctx.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(label),
        size: size.max(16).next_multiple_of(4),
        usage,
        mapped_at_creation: false,
    })
}

/// Encoded values of one (chunk, encoding): on the GPU for the T1 compute path, in CPU memory for
/// the CPU path (T2 and far items).
#[derive(Debug)]
pub(super) struct Resident {
    chunk: ChunkId,
    enc: Encoding,
    len: u64,
    pub(super) gpu: Option<wgpu::Buffer>,
    cpu: Option<Vec<u32>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RangesKey {
    chunk: ChunkId,
    series: (u32, u32),
    window: (u64, u64),
    n: u32,
    dpr: u32,
}

/// What `read_decimation` reads back.
#[derive(Debug)]
pub(super) enum LastLine {
    Gpu {
        series: u32,
        n: u32,
        total: u64,
        all: u64,
    },
    Cpu(Decimated),
}

/// How a render pass draws its instances.
#[derive(Clone, Copy, Debug)]
pub(super) enum Draw {
    Direct(u32),
    /// `status[0..4]`, written by P3 (one batch only).
    Indirect,
}

/// Where a frame goes: its view, device size and whether the next pass clears; the target of the
/// pass being drawn, and the dim layer's view and whether its next pass clears it.
pub(super) struct Frame<'a> {
    pub(super) list: &'a DrawList,
    pub(super) view: wgpu::TextureView,
    size: (u32, u32),
    first: bool,
    pub(super) target: Target,
    /// The pass being drawn is the area pass (`area.wgsl`, ADR-0036).
    pub(super) area: bool,
    dim: Option<wgpu::TextureView>,
    pub(super) dim_first: bool,
    /// Which of a Line item's passes are drawn now (#565, `mixed.rs`).
    pub(super) phase: super::mixed::Phase,
    /// #69 Part 1 (plan §3.3): the depth target of a `Test` list, and whether the next pass clears
    /// it.
    pub(super) depth: Option<wgpu::TextureView>,
    depth_first: bool,
    /// The Line item being drawn's 3D form.
    pub(super) line3d: crate::desc::LineDepth,
    /// The item draws its ribbon (1 the value-extruded one, 2 the fill) after its prepass.
    pub(super) ribbon: u32,
    /// The fill ribbon's top alpha and the row it ends at, CSS px (the item's area, ADR-0036).
    pub(super) fill_area: [f32; 2],
    /// #410: the dashed item being drawn (its resident geometry in `Renderer::dash_geoms`) and
    /// the drawn batch's first capsule.
    pub(super) dash_geom: Option<usize>,
    pub(super) dash_base: u32,
    /// #410 r3: the guides being drawn are the resident `Renderer::guide_cache`'s.
    pub(super) guides_resident: bool,
}

/// Every pipeline a renderer draws with, for one device and target format (#613). Built once and
/// shared by every renderer of the device (`Renderer::with_pipelines`): its handles are
/// reference-counted clones, so a page of frames compiles each pipeline once instead of once per
/// frame. A new device needs a new set.
#[derive(Clone, Debug)]
pub struct RendererPipelines {
    format: wgpu::TextureFormat,
    line: Pipelines,
    /// T1's compute passes; `None` on T2.
    compute: Option<ComputePipelines>,
    overlay: OverlayPipe,
    fill: FillPipe,
    composite: CompositePipe,
    text: crate::text::TextPipe,
    planes: crate::planes::PlanesPipe,
}

impl RendererPipelines {
    /// Every pipeline for `format` on `ctx`'s device.
    pub fn new(ctx: &GpuContext, format: wgpu::TextureFormat) -> Self {
        Self {
            format,
            line: pipelines(ctx, format),
            compute: (ctx.tier == Tier::T1).then(|| compute_pipelines(ctx)),
            overlay: OverlayPipe::new(ctx, format),
            fill: FillPipe::new(ctx, format),
            composite: CompositePipe::new(ctx, format),
            text: crate::text::TextPipe::new(ctx, format),
            planes: crate::planes::PlanesPipe::new(ctx, format),
        }
    }

    /// The target format the set draws to.
    pub fn format(&self) -> wgpu::TextureFormat {
        self.format
    }

    /// The set for `format` among a device's `sets`, made on first use.
    pub fn for_format<'a>(
        sets: &'a mut Vec<RendererPipelines>,
        ctx: &GpuContext,
        format: wgpu::TextureFormat,
    ) -> &'a RendererPipelines {
        let at = match sets.iter().position(|p| p.format == format) {
            Some(i) => i,
            None => {
                sets.push(RendererPipelines::new(ctx, format));
                sets.len() - 1
            }
        };
        &sets[at]
    }
}

/// The line renderer. One per frame; it owns the per-item buffers and the resident encoded
/// values, and draws with its device's shared pipelines (`RendererPipelines`).
#[derive(Debug)]
pub struct Renderer {
    format: wgpu::TextureFormat,
    pub(super) opts: RendererOptions,
    pub(super) p: Pipelines,
    pub(super) view_buf: wgpu::Buffer,
    /// The T1 compute passes and their buffers; `None` on T2.
    pub(super) compute: Option<Compute>,
    pub(super) instances: Grow,
    pub(super) resident: Vec<Resident>,
    staging: Vec<u32>,
    /// The column ranges of the drawn Line items (`ranges.rs`).
    pub(super) ranges: super::ranges::RangesCaches,
    pub(super) counters: DebugCounters,
    draws: u32,
    pub(super) last: Option<LastLine>,
    /// The GPU error that ended the last render early, if any.
    pub(super) error: Option<dash_gpu::GpuError>,
    /// `Defer`: the T1 totals read back, by what each depends on.
    pub(super) known: Totals,
    /// `Defer`: the outstanding status read-backs of the last render.
    pub(super) pending: Readbacks,
    /// `Defer`: set by a render that left its completeness to the read-back.
    pub(super) awaiting: bool,
    /// `Defer`: read-backs that failed in a row.
    pub(super) read_failures: u32,
    /// The decimated total of the last line item (guides excluded).
    pub(super) total: Option<u64>,
    /// The overlay pipeline (plan #68 C2b).
    overlay: Overlay,
    /// The styled fill pipeline (#405).
    fill: Fill,
    /// The value ramp's texture (T30-005), bound with the view uniform and the fill's.
    ramp: crate::ramp::Ramp,
    /// The dim layer while a list has an emphasis, and its composite (plan #68 C2c2).
    pub(super) dim: Option<DimLayer>,
    pub(super) composite: Composite,
    /// The passes of the last render (test hook).
    pub(super) passes: Vec<PassKind>,
    /// The depth target of `Test` lists (plan §3.3), at the last size.
    depth_target: Option<(wgpu::TextureView, (u32, u32))>,
    /// M8 text and M2 planes (#69 Part 1).
    pub(crate) text: crate::text::TextPass,
    pub(crate) planes: crate::planes::PlanePass,
    /// The 3D fills' GPU geometry, by fill id (#410, `fill3d.rs`).
    pub(super) fill3d: Vec<super::fill3d::FillGeom>,
    /// The 3D marks' GPU geometry, by marks id (#410 part 2, `marks3d.rs`).
    pub(super) marks3d: Vec<super::marks3d::MarksGeom>,
    /// The drawn instances' screen dash phases (#410, `dash.rs`) and its capacity in instances.
    pub(super) dash_geoms: Vec<super::dash::DashGeom>,
    /// The phase texture the line pipelines read (a dashed item's scan, else a 1 × 1 stand-in).
    phase_current: Option<usize>,
    phase_none: wgpu::TextureView,
    /// Renders so far: when each 3D fill (#410) and each total (#565) was used last.
    pub(super) fill_frame: u64,
    /// The last guides drawn from a resident buffer, and that buffer (#410 r3).
    pub(super) guide_cache: Option<(Vec<LineInstance>, wgpu::Buffer)>,
    /// The pictures kept under a moving pointer (`still.rs`).
    pub(super) stills: Vec<super::still::Still>,
    pub(super) still_draws: u64,
    /// The layer build whose pictures the device refused.
    pub(super) no_stills: Option<u64>,
    pub(super) fail_still: bool,
}

/// The fields of a `MarkItem::Line`.
pub(super) struct LineRef<'a> {
    pub(super) chunk: &'a std::sync::Arc<Chunk>,
    pub(super) series: &'a std::ops::Range<u32>,
    pub(super) window: (f64, f64),
    pub(super) n: u32,
    pub(super) encoding: Encoding,
    pub(super) plot: [f32; 4],
    pub(super) axis: (f32, f32),
    pub(super) colour_slots: &'a [u8],
    pub(super) lanes: Option<&'a [u16]>,
    pub(super) width_css: f32,
    pub(super) far: bool,
    pub(super) emphasis: Option<&'a crate::desc::Emphasis>,
    pub(super) area: Option<crate::desc::Area>,
    pub(super) reveal: Option<crate::desc::Reveal>,
    pub(super) depth: crate::desc::LineDepth,
    /// A `scheme` fill's bands (T27-003) or colour by's (T30-003); empty: none.
    pub(super) bands: &'a [crate::desc::LineBand],
    /// Colour by value (T30-005).
    pub(super) ramp: Option<RampRows>,
    /// Colour by in 3D and over the morph (T30-004).
    pub(super) colour_morph: Option<&'a ColourMorph>,
    /// The stroke's pattern on screen (#410).
    pub(super) dash: Option<crate::desc::LineDash>,
    /// Each series' pattern phase at its first drawn vertex (#410).
    pub(super) dash_start: Option<&'a [f32]>,
}

impl LineRef<'_> {
    /// How the item's strokes and area are painted.
    pub(super) fn paint(&self) -> Paint<'_> {
        Paint {
            bands: self.bands,
            ramp: self.ramp,
            morph: self.colour_morph,
            dash: self.dash,
        }
    }
}

impl<'a> LineRef<'a> {
    pub(super) fn of(item: &'a MarkItem) -> Option<Self> {
        match item {
            MarkItem::Line {
                chunk,
                series,
                window,
                n,
                plot,
                encoding,
                axis,
                colour_slots,
                lanes,
                width_css,
                far,
                emphasis,
                area,
                reveal,
                depth,
                bands,
                ramp,
                colour_morph,
                dash,
                dash_start,
                hover_layer: _,
            } => Some(Self {
                chunk,
                series,
                window: *window,
                n: *n,
                plot: *plot,
                encoding: *encoding,
                axis: *axis,
                colour_slots,
                lanes: lanes.as_deref(),
                width_css: *width_css,
                far: *far,
                emphasis: emphasis.as_ref(),
                area: *area,
                reveal: *reveal,
                depth: *depth,
                bands,
                ramp: *ramp,
                colour_morph: colour_morph.as_ref(),
                dash: *dash,
                dash_start: dash_start.as_deref(),
            }),
            MarkItem::Guides { .. }
            | MarkItem::Overlay { .. }
            | MarkItem::Fill { .. }
            | MarkItem::Marks { .. }
            | MarkItem::Sweep
            | MarkItem::Text { .. }
            | MarkItem::Planes { .. } => None,
        }
    }

    pub(super) fn series_count(&self) -> u32 {
        self.series.end.saturating_sub(self.series.start)
    }

    /// slot | lane << 16 per series (the lanes of `passes::lanes_of`).
    pub(super) fn slot_lanes(&self) -> Vec<u32> {
        lanes_of(self)
            .into_iter()
            .enumerate()
            .map(|(s, lane)| {
                let slot = u32::from(self.colour_slots.get(s).copied().unwrap_or(0)) & INST_SLOT;
                slot | (u32::from(lane) << INST_LANE_SHIFT)
            })
            .collect()
    }
}

/// The value guides (slot 8), then the baseline (slot 9, #282 Part 2b): one hairline each.
fn guide_instances(lines: &[f32], baseline: f32) -> impl Iterator<Item = LineInstance> + '_ {
    let hline = |slot: u32, y: f32| LineInstance {
        col: 0,
        va: y,
        vb: 0.0,
        meta: slot | (KIND_HLINE << INST_KIND_SHIFT),
    };
    lines
        .iter()
        .map(move |y| hline(GRID_SLOT, *y))
        .chain(std::iter::once(hline(AXIS_SLOT, baseline)))
}

/// The device-px scissor of a CSS plot rect (`round(x·dpr)` …), clamped to the target.
fn scissor(clip: [f32; 4], dpr: f32, (w, h): (u32, u32)) -> (u32, u32, u32, u32) {
    let px = |v: f32| (v * dpr).round().max(0.0) as u32;
    let (x0, y0) = (px(clip[0]).min(w), px(clip[1]).min(h));
    let (x1, y1) = (px(clip[0] + clip[2]).min(w), px(clip[1] + clip[3]).min(h));
    (x0, y0, x1.saturating_sub(x0), y1.saturating_sub(y0))
}

impl Renderer {
    /// A renderer with a pipeline set of its own (tests, tools; the render worker shares one).
    pub fn new(ctx: &GpuContext, format: wgpu::TextureFormat, opts: RendererOptions) -> Self {
        Self::with_pipelines(ctx, &RendererPipelines::new(ctx, format), opts)
    }

    /// The renderer in `slot` for a target in `format` (#613): kept when it draws to that format;
    /// else (none yet, or a surface configured again in another format) a new one on the
    /// device's set for `format`, passed to `init` once.
    pub fn ensure<'a>(
        slot: &'a mut Option<Renderer>,
        sets: &mut Vec<RendererPipelines>,
        ctx: &GpuContext,
        format: wgpu::TextureFormat,
        opts: RendererOptions,
        init: impl FnOnce(&mut Renderer),
    ) -> &'a mut Renderer {
        if slot.as_ref().is_some_and(|r| r.format != format) {
            *slot = None;
        }
        slot.get_or_insert_with(|| {
            let p = RendererPipelines::for_format(sets, ctx, format);
            let mut r = Renderer::with_pipelines(ctx, p, opts);
            init(&mut r);
            r
        })
    }

    /// Test hook: both renderers draw with the same pipelines (one `RendererPipelines`).
    pub fn shares_pipelines_with(&self, other: &Renderer) -> bool {
        self.p.line == other.p.line
    }

    /// A renderer on the device's shared pipeline set `p` (#613): only its buffers are new.
    pub fn with_pipelines(ctx: &GpuContext, p: &RendererPipelines, opts: RendererOptions) -> Self {
        use wgpu::BufferUsages as U;
        let format = p.format;
        let cap = MIN_INSTANCES.min(opts.max_instances.unwrap_or(ctx.max_instances).max(1));
        let uniform = U::UNIFORM | U::COPY_DST;
        let mut counters = DebugCounters::default();
        let (compute, instance_usage) = match ctx.tier {
            Tier::T1 => {
                // A set made on T2 has none: this renderer compiles its own.
                let cp = p.compute.clone().unwrap_or_else(|| compute_pipelines(ctx));
                (
                    Some(Compute::new(ctx, &cp, &mut counters)),
                    U::STORAGE | U::COPY_DST | U::COPY_SRC | U::VERTEX,
                )
            }
            Tier::T2 => (None, U::VERTEX | U::COPY_DST),
        };
        let view_bytes = std::mem::size_of::<ViewU>() as u64;
        let view_buf = create(ctx, "view", uniform, view_bytes, &mut counters);
        let ramp = crate::ramp::Ramp::new(ctx);
        let instances = Grow::new(
            ctx,
            "instances",
            instance_usage,
            cap * INSTANCE_BYTES,
            &mut counters,
        );
        Self {
            format,
            opts,
            p: p.line.clone(),
            overlay: Overlay::new(ctx, &p.overlay),
            fill: Fill::new(ctx, &p.fill, &ramp),
            ramp,
            dim: None,
            composite: Composite::new(ctx, &p.composite),
            passes: Vec::new(),
            depth_target: None,
            text: crate::text::TextPass::new(ctx, &p.text),
            planes: crate::planes::PlanePass::new(ctx, &p.planes),
            fill3d: Vec::new(),
            marks3d: Vec::new(),
            dash_geoms: Vec::new(),
            phase_current: None,
            phase_none: ctx
                .device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some("dash phases stand-in"),
                    size: wgpu::Extent3d {
                        width: 1,
                        height: 1,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rg32Float,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                })
                .create_view(&Default::default()),
            fill_frame: 0,
            guide_cache: None,
            stills: Vec::new(),
            still_draws: 0,
            no_stills: None,
            fail_still: false,
            view_buf,
            compute,
            instances,
            resident: Vec::new(),
            staging: Vec::new(),
            ranges: super::ranges::RangesCaches::default(),
            counters,
            draws: 0,
            last: None,
            error: None,
            known: Totals::default(),
            pending: Readbacks::default(),
            awaiting: false,
            read_failures: 0,
            total: None,
        }
    }

    pub(super) fn max_instances(&self, ctx: &GpuContext) -> u64 {
        self.opts.max_instances.unwrap_or(ctx.max_instances).max(1)
    }

    /// L1, L4: release every resident encoding no Line item of `list` draws from.
    fn release_unreferenced(&mut self, list: &DrawList) {
        self.resident.retain(|r| {
            list.items.iter().any(|i| match i {
                MarkItem::Line {
                    chunk, encoding, ..
                } => chunk.id == r.chunk && *encoding == r.enc,
                MarkItem::Guides { .. }
                | MarkItem::Overlay { .. }
                | MarkItem::Fill { .. }
                | MarkItem::Marks { .. }
                | MarkItem::Sweep
                | MarkItem::Text { .. }
                | MarkItem::Planes { .. } => false,
            })
        });
    }

    /// Some(DrawnEvent) when the frame was drawn completely at a non-zero size (D-DRAWN); a draw
    /// list with no item (no data, no window, an empty plot) clears and reports nothing.
    pub fn render(
        &mut self,
        ctx: &GpuContext,
        list: &DrawList,
        target: &mut dyn FrameTarget,
    ) -> Option<DrawnEvent> {
        self.stills.clear();
        self.render_over(ctx, None, list, target)
    }

    /// [`Self::render`] over the picture `under` in place of the clear colour.
    pub(super) fn render_over(
        &mut self,
        ctx: &GpuContext,
        under: Option<&wgpu::TextureView>,
        list: &DrawList,
        target: &mut dyn FrameTarget,
    ) -> Option<DrawnEvent> {
        self.release_unreferenced(list);
        self.draws = 0;
        self.error = None;
        // A newer render drops the previous frame's read-backs.
        self.pending.clear();
        self.awaiting = false;
        self.passes.clear();
        let size = target.size_px();
        if size.0 == 0 || size.1 == 0 || !(list.css.0 > 0.0 && list.css.1 > 0.0) {
            return None;
        }
        self.prepare_dim(ctx, list, size);
        let depth = self.prepare_depth(ctx, list, size);
        let mut f = Frame {
            list,
            view: target.view(),
            size,
            first: true,
            target: Target::Frame,
            area: false,
            dim: self.dim.as_ref().map(|d| d.view.clone()),
            dim_first: true,
            phase: super::mixed::Phase::default(),
            depth,
            depth_first: true,
            line3d: crate::desc::LineDepth::default(),
            ribbon: 0,
            fill_area: [0.0; 2],
            dash_geom: None,
            dash_base: 0,
            guides_resident: false,
        };
        if let Some(under) = under {
            self.blit(ctx, &mut f, under);
        }
        let complete = self.draw(ctx, &mut f, None);
        let drawn = (complete && !list.items.is_empty()).then_some(DrawnEvent {
            css_width: list.css.0,
            css_height: list.css.1,
            dpr: f64::from(list.dpr),
        });
        if self.awaiting {
            // `poll` reports it once every total is read back; an incomplete frame has no check.
            match drawn {
                Some(d) => self.pending.drawn = Some(d),
                None => self.pending.clear(),
            }
            return None;
        }
        drawn
    }

    /// Test hook: draw `list` (guides, clear, scissor and the Line item's View as `render` does),
    /// but replace the Line item's decimated instances with `instances` (no decimation pass runs).
    pub fn render_instances(
        &mut self,
        ctx: &GpuContext,
        list: &DrawList,
        instances: &[LineInstance],
        target: &mut dyn FrameTarget,
    ) {
        self.draws = 0;
        self.passes.clear();
        let size = target.size_px();
        if size.0 > 0 && size.1 > 0 {
            let depth = self.prepare_depth(ctx, list, size);
            let mut f = Frame {
                list,
                view: target.view(),
                size,
                first: true,
                target: Target::Frame,
                area: false,
                dim: None,
                dim_first: true,
                phase: super::mixed::Phase::default(),
                depth,
                depth_first: true,
                line3d: crate::desc::LineDepth::default(),
                ribbon: 0,
                fill_area: [0.0; 2],
                dash_geom: None,
                dash_base: 0,
                guides_resident: false,
            };
            let _ = self.draw(ctx, &mut f, Some(instances));
        }
    }

    fn draw(&mut self, ctx: &GpuContext, f: &mut Frame, replace: Option<&[LineInstance]>) -> bool {
        let mut complete = true;
        // The 3D scene's backdrop (owner decision 2026-11-30): the frame's first pass.
        self.draw_backdrop(ctx, f);
        let mut guides: Vec<LineInstance> = Vec::new();
        let mut guides_plot = [0.0f32; 4];
        let list = f.list;
        // The lanes' styled fill in 3D (#410): waiting for its Line item, then that item and the
        // fill's runs for the over pass after every Line item.
        let mut fill3d: Option<(&[crate::desc::FillVertex], &crate::desc::LaneFill)> = None;
        // Each drawn fill: its Line item, its geometry and whether it follows the item's alpha.
        let mut fill3d_owners: Vec<(&MarkItem, usize, bool)> = Vec::new();
        // The draw style's marks in 3D (#410 part 2): the Line item drawn last (the marks are
        // drawn with it), and each drawn marks' Line item, geometry and whether it follows the
        // item's alpha.
        let mut last_line: Option<&MarkItem> = None;
        let mut marks_owners: Vec<(&MarkItem, usize, bool)> = Vec::new();
        self.fill_frame += 1;
        let frame = self.fill_frame;
        // #565: under passes swept over several Line items, and their shared dim layers.
        let mut swept = false;
        let mut layers = super::mixed::Layers::default();
        for (at, item) in list.items.iter().enumerate() {
            if let MarkItem::Guides {
                lines,
                plot,
                baseline,
            } = item
            {
                guides.extend(guide_instances(lines, *baseline));
                guides_plot = *plot;
                continue;
            }
            if matches!(item, MarkItem::Sweep) {
                self.flush_guides(ctx, f, &mut guides, guides_plot);
                // The matched lines of the items before it are drawn under what follows.
                let lit = std::mem::take(&mut layers.lit);
                complete &= self.draw_each(ctx, f, &lit, super::mixed::Phase::Lit);
                complete &= self.sweep(ctx, f, at);
                swept = true;
                continue;
            }
            // A lanes' fill of a Line item it names (#565): here, under that item's view.
            if let MarkItem::Fill {
                vertices,
                lanes: Some(lanes),
                ..
            } = item
                && f.depth.is_some()
                && let Some(owner) = lanes.owner
            {
                self.flush_guides(ctx, f, &mut guides, guides_plot);
                if let Some(owner) = super::mixed::line_at(list, owner)
                    && let Some(geom) = self.fill3d_geom(ctx, vertices, lanes, frame)
                {
                    self.fill3d_under(ctx, f, owner, geom, lanes);
                    fill3d_owners.push((owner, geom, lanes.follow_item));
                }
                continue;
            }
            // A lanes' fill in 3D (#410): drawn with the next Line item.
            if let MarkItem::Fill {
                vertices,
                lanes: Some(lanes),
                ..
            } = item
                && f.depth.is_some()
            {
                fill3d = Some((vertices, lanes));
                continue;
            }
            // A styled fill (#405): over the guides before it, under the next Line item.
            if let MarkItem::Fill {
                vertices,
                reveal_x_css,
                ramp,
                ..
            } = item
            {
                let g = std::mem::take(&mut guides);
                if !g.is_empty() {
                    self.write_view(
                        ctx,
                        f,
                        guides_plot,
                        (0.0, 0.0),
                        &Pass::all(0.0),
                        Paint::NONE,
                    );
                    complete &= self.draw_list(ctx, f, &g);
                }
                let load = Self::load_op(f);
                let t = FillTarget {
                    view: &f.view,
                    size: f.size,
                    view_proj: f.list.view_proj,
                    dpr: f.list.dpr,
                    load,
                };
                self.fill.draw(ctx, t, vertices, *reveal_x_css, *ramp);
                continue;
            }
            // A line's draw-style marks in 3D (#410 part 2): with the Line item before them, the
            // 2D shapes in their lanes' planes now, their boxes and sprites after every Line item.
            if let MarkItem::Marks {
                shapes,
                lanes: Some(lanes),
                ..
            } = item
                && f.depth.is_some()
            {
                let owner = match lanes.owner {
                    Some(k) => {
                        self.flush_guides(ctx, f, &mut guides, guides_plot);
                        super::mixed::line_at(list, k)
                    }
                    None => last_line,
                };
                if let Some(owner) = owner
                    && let Some(line) = LineRef::of(owner)
                    && let Some(geom) = self.marks3d_geom(ctx, shapes, lanes, frame)
                {
                    let runs: Vec<usize> = (0..lanes.runs.len()).collect();
                    let keep = (f.line3d, f.ribbon, f.fill_area, f.dash_geom);
                    self.fill3d_view(ctx, f, &line, lanes.follow_item);
                    self.marks3d_pass(ctx, f, geom, &runs, super::marks3d::MarksPass::Under);
                    (f.line3d, f.ribbon, f.fill_area, f.dash_geom) = keep;
                    marks_owners.push((owner, geom, lanes.follow_item));
                }
                continue;
            }
            // A line's draw-style shapes (#406): in item order, through the shape pipeline,
            // scissored to the plot.
            if let MarkItem::Marks {
                shapes,
                clip,
                reveal_x_css,
                ..
            } = item
            {
                let g = std::mem::take(&mut guides);
                if !g.is_empty() {
                    self.write_view(
                        ctx,
                        f,
                        guides_plot,
                        (0.0, 0.0),
                        &Pass::all(0.0),
                        Paint::NONE,
                    );
                    complete &= self.draw_list(ctx, f, &g);
                }
                let load = Self::load_op(f);
                let rect = scissor(*clip, f.list.dpr, f.size);
                self.overlay.draw(
                    ctx,
                    &f.view,
                    f.size,
                    f.list.dpr,
                    load,
                    shapes,
                    Some(rect),
                    *reveal_x_css,
                );
                continue;
            }
            let Some(line) = LineRef::of(item) else {
                continue;
            };
            last_line = Some(item);
            f.set_line(&line);
            if let Some((vertices, lanes)) = fill3d.take()
                && let Some(geom) = self.fill3d_geom(ctx, vertices, lanes, frame)
            {
                // The guides before them first, as 2D draws them under its fill (#410 r2), from
                // a resident buffer (no upload on a view frame, r3).
                let g = std::mem::take(&mut guides);
                if !g.is_empty() {
                    self.write_view(
                        ctx,
                        f,
                        guides_plot,
                        (0.0, 0.0),
                        &Pass::all(0.0),
                        Paint::NONE,
                    );
                    self.draw_guides_resident(ctx, f, &g);
                }
                self.fill3d_under(ctx, f, item, geom, lanes);
                fill3d_owners.push((item, geom, lanes.follow_item));
            }
            let g = std::mem::take(&mut guides);
            // A strokeless Line item (#410 part 2: bars or points only, its lane chunk all gaps)
            // draws nothing of its own: no decimation, no instance or value upload. It keeps its
            // view for its marks, and its guides are drawn from the resident buffer.
            if replace.is_none() && line.chunk.finite.is_none() {
                if !g.is_empty() {
                    self.write_view(
                        ctx,
                        f,
                        guides_plot,
                        (0.0, 0.0),
                        &Pass::all(0.0),
                        Paint::NONE,
                    );
                    self.draw_guides_resident(ctx, f, &g);
                }
                continue;
            }
            // A Line item of a shared dim layer (#565): the first draws the layer of them all;
            // their matched series wait for the list's last item.
            if replace.is_none()
                && f.depth.is_none()
                && let Some(id) = super::mixed::layer_of(&line)
            {
                let mut g = g;
                self.flush_guides(ctx, f, &mut g, guides_plot);
                if layers.start(id) {
                    complete &= self.dim_together(ctx, f, id, swept);
                }
                layers.lit.push(item);
                continue;
            }
            f.phase = if swept {
                super::mixed::Phase::Strokes
            } else {
                super::mixed::Phase::Whole
            };
            complete &= match replace {
                Some(raw) => {
                    let mut all = g;
                    all.extend_from_slice(raw);
                    self.write_view(
                        ctx,
                        f,
                        line.plot,
                        line.axis,
                        &Pass::all(line.width_css),
                        line.paint(),
                    );
                    self.draw_list(ctx, f, &all)
                }
                None => self.draw_line(ctx, f, &line, &g),
            };
            f.phase = super::mixed::Phase::Whole;
        }
        // #565: the matched series of the shared dim layers, over every other one.
        complete &= self.draw_each(ctx, f, &layers.lit, super::mixed::Phase::Lit);
        if swept && f.depth.is_some() {
            complete &= self.veils(ctx, f);
        }
        if !guides.is_empty() {
            self.write_view(
                ctx,
                f,
                guides_plot,
                (0.0, 0.0),
                &Pass::all(0.0),
                Paint::NONE,
            );
            complete &= self.draw_list(ctx, f, &guides);
        }
        // The draw style's boxes and sprites (#410 part 2): every run of every marks item, the
        // lanes farthest from the eye first, each under its own Line item's view, before the fills
        // over them (a fill in front tints a mark behind it, as it does a stroke).
        if !marks_owners.is_empty() {
            let keep = (f.line3d, f.ribbon, f.fill_area, f.dash_geom);
            // (fading, depth, owner, run), all farthest first: a nearer mark is laid over the
            // ones behind it, whether they are established or fading in with their Line items (a
            // comparison crossfade); a fading mark is tested but not written, so a faint one never
            // keeps a later draw behind it from drawing, and the picture moves linearly from the
            // fade's start to its settled order.
            let mut order: Vec<(bool, f32, usize, usize)> = Vec::new();
            for (o, (item, geom, follow)) in marks_owners.iter().enumerate() {
                let Some(line) = LineRef::of(item) else {
                    continue;
                };
                let fading = *follow && line.depth.alpha < 1.0;
                for (r, run) in self.marks3d[*geom].runs.iter().enumerate() {
                    let d =
                        super::fill3d::lane_depth(f, line.plot, run.lane, line.depth.front_move);
                    order.push((fading, d, o, r));
                }
            }
            order.sort_by(|a, b| b.1.total_cmp(&a.1));
            let mut k = 0;
            while k < order.len() {
                let (fading, _, o, _) = order[k];
                let mut runs = Vec::new();
                while k < order.len() && order[k].2 == o && order[k].0 == fading {
                    runs.push(order[k].3);
                    k += 1;
                }
                let (item, geom, follow) = marks_owners[o];
                if let Some(line) = LineRef::of(item) {
                    self.fill3d_view(ctx, f, &line, follow);
                    let pass = if fading {
                        super::marks3d::MarksPass::Fading
                    } else {
                        super::marks3d::MarksPass::Over
                    };
                    self.marks3d_pass(ctx, f, geom, &runs, pass);
                }
            }
            (f.line3d, f.ribbon, f.fill_area, f.dash_geom) = keep;
        }
        // The lanes' fills over the lanes behind them (#410): every run of every fill, nearest to
        // the eye first, each under its own Line item's view.
        if !fill3d_owners.is_empty() {
            let keep = (f.line3d, f.ribbon, f.fill_area, f.dash_geom);
            // (fading, depth, owner, run): the established fills nearest first, written; then
            // the fills fading in with their Line items (a comparison crossfade, #410 r3)
            // farthest first over them, unwritten, so a faint one never keeps a visible fill
            // behind it from drawing; written again once settled.
            let mut order: Vec<(bool, f32, usize, usize)> = Vec::new();
            for (o, (item, geom, follow)) in fill3d_owners.iter().enumerate() {
                let Some(line) = LineRef::of(item) else {
                    continue;
                };
                let fading = *follow && line.depth.alpha < 1.0;
                for (r, run) in self.fill3d[*geom].runs.iter().enumerate() {
                    let d =
                        super::fill3d::lane_depth(f, line.plot, run.lane, line.depth.front_move);
                    order.push((fading, if fading { -d } else { d }, o, r));
                }
            }
            order.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
            let mut k = 0;
            while k < order.len() {
                let (fading, _, o, _) = order[k];
                let mut runs = Vec::new();
                while k < order.len() && order[k].2 == o && order[k].0 == fading {
                    runs.push(order[k].3);
                    k += 1;
                }
                let (item, geom, follow) = fill3d_owners[o];
                if let Some(line) = LineRef::of(item) {
                    self.fill3d_view(ctx, f, &line, follow);
                    let pass = if fading {
                        super::fill3d::FillPass::Fading
                    } else {
                        super::fill3d::FillPass::Over
                    };
                    self.fill3d_pass(ctx, f, geom, &runs, pass);
                }
            }
            (f.line3d, f.ribbon, f.fill_area, f.dash_geom) = keep;
        }
        self.fill3d_trim(frame);
        self.marks3d_trim(frame);
        self.dash_trim(frame);
        self.ranges.trim(frame);
        // The overlay, text and planes over the lines, unclipped, in item order (plan #68 C2b
        // §3.2; #69 Part 1: the layer's planes and labels, then the hover's overlay last).
        for item in &f.list.items {
            match item {
                MarkItem::Overlay { shapes } if !shapes.is_empty() => {
                    let load = Self::load_op(f);
                    self.overlay
                        .draw(ctx, &f.view, f.size, f.list.dpr, load, shapes, None, None);
                }
                MarkItem::Planes { quads } if !quads.is_empty() => {
                    let load = Self::load_op(f);
                    let depth = f.depth.clone();
                    let clear = f.depth_first;
                    self.planes.draw(
                        ctx,
                        &f.view,
                        depth.as_ref(),
                        clear,
                        f.list,
                        f.size,
                        load,
                        quads,
                    );
                    f.depth_first = false;
                }
                MarkItem::Text { runs, shapes } if self.text.enabled() => {
                    if !shapes.is_empty() {
                        let load = Self::load_op(f);
                        self.overlay
                            .draw(ctx, &f.view, f.size, f.list.dpr, load, shapes, None, None);
                    }
                    if !runs.is_empty() {
                        let load = Self::load_op(f);
                        self.text.draw(ctx, &f.view, f.size, f.list, load, runs);
                        // A label waits for a lazy face (plan §4.1, T02 §9): this presentation
                        // is not the frame's drawn one; the frame is drawn again when it lands.
                        complete &= !self.text.waiting;
                    }
                }
                _ => {}
            }
        }
        if f.first {
            let mut enc = ctx.device.create_command_encoder(&Default::default());
            drop(Self::begin_pass(&mut enc, f));
            ctx.queue.submit([enc.finish()]);
        }
        complete
    }

    /// The view of a 3D fill's pass (#410): its Line item's, the fill keeping its own alpha
    /// unless it follows the item's (no ribbon mode, no pattern).
    pub(super) fn fill3d_view(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        line: &LineRef,
        follow: bool,
    ) {
        f.line3d = if follow {
            line.depth
        } else {
            crate::desc::LineDepth {
                alpha: 1.0,
                angular: false,
                ..line.depth
            }
        };
        f.ribbon = 0;
        f.fill_area = [0.0; 2];
        f.dash_geom = None;
        self.write_view(
            ctx,
            f,
            line.plot,
            line.axis,
            &Pass::all(line.width_css),
            line.paint(),
        );
    }

    /// The view uniform of pass `p` (its lane, guides, colour and width) over `plot` and `axis`.
    /// The view bind group's entries: the uniform and the value ramp (T30-005).
    pub(super) fn view_entries(&self) -> [wgpu::BindGroupEntry<'_>; 4] {
        let phases = self
            .phase_current
            .and_then(|g| self.dash_geoms.get(g))
            .map(super::dash::DashGeom::phases);
        self.view_entries_with(phases)
    }

    /// The view bind group's entries with `phases` (None: the stand-in) as the dash phases.
    pub(super) fn view_entries_with<'a>(
        &'a self,
        phases: Option<&'a wgpu::TextureView>,
    ) -> [wgpu::BindGroupEntry<'a>; 4] {
        let [t, s] = self.ramp.entries(1);
        [
            wgpu::BindGroupEntry {
                binding: 0,
                resource: self.view_buf.as_entire_binding(),
            },
            t,
            s,
            wgpu::BindGroupEntry {
                binding: 3,
                resource: wgpu::BindingResource::TextureView(phases.unwrap_or(&self.phase_none)),
            },
        ]
    }

    pub(super) fn write_view(
        &self,
        ctx: &GpuContext,
        f: &Frame,
        plot: [f32; 4],
        axis: (f32, f32),
        p: &Pass,
        paint: Paint<'_>,
    ) {
        // In 3D and over the morph the colour morph's rows are CSS px (T30-004); in 2D the bands'
        // and the ramp's are device rows.
        let morph = paint.morph.filter(|_| f.depth.is_some());
        let (band_y, band_n, band_colours, band_pat) = match (f.depth.is_some(), morph) {
            (true, Some(m)) => css_band_fields(&m.bands, m.base_band),
            (true, None) => band_fields(&[], &f.list.view_proj, 0.0, plot),
            (false, _) => band_fields(paint.bands, &f.list.view_proj, f.size.1 as f32, plot),
        };
        let ramp = match (f.depth.is_some(), morph) {
            (true, Some(m)) => m.ramp.map_or([0.0; 4], |r| {
                [
                    1.0,
                    (r.row as f32 + 0.5) / RAMP_ROWS as f32,
                    r.lo_css,
                    r.hi_css,
                ]
            }),
            (true, None) => [0.0; 4],
            (false, _) => ramp_fields(paint.ramp, &f.list.view_proj, f.size.1 as f32, plot[0]),
        };
        let cbm = morph.map_or([0; 4], |m| {
            [
                mode_code(m.d2),
                mode_code(m.d3),
                1,
                u32::from(m.d3 != ColourMode::Series),
            ]
        });
        let cbp = [f.list.view.p, 0.0, 0.0, 0.0];
        let v = ViewU {
            view_proj: f.list.view_proj,
            device_px: [f.size.0 as f32, f.size.1 as f32],
            dpr: f.list.dpr,
            width_css: p.width_css,
            plot,
            ku: axis.0,
            ou: axis.1,
            lane_z0: 0.0,
            lane_dz: 0.0,
            colours: f.list.palette.map(|c| c.to_f32()),
            lane_only: p.lane_only,
            guides: u32::from(p.guides),
            use_colour: u32::from(p.colour.is_some()),
            area_alpha: p.area_alpha,
            colour: p.colour.unwrap_or([0.0; 4]),
            reveal: p.reveal,
            area_floor: [p.area_floor, 0.0],
            depth3d: [1.0, 1.0, 0.0, 0.0],
            depth3u: [u32::MAX, 0, 0, 0],
            cue: [0.0; 4],
            front: [-1.0, 0.0, 1.0, 1.0],
            wf_lane: [0.0; 4],
            wf_compare: [0.0; 4],
            wf_front: [0.0; 4],
            style: [0.0, 0.0, -1.0, 1.0],
            wf_bg: f.list.clear.to_f32(),
            front_move: [0.0, 0.0, 1.0, 0.0],
            fade_right: [0; 4],
            wf_mid: [0.0; 4],
            wf_far: [0.0; 4],
            scene: [0.0; 4],
            bg_top: [0.0; 4],
            bg_floor: [0.0; 4],
            bg_vignette: [0.0; 4],
            scene_grid: [0.0; 4],
            lift: [0.0; 4],
            band_y,
            band_n,
            band_colours,
            band_pat,
            ramp,
            cbm,
            cbp,
            hover: [-1.0, 0.0, 0.0, 0.0],
            // A pattern only with its phases (a dashed item's resident geometry, #410).
            dash: match f.dash_geom {
                Some(_) => {
                    let mut d = crate::desc::LineDash::code(paint.dash);
                    d[3] = f.dash_base as f32;
                    d
                }
                None => [0.0; 4],
            },
        };
        let v = if f.depth.is_some() {
            let d = &f.list.view;
            let dz = d.lane_spacing * d.morph_t;
            ViewU {
                lane_dz: dz,
                area_alpha: if f.ribbon == 2 {
                    f.fill_area[0]
                } else {
                    v.area_alpha
                },
                area_floor: if f.ribbon == 2 {
                    [f.fill_area[1], 0.0]
                } else {
                    v.area_floor
                },
                // The 2D area pass drew the guides; in 3D the fill is this pass's ribbon.
                guides: if f.ribbon == 2 { 1 } else { v.guides },
                depth3d: [
                    crate::text::second_half(d.p),
                    f.line3d.alpha,
                    d.back_lane * dz,
                    1.0,
                ],
                depth3u: [f.line3d.fade_from, f.ribbon, 1, u32::from(f.line3d.angular)],
                cue: d.cue,
                // The other lanes recede as the morph's second half runs (2D at its start).
                front_move: {
                    let (a, b, k) = f.line3d.front_move;
                    [a as f32, b as f32, k, 0.0]
                },
                fade_right: [f.line3d.fade_right.0, f.line3d.fade_right.1, 0, 0],
                front: [
                    if f.line3d.front_lane == u32::MAX {
                        -1.0
                    } else if !f.line3d.selected {
                        // Styled, nothing selected: no lane matches (owner decision 2026-11-30).
                        NO_SELECTED_LANE
                    } else {
                        f.line3d.front_lane as f32
                    },
                    dash_tokens::opacity::DEPTH_FADE,
                    BACK_LANE_WIDTH,
                    FRONT_LANE_WIDTH,
                ],
                wf_lane: d.wf_lane[0].to_f32(),
                wf_mid: d.wf_lane[1].to_f32(),
                wf_far: d.wf_lane[2].to_f32(),
                wf_compare: d.wf_compare.to_f32(),
                wf_front: d.wf_front.to_f32(),
                scene: super::scene::uniform(&d.scene, f.list.dpr),
                bg_top: d.scene.top.to_f32(),
                bg_floor: d.scene.floor.to_f32(),
                bg_vignette: d.scene.vignette.to_f32(),
                scene_grid: d.scene.grid.to_f32(),
                lift: d.scene.lift.to_f32(),
                hover: d
                    .hover
                    .map_or([-1.0, 0.0, 0.0, 0.0], |(l, k)| [l as f32, k, 0.0, 0.0]),
                style: [
                    d.waterfall,
                    d.floor,
                    if f.line3d.compare_lane == u32::MAX {
                        -1.0
                    } else {
                        f.line3d.compare_lane as f32
                    },
                    d.back_lane,
                ],
                ..v
            }
        } else {
            v
        };
        ctx.queue
            .write_buffer(&self.view_buf, 0, bytemuck::bytes_of(&v));
    }

    /// The next pass's load: the clear for the frame's first pass, then `Load`.
    pub(super) fn load_op(f: &mut Frame) -> wgpu::LoadOp<wgpu::Color> {
        let c = f.list.clear.to_f32().map(f64::from);
        let load = if f.first {
            wgpu::LoadOp::Clear(wgpu::Color {
                r: c[0],
                g: c[1],
                b: c[2],
                a: c[3],
            })
        } else {
            wgpu::LoadOp::Load
        };
        f.first = false;
        load
    }

    /// A render pass onto the pass's target: the frame (cleared by its first pass) or the dim
    /// layer (cleared to transparent by its first pass); the plot scissor under a manual axis.
    pub(super) fn begin_pass<'e>(
        enc: &'e mut wgpu::CommandEncoder,
        f: &mut Frame,
    ) -> wgpu::RenderPass<'e> {
        let to_dim = f.target == Target::Dim && f.dim.is_some();
        let load = if !to_dim {
            Self::load_op(f)
        } else if std::mem::replace(&mut f.dim_first, false) {
            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
        } else {
            wgpu::LoadOp::Load
        };
        let view = match (to_dim, f.dim.as_ref()) {
            (true, Some(dim)) => dim,
            _ => &f.view,
        };
        let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("line"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load,
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: f.depth.as_ref().filter(|_| !to_dim).map(|d| {
                wgpu::RenderPassDepthStencilAttachment {
                    view: d,
                    depth_ops: Some(wgpu::Operations {
                        load: if f.depth_first {
                            wgpu::LoadOp::Clear(1.0)
                        } else {
                            wgpu::LoadOp::Load
                        },
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }
            }),
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        if !to_dim && f.depth.is_some() {
            f.depth_first = false;
        }
        if let Some(clip) = f.list.clip {
            let (x, y, w, h) = scissor(clip, f.list.dpr, f.size);
            pass.set_scissor_rect(x, y, w, h);
        }
        pass
    }

    /// One render pass drawing `draw` from the instance buffer.
    pub(super) fn draw_pass(
        &mut self,
        ctx: &GpuContext,
        enc: &mut wgpu::CommandEncoder,
        f: &mut Frame,
        draw: Draw,
    ) {
        self.draw_pass_on(ctx, enc, f, draw, None);
    }

    pub(super) fn draw_pass_on(
        &mut self,
        ctx: &GpuContext,
        enc: &mut wgpu::CommandEncoder,
        f: &mut Frame,
        draw: Draw,
        status: Option<&wgpu::Buffer>,
    ) {
        let view_bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("view"),
            layout: &self.p.view_bgl,
            entries: &self.view_entries(),
        });
        let empty_clip = f.list.clip.is_some_and(|c| {
            let (_, _, w, h) = scissor(c, f.list.dpr, f.size);
            w == 0 || h == 0
        });
        if f.depth.is_some() && f.area {
            // In 3D the fill is the ribbon of the line's own pass (ADR-0036's area is a 2D form).
            return;
        }
        let depth_tested = f.depth.is_some() && f.target == Target::Frame;
        let mut pass = Self::begin_pass(enc, f);
        if empty_clip || matches!(draw, Draw::Direct(0)) {
            return;
        }
        if depth_tested {
            // #69 Part 1 (plan §3.3): the prepass, the ribbon, then the strokes against the depth.
            pass.set_bind_group(0, &view_bg, &[]);
            pass.set_vertex_buffer(0, self.instance_slice(f));
            pass.set_vertex_buffer(1, self.dash_slice(f));
            // The strokes in two passes (owner decision 2026-11-30): the cores (≥ half covered)
            // once per pixel (a nearer depth written, tested `<`), then the anti-aliased fringes
            // where no core is, so a translucent lane's overlapping segments never add up.
            // The waterfall's veil (ribbon mode 3) last: it dims what lies behind each lane.
            // The halo (owner decision 2026-11-30) before the strokes, so they draw over it.
            // Swept items (#565) draw them in their phases: the under passes of every item first.
            let (under, strokes, veil) = f.phase.parts();
            let pipes = [
                under.then_some(&self.p.line_prepass),
                (under && matches!(f.ribbon, 1 | 2)).then_some(&self.p.ribbon),
                super::scene::glow_pipeline(&self.p, &f.list.view.scene).filter(|_| strokes),
                strokes.then_some(&self.p.line_core),
                strokes.then_some(&self.p.line_test),
                (veil && f.ribbon == 3).then_some(&self.p.ribbon),
            ];
            for pipe in pipes.into_iter().flatten() {
                pass.set_pipeline(pipe);
                match draw {
                    Draw::Direct(count) => pass.draw(0..6, 0..count),
                    Draw::Indirect => {
                        if let Some(status) = status {
                            pass.draw_indirect(status, 0);
                        }
                    }
                }
            }
            drop(pass);
            self.draws += 1;
            return;
        }
        pass.set_pipeline(if f.area {
            &self.p.area
        } else if f.target == Target::Dim {
            &self.p.line_dim
        } else {
            &self.p.line
        });
        pass.set_bind_group(0, &view_bg, &[]);
        pass.set_vertex_buffer(0, self.instance_slice(f));
        pass.set_vertex_buffer(1, self.dash_slice(f));
        match draw {
            Draw::Direct(count) => pass.draw(0..6, 0..count),
            Draw::Indirect => {
                if let Some(status) = status {
                    pass.draw_indirect(status, 0);
                }
            }
        }
        drop(pass);
        self.draws += 1;
    }

    /// The depth target of a `Test` list (plan §3.3), at `size`; None for `Off`.
    fn prepare_depth(
        &mut self,
        ctx: &GpuContext,
        list: &DrawList,
        size: (u32, u32),
    ) -> Option<wgpu::TextureView> {
        if list.depth != crate::desc::DepthMode::Test || size.0 == 0 || size.1 == 0 {
            return None;
        }
        if self.depth_target.as_ref().is_none_or(|(_, s)| *s != size) {
            let tex = ctx.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("depth"),
                size: wgpu::Extent3d {
                    width: size.0,
                    height: size.1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: self.p.depth_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            });
            self.depth_target = Some((tex.create_view(&Default::default()), size));
        }
        self.depth_target.as_ref().map(|(v, _)| v.clone())
    }

    /// Grows the instance buffer to the next power of two ≥ `all` (at least 2^20), capped at
    /// `max_instances`; never shrunk.
    pub(super) fn size_instances(&mut self, ctx: &GpuContext, all: u64) {
        let cap = all
            .next_power_of_two()
            .max(MIN_INSTANCES)
            .min(self.max_instances(ctx));
        self.instances
            .ensure(ctx, cap * INSTANCE_BYTES, &mut self.counters);
    }

    /// Instances the instance buffer holds now (≤ `max_instances`).
    pub(super) fn capacity(&self, ctx: &GpuContext) -> u64 {
        (self.instances.buf.size() / INSTANCE_BYTES).min(self.max_instances(ctx))
    }

    /// Windows [b·max, (b+1)·max) of `all` instances, in index order (§4.2).
    pub(super) fn batches(&self, ctx: &GpuContext, all: u64) -> Vec<(u64, u64)> {
        let max = self.max_instances(ctx);
        (0..all.div_ceil(max).max(1))
            .map(|b| (b * max, ((b + 1) * max).min(all)))
            .collect()
    }

    /// Draws a prepared instance list in batches (guides alone, or the raw-point test hook).
    fn draw_list(&mut self, ctx: &GpuContext, f: &mut Frame, all: &[LineInstance]) -> bool {
        let n = all.len() as u64;
        self.size_instances(ctx, n);
        for (lo, hi) in self.batches(ctx, n) {
            let part = &all[lo as usize..hi as usize];
            ctx.queue
                .write_buffer(&self.instances.buf, 0, bytemuck::cast_slice(part));
            self.counters.instance_bytes += INSTANCE_BYTES * part.len() as u64;
            let mut enc = ctx.device.create_command_encoder(&Default::default());
            self.draw_pass(ctx, &mut enc, f, Draw::Direct(part.len() as u32));
            ctx.queue.submit([enc.finish()]);
        }
        true
    }

    /// The column ranges of `line`, cached by (chunk, series, window, columns, DPR) (A.15.1).
    pub(super) fn ranges_for(&mut self, line: &LineRef, dpr: f32) -> RangesKey {
        let key = RangesKey {
            chunk: line.chunk.id,
            series: (line.series.start, line.series.end),
            window: (line.window.0.to_bits(), line.window.1.to_bits()),
            n: line.n,
            dpr: dpr.to_bits(),
        };
        if self.ranges.select(key, line, self.fill_frame) {
            self.counters.ranges_builds += 1;
        }
        key
    }

    fn resident_slot(&mut self, chunk: &Chunk, enc: Encoding) -> usize {
        match self
            .resident
            .iter()
            .position(|r| r.chunk == chunk.id && r.enc == enc)
        {
            Some(i) => i,
            None => {
                let len = chunk.values.len() as u64;
                self.resident.push(Resident {
                    chunk: chunk.id,
                    enc,
                    len,
                    gpu: None,
                    cpu: None,
                });
                self.resident.len() - 1
            }
        }
    }

    /// The GPU values buffer of (chunk, encoding), encoded through the 16 MiB slab (L2).
    /// Stops at the first failed wait: the incomplete buffer is dropped, never cached, and the
    /// error ends the frame.
    pub(super) fn resident_gpu(
        &mut self,
        ctx: &GpuContext,
        chunk: &Chunk,
        enc: Encoding,
    ) -> Result<usize, dash_gpu::GpuError> {
        let i = self.resident_slot(chunk, enc);
        if self.resident[i].gpu.is_none() {
            let usage = wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST;
            let bytes = 4 * chunk.values.len() as u64;
            let buf = create(ctx, "values", usage, bytes, &mut self.counters);
            self.staging.reserve(STAGING_WORDS.min(chunk.values.len()));
            // Queued uploads stay outstanding until a submission completes.
            let mut outstanding = 0u64;
            for (k, slice) in chunk.values.chunks(STAGING_WORDS).enumerate() {
                self.staging.clear();
                self.staging.extend(slice.iter().map(|v| enc.encode(*v)));
                let bytes: &[u8] = bytemuck::cast_slice(&self.staging);
                ctx.queue
                    .write_buffer(&buf, (k * STAGING_WORDS * 4) as u64, bytes);
                let max = &mut self.counters.staging_bytes_max;
                *max = (*max).max(bytes.len() as u64);
                outstanding += bytes.len() as u64;
                let peak = &mut self.counters.staging_outstanding_max;
                *peak = (*peak).max(outstanding);
                // L2: flush this slice and wait for it, so one slice is queued at a time
                // (Block). `Defer` never waits: `write_buffer` has copied the slice already.
                ctx.queue.submit([]);
                self.counters.value_slices_submitted += 1;
                if self.opts.sync == Sync::Defer {
                    outstanding = 0;
                    continue;
                }
                if let Err(e) = ctx.wait() {
                    if self.resident[i].cpu.is_none() {
                        self.resident.remove(i);
                    }
                    return Err(e);
                }
                outstanding = 0;
            }
            self.counters.value_encodes += 1;
            self.resident[i].gpu = Some(buf);
        }
        Ok(i)
    }

    /// The CPU slab of (chunk, encoding): the decimation input of the CPU path.
    fn resident_cpu(&mut self, chunk: &Chunk, enc: Encoding) -> usize {
        let i = self.resident_slot(chunk, enc);
        if self.resident[i].cpu.is_none() {
            self.resident[i].cpu = Some(chunk.values.iter().map(|v| enc.encode(*v)).collect());
            self.counters.value_encodes += 1;
        }
        i
    }

    /// #410 r3: `guides` from a resident buffer, uploaded only when they change, drawn under the
    /// view written last.
    pub(super) fn draw_guides_resident(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        guides: &[LineInstance],
    ) {
        if self
            .guide_cache
            .as_ref()
            .is_none_or(|(g, _)| g.as_slice() != guides)
        {
            let usage = wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST;
            let bytes = INSTANCE_BYTES * guides.len() as u64;
            let buf = create(ctx, "guides", usage, bytes, &mut self.counters);
            ctx.queue
                .write_buffer(&buf, 0, bytemuck::cast_slice(guides));
            self.counters.instance_bytes += bytes;
            self.guide_cache = Some((guides.to_vec(), buf));
        }
        f.guides_resident = true;
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        self.draw_pass(ctx, &mut enc, f, Draw::Direct(guides.len() as u32));
        ctx.queue.submit([enc.finish()]);
        f.guides_resident = false;
    }

    /// `resident_cpu`'s slot.
    pub(super) fn resident_cpu_index(&mut self, chunk: &Chunk, enc: Encoding) -> usize {
        self.resident_cpu(chunk, enc)
    }

    /// The CPU slab of resident slot `i` (a copy).
    pub(super) fn resident_bits(&self, i: usize) -> Option<Vec<u32>> {
        self.resident.get(i).and_then(|r| r.cpu.clone())
    }

    /// The column ranges of the item being drawn (a copy).
    pub(super) fn ranges_now(&self) -> Option<ColumnRanges> {
        self.ranges.now().map(|c| c.ranges.clone())
    }

    /// #410: a dashed item from its resident geometry (its guides first, then its capsules in
    /// path order): the GPU scan of its screen phases, then its passes, in batches of the
    /// resident instances (no upload once built). None
    /// when its geometry cannot be built: the caller draws it solid.
    fn draw_line_dashed(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        line: &LineRef,
        guides: &[LineInstance],
        key: RangesKey,
    ) -> Option<bool> {
        let frame = self.fill_frame;
        let g = self.dash_geom(ctx, line, guides, key, frame)?;
        let complete = true;
        f.dash_base = 0;
        self.write_view(
            ctx,
            f,
            line.plot,
            line.axis,
            &Pass::all(line.width_css),
            line.paint(),
        );
        self.dash_scan(ctx, g);
        let count = u64::from(self.dash_geoms[g].count);
        let max = self.max_instances(ctx);
        self.phase_current = Some(g);
        f.dash_geom = Some(g);
        for p in super::passes::plan(line, f) {
            if p.kind == super::passes::PassKind::A3 {
                self.run_pass(ctx, f, line, &p, Draw::Direct(0), None, |_| {});
                continue;
            }
            let mut lo = 0;
            while lo < count {
                let hi = (lo + max).min(count);
                f.dash_base = lo as u32;
                self.run_pass(
                    ctx,
                    f,
                    line,
                    &p,
                    Draw::Direct((hi - lo) as u32),
                    None,
                    |_| {},
                );
                lo = hi;
            }
        }
        f.dash_base = 0;
        f.dash_geom = None;
        self.phase_current = None;
        self.total = Some(count);
        Some(complete)
    }

    pub(super) fn draw_line(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        line: &LineRef,
        guides: &[LineInstance],
    ) -> bool {
        let key = self.ranges_for(line, f.list.dpr);
        if line.dash.is_some()
            && let Some(ok) = self.draw_line_dashed(ctx, f, line, guides, key)
        {
            return ok;
        }
        match self.compute.take() {
            Some(mut c) if !line.far && line.dash.is_none() => {
                let ok = self.draw_line_gpu(ctx, f, line, guides, key, &mut c);
                self.compute = Some(c);
                ok
            }
            c => {
                self.compute = c;
                self.draw_line_cpu(ctx, f, line, guides)
            }
        }
    }

    /// T2 and far items: `dash-scales::decimate` per batch, then `write_buffer` and one draw.
    fn draw_line_cpu(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        line: &LineRef,
        guides: &[LineInstance],
    ) -> bool {
        let i = self.resident_cpu(line.chunk, line.encoding);
        // Taken out of `self` while the batches draw, and put back below.
        let Some(cache) = self.ranges.take() else {
            return false;
        };
        let Some(bits) = self.resident[i].cpu.take() else {
            self.ranges.put_back(cache);
            return false;
        };
        let ok = self.draw_cpu_batches(ctx, f, line, guides, &bits, &cache.ranges);
        self.resident[i].cpu = Some(bits);
        self.ranges.put_back(cache);
        ok
    }

    /// Test hook: the decimation buffers of the last Line item, read back (tier parity).
    pub fn read_decimation(&self, ctx: &GpuContext) -> Option<Decimated> {
        match self.last.as_ref()? {
            LastLine::Cpu(d) => Some(d.clone()),
            LastLine::Gpu {
                series,
                n,
                total,
                all,
            } => {
                let c = self.compute.as_ref()?;
                let read = |b: &wgpu::Buffer, bytes: u64| ctx.read_buffer(b, 0, bytes).ok();
                let cells = u64::from(*series) * u64::from(*n);
                let cols: Vec<ColOut> =
                    bytemuck::pod_collect_to_vec(&read(&c.cols.buf, COL_BYTES * cells)?);
                let counts: Vec<u32> =
                    bytemuck::pod_collect_to_vec(&read(&c.counts.buf, 4 * u64::from(*series))?);
                let starts: Vec<u32> =
                    bytemuck::pod_collect_to_vec(&read(&c.starts.buf, 4 * u64::from(*series))?);
                let shown = (*all).min(self.instances.buf.size() / INSTANCE_BYTES);
                let inst = read(&self.instances.buf, INSTANCE_BYTES * shown)?;
                let instances: Vec<LineInstance> = bytemuck::pod_collect_to_vec(&inst);
                Some(Decimated {
                    cols,
                    counts,
                    starts,
                    total: *total,
                    instances,
                })
            }
        }
    }

    /// Test hook: the column ranges of the last Line item (read back from the GPU on T1).
    pub fn debug_ranges(&self, ctx: &GpuContext) -> Option<ColumnRanges> {
        let cache = self.ranges.now()?;
        let Some(LastLine::Gpu { .. }) = self.last else {
            return Some(cache.ranges.clone());
        };
        let words = cache.ranges.words().len() as u64;
        let bytes = ctx.read_buffer(cache.gpu()?, 0, 4 * words).ok()?;
        let table: Vec<u32> = bytemuck::pod_collect_to_vec(&bytes);
        Some(match cache.ranges {
            ColumnRanges::Grid(_) => ColumnRanges::Grid(table),
            ColumnRanges::PerSeries { n, .. } => ColumnRanges::PerSeries { n, table },
        })
    }

    /// The decimated instance total of the last line item (guides excluded), once known: read
    /// back on T1 (`Block` at once, `Defer` after `poll`), computed on the CPU path.
    pub fn last_total(&self) -> Option<u64> {
        self.total
    }

    /// Draw calls issued by the last render (1 unless batched, §4.2).
    pub fn last_draws(&self) -> u32 {
        self.draws
    }

    /// Test hook: the GPU error that ended the last render early (the frame was not drawn).
    pub fn last_error(&self) -> Option<&dash_gpu::GpuError> {
        self.error.as_ref()
    }

    /// Test hook (#410 part 2): per 3D marks run of the geometry drawn last, how many instance
    /// buffers it spans.
    pub fn debug_marks_runs(&self) -> Vec<usize> {
        self.marks3d
            .last()
            .map(super::marks3d::MarksGeom::run_buffers)
            .unwrap_or_default()
    }

    pub fn debug_counters(&self) -> DebugCounters {
        self.counters
    }

    /// Resident encoded-value buffers (GPU on T1, CPU on T2): (chunk, encoding, bytes).
    pub fn debug_resident(&self) -> Vec<(ChunkId, Encoding, u64)> {
        self.resident
            .iter()
            .map(|r| {
                let copies = u64::from(r.gpu.is_some()) + u64::from(r.cpu.is_some());
                (r.chunk, r.enc, 4 * r.len * copies)
            })
            .collect()
    }

    /// The target format the pipeline was built for.
    pub fn format(&self) -> wgpu::TextureFormat {
        self.format
    }

    /// The fonts and glyph texture this renderer draws text with (#69 Part 1); None: no text.
    pub fn set_text(&mut self, t: Option<crate::text::TextHandle>) {
        self.text.set_shared(t);
    }

    /// A text run waited for a fallback face: draw the frame again next tick (T02 §9).
    pub fn text_waiting(&self) -> bool {
        self.text.waiting
    }

    /// The runs of the last draw (the test build's `probe-text`).
    pub fn drawn_text(&self) -> &[crate::text::DrawnRun] {
        &self.text.drawn
    }

    /// Instance writes of the text and plane marks so far (`bench:morph-3d`: none during a morph).
    pub fn mark_writes(&self) -> u64 {
        self.text.writes + self.planes.writes
    }
}

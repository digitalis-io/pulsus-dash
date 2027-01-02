//! What a frame draws: pure data, no wgpu (plan #68 §3.10).

use std::sync::Arc;

use dash_scales::encode::Encoding;
use dash_tokens::Rgba8;
use dash_wire::Chunk;

/// One viewport's draw list.
#[derive(Clone, Debug)]
pub struct DrawList {
    pub clear: Rgba8,
    /// CSS px.
    pub css: (f64, f64),
    pub dpr: f32,
    /// Reduced from the camera's f64 `DMat4` (column-major).
    pub view_proj: [[f32; 4]; 4],
    /// Slots 0–7 series, 8 `chart-grid`, 9 `chart-axis` (the baseline), 10 `text-muted` (the 3D
    /// stack's group total, #410: [`MUTED_SLOT`]), 11 `category-other` ([`OTHER_SLOT`]).
    pub palette: [Rgba8; PALETTE_SLOTS],
    /// Plot rect in CSS px; manual axis only.
    pub clip: Option<[f32; 4]>,
    pub items: Vec<MarkItem>,
    /// `Off`: today's flat pipeline in painter's order; `Test`: depth-tested and lit (plan §3.3).
    pub depth: DepthMode,
    /// What a morph changes (plan §3.1): the only per-frame inputs besides `view_proj`.
    pub view: View3d,
}

/// The palette's slots ([`DrawList::palette`]).
pub const PALETTE_SLOTS: usize = 12;

/// The palette slot of `text-muted` (#410; T27 §4.3: the stack's group total in 3D).
pub const MUTED_SLOT: u8 = 10;

/// The palette slot of `category-other`: what the series left out of a stack add up to.
pub const OTHER_SLOT: u8 = 11;

/// The palette slot of a series' colour index ([`dash_tokens::OTHER_COLOUR`] past the eight).
pub fn slot_of(colour_index: u8) -> u8 {
    if colour_index < dash_tokens::OTHER_COLOUR {
        colour_index
    } else {
        OTHER_SLOT
    }
}

/// How a draw list is drawn (#69 Part 1, plan §3.3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DepthMode {
    /// `morph_t = 0`: the flat pipeline in painter's order, today's pixels.
    #[default]
    Off,
    /// `morph_t > 0`: depth-tested (`Depth32Float` on T1, `Depth24Plus` on T2) and lit; opaque
    /// marks first, then translucent ones back to front.
    Test,
}

/// The view inputs of a 3D draw (plan §3.2, §3.3): set per frame, never in an instance.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View3d {
    /// World z of lane 1 at p = 1 (the lane spacing); the shader scales it by `morph_t`.
    pub lane_spacing: f32,
    /// The eased morph progress t (T27-012: z = lane × spacing × t).
    pub morph_t: f32,
    /// The linear progress p: the lane and plane fades.
    pub p: f32,
    /// The plot rect's height in CSS px: world units are plot heights.
    pub plot_h: f32,
    /// The plot rect's left edge in CSS px: where each lane starts (a lane label slides along its
    /// lane no further, owner decision 2026-12-01).
    pub plot_x: f32,
    /// Labels on the plot plane (p < 1) or billboards (p = 1).
    pub billboards: bool,
    /// The back wall's lane (the guides lie on it in 3D).
    pub back_lane: f32,
    /// VL-023's depth cue: `cue[0]·clip.w + cue[1]·clip.z/clip.w + cue[2]` runs 0 (nearest) to 1
    /// (farthest) over the box; `cue[3]` is its strength (dash-scene `Camera::depth_cue`).
    pub cue: [f32; 4],
    /// How much of the oblique waterfall's look applies (dash-scene `Camera::waterfall`): 0 in 2D
    /// and at any pose without the oblique shear, the morph's t on the way to it, 1 there. The
    /// back lanes' contrast and width follow it, so a front pose is the 2D picture (T27-011).
    pub waterfall: f32,
    /// How much of the perspective floor view's look applies (dash-scene `Camera::floor`): its
    /// slight depth fade of the back lanes, which keep their series colours.
    pub floor: f32,
    /// The waterfall's colours (owner decision 2026-11-30): the back lanes' hues across depth,
    /// front, middle and back (their alpha: the lanes' opacity), the comparison lane's warm accent
    /// and the selected lane's.
    pub wf_lane: [Rgba8; 3],
    pub wf_compare: Rgba8,
    pub wf_front: Rgba8,
    /// The scene the 3D view stands in (owner decision 2026-11-30): its backdrop, the lines' glow,
    /// the floor and the labels.
    pub scene: Scene3d,
    /// The hovered lane and how far its emphasis has come in (0..1; owner decision 2026-11-30):
    /// brighter in its own hue, thicker, a stronger glow, the other lanes dimmed. None: no hover.
    pub hover: Option<(u32, f32)>,
}

/// How the lines' halo blends (owner decision 2026-11-30): added on the dark scene, so it glows;
/// laid over the light one, where adding light would not show.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GlowBlend {
    Add,
    Over,
}

/// The 3D scene's look (owner decision 2026-11-30; T27 §4.3). `strength` 0 is the 2D picture.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Scene3d {
    /// How much of the scene applies: 0 in 2D and at a front pose, the look's progress on the way
    /// to the waterfall or the perspective view, 1 there (dash-scene `Camera::scene`).
    pub strength: f32,
    /// The backdrop: the vertical gradient's top and floor, and the vignette (its alpha: the
    /// corners' amount).
    pub top: Rgba8,
    pub floor: Rgba8,
    pub vignette: Rgba8,
    /// The value guides' colour in the scene.
    pub grid: Rgba8,
    /// The axis labels' and ticks' colour in the scene.
    pub label: Rgba8,
    /// The perspective lanes' lift (its alpha: how far each series colour mixes toward it).
    pub lift: Rgba8,
    /// The lines' halo; None: no halo (forced colours).
    pub glow: Option<GlowBlend>,
}

impl Scene3d {
    /// The scene of `theme` at strength 0, with a halo unless `glow` is false.
    pub fn of(theme: dash_tokens::Theme, glow: bool) -> Self {
        use dash_tokens::{ColourRole as R, colour};
        Self {
            strength: 0.0,
            top: colour(theme, R::SceneTop),
            floor: colour(theme, R::SceneFloor),
            vignette: colour(theme, R::SceneVignette),
            grid: colour(theme, R::SceneGrid),
            label: colour(theme, R::SceneLabel),
            lift: colour(theme, R::SceneLift),
            glow: glow.then_some(match theme {
                dash_tokens::Theme::Dark => GlowBlend::Add,
                dash_tokens::Theme::Light => GlowBlend::Over,
            }),
        }
    }
}

impl Default for View3d {
    fn default() -> Self {
        Self {
            lane_spacing: 0.0,
            morph_t: 0.0,
            p: 0.0,
            plot_h: 1.0,
            plot_x: 0.0,
            billboards: false,
            back_lane: 0.0,
            cue: [0.0; 4],
            waterfall: 0.0,
            floor: 0.0,
            wf_lane: waterfall_lanes(dash_tokens::Theme::Dark),
            wf_compare: dash_tokens::colour(
                dash_tokens::Theme::Dark,
                dash_tokens::ColourRole::WaterfallCompare,
            ),
            wf_front: dash_tokens::colour(
                dash_tokens::Theme::Dark,
                dash_tokens::ColourRole::WaterfallSelected,
            ),
            scene: Scene3d::of(dash_tokens::Theme::Dark, true),
            hover: None,
        }
    }
}

/// A Line item's 3D form (#69 Part 1, §3.3, §4.5).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LineDepth {
    /// The lanes the 2D view draws (the first `max_series` in data order), by natural lane (the
    /// plan's order: the left axis's series, a gap, the right axis's): natural lanes below
    /// `fade_from`, and from `fade_right.0` for `fade_right.1` lanes, are drawn from the morph's
    /// start; the others fade in over p ∈ [0.5, 1] (`fade_from` u32::MAX: none fade).
    pub fade_from: u32,
    pub fade_right: (u32, u32),
    /// The value-extruded ribbon one lane deep (a single series while its comparisons load).
    pub ribbon: bool,
    /// The item's alpha (the ribbon → lanes crossfade).
    pub alpha: f32,
    /// The item shows as the view leaves the front pose (the comparison layers: none at the front
    /// pose, where the 3D form is the 2D picture, T27-011).
    pub angular: bool,
    /// The waterfall's front lane (owner direction, #69 Part 1; VIZ-085): drawn bright at full
    /// width; the other lanes thin and lower-contrast. u32::MAX: none (2D, a single series).
    pub front_lane: u32,
    /// The front lane is the user's click-selection (owner decision 2026-11-30): only then is it
    /// drawn as selected (the selected colour, thicker); with nothing selected every lane takes
    /// the look's palette and only the hover emphasises one.
    pub selected: bool,
    /// The front's move (dash-scene `lane_position`): from the order with series `.0` in front to
    /// the one with series `.1`, `.2` of the way; `.2` = 1 when none runs.
    pub front_move: (u32, u32, f32),
    /// The comparison lane (owner decision 2026-11-30): drawn in the warm accent in the
    /// waterfall. u32::MAX: none.
    pub compare_lane: u32,
}

/// The waterfall's back-lane colours of `theme` across depth (front, middle, back): cyan through
/// teal to blue, at `opacity.waterfall-lane`.
pub fn waterfall_lanes(theme: dash_tokens::Theme) -> [Rgba8; 3] {
    use dash_tokens::ColourRole as R;
    let a = (dash_tokens::opacity::WATERFALL_LANE * 255.0).round() as u8;
    [R::WaterfallNear, R::WaterfallMid, R::WaterfallFar].map(|r| {
        let c = dash_tokens::colour(theme, r);
        Rgba8([c.0[0], c.0[1], c.0[2], a])
    })
}

impl Default for LineDepth {
    fn default() -> Self {
        Self {
            fade_from: u32::MAX,
            fade_right: (0, 0),
            ribbon: false,
            alpha: 1.0,
            angular: false,
            front_lane: u32::MAX,
            selected: false,
            front_move: (0, 0, 1.0),
            compare_lane: u32::MAX,
        }
    }
}

/// Text horizontal alignment at its anchor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Centre,
    Right,
}

/// Where the anchor's y is (Canvas 2D's `textBaseline`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Baseline {
    Top,
    Middle,
    Alphabetic,
}

/// The face a run is shaped in (T08: the axis face is the mono one).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FontKind {
    Ui,
    Mono,
}

/// How a run sits in 3D (plan §3.6: plot-plane labels hand over to billboards at p = 1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextAnchor {
    /// On the plane through its anchor (moves with it), a billboard at p = 1.
    Plane,
    /// Always facing the camera at its projected anchor.
    Billboard,
    /// On the right wall (x = plot right): plane-anchored there in 3D (the right Y axis, §4.6).
    Wall,
    /// In its lane's plane along the lane (owner decision 2026-11-30, the lane labels "along
    /// lanes"): upright in the lane's plane in the waterfall, flat on the floor in the perspective
    /// view (by the view's perspective amount), never a billboard. Turned half round when it would
    /// read right to left; hidden when it would be mirrored or smaller than
    /// [`LANE_TEXT_MIN_PX`] on screen.
    Lane,
}

/// The smallest on-screen height, CSS px, of a lane-plane run's em before it is hidden (owner
/// decision 2026-11-30): below it, the lane's name is left to the hover.
pub const LANE_TEXT_MIN_PX: f32 = 7.0;

/// The most a lane-plane run is scaled in its plane so its em reads at its size on screen (the
/// waterfall's lane amplitude and the floor's slant shrink it).
pub const LANE_TEXT_MAX_SCALE: f32 = 3.0;

/// How deep a run lying flat on the perspective floor is laid out against its size, so the floor's
/// slant does not crush it (owner decision 2026-11-30): its depth extent is this many times its
/// height.
pub const FLOOR_TEXT_STRETCH: f32 = 2.5;

/// One M8 text run (#69 Part 1, §4.1): a glyph run only, never markup (T02-019).
#[derive(Clone, Debug, PartialEq)]
pub struct TextRun {
    pub text: String,
    /// The anchor: CSS px of the canvas, and its lane z (lanes).
    pub at: [f32; 2],
    pub lane: f32,
    pub align: Align,
    pub baseline: Baseline,
    pub font: FontKind,
    pub size_px: f32,
    pub colour: Rgba8,
    /// A chip under the run (T02-011): its colour, padding and radius, CSS px.
    pub chip: Option<Chip>,
    pub anchor: TextAnchor,
    /// The run fades in with the overlay planes (p ∈ [0.5, 1]).
    pub fade: bool,
    /// An axis label: it takes the scene's label colour as the scene comes in (owner decision
    /// 2026-11-30).
    pub scene: bool,
}

/// A rounded rect behind a run.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Chip {
    pub colour: Rgba8,
    /// The box, CSS px (x, y, w, h), at the run's lane.
    pub rect: [f32; 4],
    pub radius: f32,
}

/// One world quad of the M2 plane mark (§4.6): `origin + a·u + b·v` for a, b ∈ [0, 1], in
/// (CSS x, CSS y, lanes) — so a morph scales its depth with the lanes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlaneQuad {
    pub origin: [f32; 3],
    pub u: [f32; 3],
    pub v: [f32; 3],
    pub colour: Rgba8,
    /// Alpha × the plane fade (p ∈ [0.5, 1]); false: always at its alpha (the front faces).
    pub fade: bool,
    /// An axis tick: it takes the scene's label colour as the scene comes in (owner decision
    /// 2026-11-30).
    pub scene: bool,
    /// A lit face, or a rule of the threshold net (owner decision 2026-12-01): the segment
    /// `origin`..`origin + u` drawn unlit at a width in screen px, solid or dashed (`v` unused).
    pub rule: PlaneRule,
    /// A front shape of the 2D picture only: alpha × (1 − the plane fade), gone in 3D (the
    /// threshold areas, owner decision 2026-12-01).
    pub fade_out: bool,
}

/// How a [`PlaneQuad`] is drawn (owner decision 2026-12-01).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum PlaneRule {
    /// A face, lit by its facing (VL-023).
    #[default]
    Face,
    /// A rule `width_css` px wide on screen (anti-aliased), solid.
    Solid { width_css: f32 },
    /// A rule `width_css` px wide on screen, dashed: [`RULE_DASH_CSS`] px periods, 40 % drawn.
    Dashed { width_css: f32 },
}

/// The dash period of a dashed [`PlaneRule`], CSS px on screen.
pub const RULE_DASH_CSS: f32 = 6.0;

impl PlaneRule {
    /// The shader's code (`planes.wgsl` `eu.w`, `ev.w`): (−1, 0) a face, (0, w) a solid rule,
    /// (1, w) a dashed one.
    pub fn code(self) -> (f32, f32) {
        match self {
            PlaneRule::Face => (-1.0, 0.0),
            PlaneRule::Solid { width_css } => (0.0, width_css),
            PlaneRule::Dashed { width_css } => (1.0, width_css),
        }
    }
}

/// A mark item. A Line item is much larger than the others (its encoding, depth and colour source
/// grew with T27 and T30); a list holds a few items per frame and never copies them per sample, so
/// it is not boxed.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub enum MarkItem {
    /// One hairline per value tick.
    Guides {
        /// y CSS px, rounded.
        lines: Vec<f32>,
        /// x, y, w, h CSS px.
        plot: [f32; 4],
        /// The plot's bottom baseline, y CSS px: `round(plot.y + plot.h) − 1` (#282 Part 2b).
        baseline: f32,
    },
    /// A line over the series `series` of `chunk`.
    Line {
        chunk: Arc<Chunk>,
        series: std::ops::Range<u32>,
        /// The time window [from, to] in ms (unrounded f64); the renderer derives and caches
        /// the column ranges from it (A.15.1).
        window: (f64, f64),
        /// Columns (whole CSS px of the plot).
        n: u32,
        plot: [f32; 4],
        encoding: Encoding,
        /// (ku, ou) reduced to f32.
        axis: (f32, f32),
        colour_slots: Vec<u8>,
        /// None = lane 0 for all (2D).
        lanes: Option<Vec<u16>>,
        width_css: f32,
        /// The selection's emphasis (plan #68 C2c2 §3.3): None = no series matched, one pass.
        emphasis: Option<Emphasis>,
        /// A.3.3: CPU decimation with f64 segment clipping, on T1 and T2.
        far: bool,
        /// The gradient area under the line's joins (ADR-0036); None = no area.
        area: Option<Area>,
        /// The range morph's reveal: strokes and area only left of a sweep; None = all of it.
        reveal: Option<Reveal>,
        /// The 3D form (#69 Part 1): lane fades, the ribbon and the item's alpha.
        depth: LineDepth,
        /// A `scheme` fill's bands (T27-003) or the threshold bands of colour by (T30-003), top
        /// to bottom: the strokes in each band take its colour and pattern, cut exactly at its
        /// rows. Empty: every stroke in its series colour. 2D only.
        bands: Vec<LineBand>,
        /// Colour by value (T30-002, T30-005): the strokes and the area take the value ramp at
        /// their row. None: the series colours (or `bands`). 2D only.
        ramp: Option<RampRows>,
        /// Colour by in 3D and over the morph (T30-004): both views' sources and the value-space
        /// rows the fragments read. None: the look's colouring (and the 2D build).
        colour_morph: Option<ColourMorph>,
        /// The line style's dash or dots (T27-001) in 3D (#410, T27 §4.3): measured in CSS px on
        /// screen along each series' presented path, continuous across its drawn columns and
        /// restarting at each gap. None: solid. The renderer decimates such an item on the CPU and
        /// derives the path's screen length per draw (no data upload).
        dash: Option<LineDash>,
        /// Per series of the item, the pattern's phase at its first drawn vertex, CSS px: a piece
        /// cut at the window's start keeps the phase its hidden part gives it (measured along the
        /// plot, arithmetically). None: 0 for every series.
        dash_start: Option<Arc<[f32]>>,
        /// The dim layer a 2D hover of one of the items sharing it dims them all in (#565, T27-014:
        /// the plain lines of one axis of a panel with own styles). None: the item alone.
        hover_layer: Option<u8>,
    },
    /// M8 text (#69 Part 1, §4.1): runs in order, over the marks before them, and the label
    /// layer's rules (time ticks, threshold label leaders, CSS px) under them. Both are drawn only
    /// by a renderer with fonts, so a renderer without text draws the 2D picture of before.
    Text {
        runs: Vec<TextRun>,
        shapes: Vec<OverlayShape>,
    },
    /// M2 world planes and slabs (#69 Part 1, §4.6): drawn translucent, back to front.
    Planes { quads: Vec<PlaneQuad> },
    /// The overlay (plan #68 C2b §3.2): crosshair, hover dots and box band, drawn last, unclipped,
    /// in CSS px.
    Overlay { shapes: Vec<OverlayShape> },
    /// A styled fill (T27-003, T27-004; #405): triangles in CSS px, already clipped to the plot,
    /// drawn after the guides that precede it and before the next Line item's strokes. With
    /// `reveal_x_css`, only left of that x (the range morph's sweep).
    Fill {
        /// Shared, immutable: a presented list's copy is a reference count, not a mesh (#410).
        vertices: Arc<[FillVertex]>,
        reveal_x_css: Option<f32>,
        /// Colour by value (T30-004): each fragment takes the ramp's colour at its row and keeps
        /// its vertex alpha. None: the vertex colours.
        ramp: Option<RampRows>,
        /// The fill's 3D form (T27 §4.3, #410); None: the 2D fill. In a depth-tested list the
        /// item is drawn with the next Line item, its ribbons in their lanes' planes; at a flat
        /// list it is the 2D fill.
        lanes: Option<LaneFill>,
    },
    /// The matched lines waiting in a dim layer (`Emphasis::layer`) of the items before it, then the
    /// under passes of the Line items after it, up to the next `Sweep` or the list's end, before
    /// any stroke of theirs (#565, ADR-0090: a panel of several styles draws one Line item per
    /// style, and no area may lie over another's line). In 2D every item's area (ADR-0036), in 3D
    /// every item's depth prepass and ribbon, then after the last item their veils. Without one
    /// each item draws its own under passes with its strokes.
    Sweep,
    /// A line's draw-style shapes (T27-001; #406): its dashes, dots, bars or points, in CSS px,
    /// drawn in item order (after the fills and strokes before it) by the shape pipeline, clipped
    /// to `clip` (the plot, with room over and under it for a line at its edge: x, y, w, h). With `reveal_x_css`, only left of that x. `series` is how
    /// many series it draws in place of a Line item's strokes (0 for points over a line).
    Marks {
        series: u32,
        /// Shared, immutable: a presented list's copy is a reference count (#410).
        shapes: Arc<[OverlayShape]>,
        clip: [f32; 4],
        reveal_x_css: Option<f32>,
        /// The marks' 3D form (T27 §4.3 "bars", "points"; #410); None: the 2D shapes. In a
        /// depth-tested list the item is drawn with the Line item before it, its rects as M11 boxes
        /// and its discs as M4 sprites in their lanes; at a flat list it is the 2D shapes.
        lanes: Option<LaneMarks>,
        /// A board panel's problem pass (T27-009 (c), #526 part B): drawn as any marks, taken away
        /// by a 2D hover emphasis (`dash_scene::emphasise_2d`).
        problem: bool,
    },
}

/// A draw style's marks in 3D (#410; T27 §4.3: "bars: an M11 box per sample at its lane, its 2D
/// base and height", "points: M4 sprites at (t, v, lane)"): the lane of each run of a Marks item's
/// shapes. A rect is a box `MARK_BOX_DEPTH` lanes deep centred on its lane, a disc a sprite of its
/// radius in CSS px on screen at its centre in its lane's plane; both are the 2D shapes in their
/// lanes' planes at the morph's 2D end.
#[derive(Clone, Debug, PartialEq)]
pub struct LaneMarks {
    /// Identifies the geometry and its baked paint (a hash of the runs, shapes and colours): the
    /// renderer keeps its GPU copy while the id is drawn, so a view change uploads nothing.
    pub id: u64,
    /// (lane, shape count) per run, in the shapes' order (the 2D order); a run holds one kind.
    pub runs: Vec<(u16, u32)>,
    /// Per run: its series' own colour (no colour source; the sources' input, T30-004) and, in the
    /// alpha byte, the 2D view's multiplier of its shapes' alpha (a selection's `opacity.dimmed` on
    /// an unmatched series), which the 3D look lifts to 1.
    pub series: Vec<[u8; 4]>,
    /// The marks fade with their Line item (a comparison layer's); false: they keep their own
    /// alpha whichever item they are drawn with.
    pub follow_item: bool,
    /// The Line item it belongs to (its view, depth and alpha), counted among the list's Line
    /// items (#565): the marks are drawn at the Marks item's own place. None: the one before it.
    pub owner: Option<u32>,
}

/// How deep a bar's M11 box is, lanes, centred on its lane (#410): its front face lies half of it
/// before the lane, so a box never reaches the next lane.
pub const MARK_BOX_DEPTH: f32 = 0.6;

/// How far toward the eye an M4 sprite lies from its lane's plane, lanes (#410): over its own
/// lane's stroke from any side, never near the next lane.
pub const MARK_SPRITE_PUSH: f32 = 0.02;

/// The most bands a Line item carries: one more than the thresholds a spec keeps (8).
pub const MAX_LINE_BANDS: usize = 9;

/// A Line item's stroke pattern on screen (#410; T27-001): a dash `on` CSS px drawn and `off`
/// skipped with butt ends, or dots (discs of the stroke's width) every `period` CSS px, from each
/// piece's start.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum LineDash {
    Dash { on_css: f32, off_css: f32 },
    Dot { period_css: f32 },
}

impl LineDash {
    /// The shader's code (`common.wgsl` `View.dash`): (mode, on or period, off, 0); mode 1 a dash,
    /// 2 dots, 0 none.
    pub fn code(dash: Option<Self>) -> [f32; 4] {
        match dash {
            None => [0.0; 4],
            Some(Self::Dash { on_css, off_css }) => [1.0, on_css, off_css, 0.0],
            Some(Self::Dot { period_css }) => [2.0, period_css, 0.0, 0.0],
        }
    }
}

/// One `scheme` band of a Line item's strokes (T27-003): from the band above's bottom row (the
/// first from the top of the view) down to `y1_css`, its strokes in `colour` (None: the series
/// colour). The last band's `y1_css` is past the plot.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LineBand {
    pub y1_css: f32,
    /// A straight-alpha sRGB state colour (its alpha unused: the stroke keeps its own).
    pub colour: Option<[f32; 4]>,
    /// The band's stroke pattern (T30-006, forced colours); `Solid` otherwise.
    pub pattern: BandPattern,
}

/// A threshold band's stroke pattern under forced colours (T30-006): the base solid, watch dashed
/// [8, 4], degraded [4, 4], failing dotted (CSS px along x).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BandPattern {
    #[default]
    Solid,
    Watch,
    Degraded,
    Failing,
}

impl BandPattern {
    /// The shader's code (`common.wgsl` `band_on`).
    pub fn code(self) -> u32 {
        match self {
            Self::Solid => 0,
            Self::Watch => 1,
            Self::Degraded => 2,
            Self::Failing => 3,
        }
    }
}

/// A view's colour source as a Line item draws it (T30-004).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ColourMode {
    /// The series colours (2D) or the look's colouring (3D).
    #[default]
    Series,
    /// The value ramp.
    Ramp,
    /// The threshold bands.
    Bands,
    /// The series colours in the base band, each band's state colour above it (owner decision
    /// 2026-12-01).
    SeriesBands,
}

/// Colour by in 3D and over the morph (T30-004): the 2D view's source, the 3D view's, and the
/// value-space rows (CSS px before `view_proj`) the fragments compare their value with: the bands
/// (each band's state colour, the base in `ok`) and the ramp's rows. The renderer mixes the two
/// views' colours by the morph's progress in linear RGB.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ColourMorph {
    pub d2: ColourMode,
    pub d3: ColourMode,
    pub bands: Vec<LineBand>,
    /// The base band's index in `bands` (below every step): `SeriesBands` keeps the series colour
    /// there.
    pub base_band: Option<usize>,
    pub ramp: Option<RampRows>,
}

/// The value ramp of a Line or Fill item (T30-002, T30-005): the CSS rows of its domain's low
/// (t = 0) and high (t = 1) values, and the LUT row of the theme (`dash_tokens::value_ramp_lut`,
/// 0 dark, 1 light). Rows beyond them clamp.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RampRows {
    pub lo_css: f32,
    pub hi_css: f32,
    pub row: u32,
}

/// A styled fill's 3D form (#410; T27 §4.3): the lane of each run of a Fill item's vertices, and
/// how far each vertex lies below its series' line.
#[derive(Clone, Debug, PartialEq)]
pub struct LaneFill {
    /// Identifies the geometry and its baked paint (a hash of the runs, vertices and colours):
    /// the renderer keeps its GPU copy while the id is drawn, so a view change uploads nothing.
    pub id: u64,
    /// (lane, vertex count) per run, in the 2D fill's order.
    pub runs: Vec<(u16, u32)>,
    /// Per run: its series' own colour (no gradient; the colour sources' input, T30-004) and, in
    /// the alpha byte, the 2D view's multiplier of the fill (a selection's `opacity.dimmed` on an
    /// unmatched series), which the 3D look lifts to 1.
    pub series: Vec<[u8; 4]>,
    /// The fill fades with its Line item (a comparison layer's); false: it keeps its own alpha
    /// whichever item it is drawn with (a single series' fill across the ribbon's crossfade).
    pub follow_item: bool,
    /// The Line item it belongs to, counted among the list's Line items (#565, as
    /// [`LaneMarks::owner`]): the fill is drawn at the Fill item's own place. None: the next one.
    pub owner: Option<u32>,
    /// Per vertex: CSS px from its series' line at its x into the band, either way (0 on the
    /// line; a negative stack's band lies above it). Within the line's own
    /// stroke and halo the fill hides nothing of what lies behind it ([`FILL_OCCLUSION`]), so the
    /// line keeps its edge.
    pub below_css: Arc<[f32]>,
}

/// How much of what lies behind a filled lane its fill hides in the waterfall look (#410; T27
/// §4.3: each waterfall lane hides the lanes behind it): the fill is laid over the scene at this
/// opacity, so the lanes behind show softly through it (`fill3d.wgsl` `FILL_OCCLUDE`).
pub const FILL_OCCLUSION: f32 = 0.65;

/// How far behind its own lane, away from the eye, a 3D fill's occluding pass lies, lanes: its
/// own stroke always stays in front of it from any side (no z-fighting), and every other lane is a
/// whole lane away (`fill3d.wgsl` `FILL_PUSH`).
pub const FILL_DEPTH_PUSH: f32 = 0.04;

/// One vertex of a [`MarkItem::Fill`]: CSS px and a straight-alpha sRGB colour (not linearised,
/// D-BLEND).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FillVertex {
    pub pos: [f32; 2],
    pub colour: [f32; 4],
}

/// How a Line item highlights the matched series (plan #68 C2c2 §3.2; ADR-0025, ADR-0032).
#[derive(Clone, Debug, PartialEq)]
pub struct Emphasis {
    /// Per series of the item: matched by the selection.
    pub matched: Vec<bool>,
    /// The opacity the unmatched series' layer is composited at (`opacity.dimmed`).
    pub dimmed: f32,
    /// The underlay colour (`focus`).
    pub focus: Rgba8,
    /// The underlay is this much wider than the line, CSS px.
    pub underlay_extra_css: f32,
    /// What the emphasis is (#535): a selection (the underlay) or a hover (wider, no underlay).
    pub mode: EmphasisMode,
    /// The Line items of one layer (#565): their unmatched series are dimmed together, composited
    /// once at the first of them, and their matched series are drawn at the next `Sweep`, or after
    /// the list's last item.
    /// None: the item is dimmed on its own.
    pub layer: Option<u8>,
}

/// What a Line item's [`Emphasis`] is (#535).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum EmphasisMode {
    /// The page selection (ADR-0025): the matched series over a `focus` underlay, no area.
    #[default]
    Selection,
    /// A hovered series (owner request 2026-11-30, #535): drawn last at [`HOVER_WIDTH_SCALE`]
    /// times the item's width with no underlay; the others composited at `dimmed`
    /// ([`HOVER_DIMMED`]); the item's area (ADR-0036) kept.
    Hover,
}

/// The opacity of the other series under a 2D hover's emphasis (#535): about 60 %, as the 3D
/// hover dims its other lanes.
pub const HOVER_DIMMED: f32 = 0.6;

/// The hovered series' width against the item's (#535), as the 3D hover's lane.
pub const HOVER_WIDTH_SCALE: f32 = 1.5;

/// A Line item's area (ADR-0036): a vertical gradient between each join and the row `floor_css`,
/// `alpha_top` at the plot's edge farthest from that row to 0 at it, drawn before any stroke of the layer.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    /// `opacity.chart-area` ÷ the series shown (1–4).
    pub alpha_top: f32,
    /// The row it ends at, CSS px (T27-003): zero's, the plot's edge nearest to it, or the plot's
    /// floor under a stack.
    pub floor_css: f32,
}

/// A Line item's reveal (the range morph): the item is drawn only left of `x_css`; with `head`, the
/// strokes brighten over the last [`REVEAL_TRAIL_CSS`] before it (the glowing leading edge).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Reveal {
    /// CSS px of the canvas.
    pub x_css: f32,
    pub head: bool,
}

/// The bright trail behind a reveal's head, CSS px (Canvas 2D's `HEAD_TRAIL`).
pub const REVEAL_TRAIL_CSS: f32 = 28.0;

/// One overlay shape, CSS px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum OverlayShape {
    /// x, y, w, h.
    Rect { css: [f32; 4], colour: Rgba8 },
    Disc {
        centre: [f32; 2],
        r_css: f32,
        colour: Rgba8,
    },
    /// A stroke segment from `a` to `b`, `half_w_css` each side; each end round (a join) or butt
    /// (a dash's own end), as Canvas 2D strokes a dash with butt caps and round joins (#406).
    Segment {
        a: [f32; 2],
        b: [f32; 2],
        half_w_css: f32,
        round: [bool; 2],
        colour: Rgba8,
    },
}

/// ADR-0019's `drawn` event.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawnEvent {
    pub css_width: f64,
    pub css_height: f64,
    pub dpr: f64,
}

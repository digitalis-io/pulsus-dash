//! The input ring's records (plan #68 C2a1 §3.1; T03 §5.4): a 16-byte header `0 u8 kind · 1 u8
//! flags · 2 u16 size · 4 u32 seq · 8 f64 t_ms`, then the payload; little-endian, every size a
//! multiple of 8, so every record and field is aligned. The adapter writes Resize, Camera, Overlay
//! and Select only (until #94 adds the raw input records; Overlay and Select from plan #68 C2b
//! §3.1); a Wrap byte at the end of the ring means "continue at the
//! next multiple of `RING_BYTES`" and may be followed by fewer than 16 bytes.
//!
//! The counters (`off::INPUT_HEAD`, `off::INPUT_TAIL`) are free-running `u32` byte counts: occupied
//! = `head.wrapping_sub(tail)`, the physical offset = `counter & (RING_BYTES − 1)`. Seqs are per
//! frame, from 1, never 0, assigned when a record is published.

/// The header.
pub const HEADER_BYTES: u32 = 16;

/// Record kinds (T03 §5.4; `0x26` is reserved).
pub mod rec {
    /// Continue at the next multiple of `RING_BYTES`.
    pub const WRAP: u8 = 0x00;
    pub const RESIZE: u8 = 0x20;
    pub const CAMERA: u8 = 0x23;
    /// The hover and the box band (plan #68 C2b): a state record, coalesced per frame.
    pub const OVERLAY: u8 = 0x24;
    /// A click (plan #68 C2b): discrete, never coalesced.
    pub const SELECT: u8 = 0x25;
    /// The 3D view (#69 Part 1, ADR-0044): flat, the morph or the orbit; a state record.
    pub const VIEW: u8 = 0x27;
}

pub const RESIZE_BYTES: u32 = 40;
pub const CAMERA_BYTES: u32 = 64;
pub const OVERLAY_BYTES: u32 = 64;
pub const SELECT_BYTES: u32 = 40;
pub const VIEW_BYTES: u32 = 104;

/// Header field offsets.
pub mod header {
    pub const KIND: u32 = 0;
    pub const FLAGS: u32 = 1;
    pub const SIZE: u32 = 2;
    pub const SEQ: u32 = 4;
    pub const T_MS: u32 = 8;
}

/// Resize payload offsets: CSS px and DPR as `f32`, device px as `u32`, then the frame id.
pub mod resize {
    pub const CSS_W: u32 = 16;
    pub const CSS_H: u32 = 20;
    pub const DPR: u32 = 24;
    pub const DEVICE_W: u32 = 28;
    pub const DEVICE_H: u32 = 32;
    pub const FRAME: u32 = 36;
}

/// Camera payload offsets: the frame id, 4 bytes of padding, then `f64`s. NaN value ends = auto;
/// a NaN band = measured.
pub mod camera {
    pub const FRAME: u32 = 16;
    pub const VIEW_LO: u32 = 24;
    pub const VIEW_HI: u32 = 32;
    pub const VALUE_MIN: u32 = 40;
    pub const VALUE_MAX: u32 = 48;
    pub const BAND: u32 = 56;
}

/// Overlay payload offsets: the frame id, `u8` hover (0 none, 1 pointer, 2 key), `u8` box (0, 1),
/// a zero `u16`, `f64` pointer x and y (CSS px), `u32` key index, a zero `u32`, `f64` box ends
/// (CSS px). Fields a mode does not use are 0.
pub mod overlay {
    pub const FRAME: u32 = 16;
    pub const HOVER: u32 = 20;
    pub const BOX: u32 = 21;
    pub const X: u32 = 24;
    pub const Y: u32 = 32;
    pub const KEY: u32 = 40;
    pub const BOX_X0: u32 = 48;
    pub const BOX_X: u32 = 56;
}

/// Select payload offsets: the frame id, a zero `u32`, `f64` x and y (CSS px).
pub mod select {
    pub const FRAME: u32 = 16;
    pub const X: u32 = 24;
    pub const Y: u32 = 32;
}

/// View payload offsets (#69 Part 1, plan §3.2, §3.6): the frame id, `u8` mode (0 flat, 1 morph,
/// 2 orbit), `u8` projection (0 perspective, 1 orthographic), a zero `u16`, then `f64`s: the eased
/// progress t, the linear progress p, yaw and pitch (radians), distance, the target (world x, y,
/// z), the field of view (perspective, radians) or half-height (orthographic), and the box's depth.
pub mod view {
    pub const FRAME: u32 = 16;
    pub const MODE: u32 = 20;
    pub const PROJECTION: u32 = 21;
    pub const T: u32 = 24;
    pub const P: u32 = 32;
    pub const YAW: u32 = 40;
    pub const PITCH: u32 = 48;
    pub const DISTANCE: u32 = 56;
    pub const TARGET_X: u32 = 64;
    pub const TARGET_Y: u32 = 72;
    pub const TARGET_Z: u32 = 80;
    pub const LENS: u32 = 88;
    pub const DEPTH: u32 = 96;
}

/// The `layout.gen.ts` constants of this module, in order.
pub const ALL: [(&str, u32); 48] = [
    ("REC_WRAP", rec::WRAP as u32),
    ("REC_RESIZE", rec::RESIZE as u32),
    ("REC_CAMERA", rec::CAMERA as u32),
    ("REC_OVERLAY", rec::OVERLAY as u32),
    ("REC_SELECT", rec::SELECT as u32),
    ("REC_VIEW", rec::VIEW as u32),
    ("REC_HEADER_BYTES", HEADER_BYTES),
    ("REC_RESIZE_BYTES", RESIZE_BYTES),
    ("REC_CAMERA_BYTES", CAMERA_BYTES),
    ("REC_OVERLAY_BYTES", OVERLAY_BYTES),
    ("REC_SELECT_BYTES", SELECT_BYTES),
    ("REC_VIEW_BYTES", VIEW_BYTES),
    ("RESIZE_CSS_W", resize::CSS_W),
    ("RESIZE_CSS_H", resize::CSS_H),
    ("RESIZE_DPR", resize::DPR),
    ("RESIZE_DEVICE_W", resize::DEVICE_W),
    ("RESIZE_DEVICE_H", resize::DEVICE_H),
    ("RESIZE_FRAME", resize::FRAME),
    ("CAMERA_FRAME", camera::FRAME),
    ("CAMERA_VIEW_LO", camera::VIEW_LO),
    ("CAMERA_VIEW_HI", camera::VIEW_HI),
    ("CAMERA_VALUE_MIN", camera::VALUE_MIN),
    ("CAMERA_VALUE_MAX", camera::VALUE_MAX),
    ("CAMERA_BAND", camera::BAND),
    ("OVERLAY_FRAME", overlay::FRAME),
    ("OVERLAY_HOVER", overlay::HOVER),
    ("OVERLAY_BOX", overlay::BOX),
    ("OVERLAY_X", overlay::X),
    ("OVERLAY_Y", overlay::Y),
    ("OVERLAY_KEY", overlay::KEY),
    ("OVERLAY_BOX_X0", overlay::BOX_X0),
    ("OVERLAY_BOX_X", overlay::BOX_X),
    ("SELECT_FRAME", select::FRAME),
    ("SELECT_X", select::X),
    ("SELECT_Y", select::Y),
    ("VIEW_FRAME", view::FRAME),
    ("VIEW_MODE", view::MODE),
    ("VIEW_PROJECTION", view::PROJECTION),
    ("VIEW_T", view::T),
    ("VIEW_P", view::P),
    ("VIEW_YAW", view::YAW),
    ("VIEW_PITCH", view::PITCH),
    ("VIEW_DISTANCE", view::DISTANCE),
    ("VIEW_TARGET_X", view::TARGET_X),
    ("VIEW_TARGET_Y", view::TARGET_Y),
    ("VIEW_TARGET_Z", view::TARGET_Z),
    ("VIEW_LENS", view::LENS),
    ("VIEW_DEPTH", view::DEPTH),
];

/// `a` is at or after `b` in seq order (the worker side: valid while they are < 2³¹ apart).
pub fn seq_ge(a: u32, b: u32) -> bool {
    (a.wrapping_sub(b) as i32) >= 0
}

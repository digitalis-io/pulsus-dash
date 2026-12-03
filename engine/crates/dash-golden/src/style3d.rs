//! The line style's 3D forms under the GPU (#410; T27 §4.3, T27-001): synthetic scenes for the
//! rendered checks of `golden_style3d.rs` (a dash's open gaps and its period on screen in
//! every look, the fills' nearest-first order from behind and while the front moves, their
//! batching under a small buffer limit, no geometry upload on a view change, a negative stack's
//! occlusion).

use std::sync::Arc;

use dash_gpu::GpuContext;
use dash_marks::line::{Renderer, RendererOptions};
use dash_marks::{DrawList, MarkItem};
use dash_scales::Range64;
use dash_scene::camera::{OrbitCamera, Projection, world_to_css};
use dash_scene::{
    Band, Camera, LineSpec, PlotCamera, PlotRect, Size64, Theme, ViewInputs, Viewport, VisSpec,
    build_frame,
};
use dash_units::Unit;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

use crate::depth::Pose;
use crate::{Image, render_list};

/// The scenes' size, CSS px.
pub const CSS: Size64 = Size64 { w: 800.0, h: 400.0 };
/// The scenes' time window, ms (one sample per ms).
const SPAN: f64 = 600.0;

/// A chunk of `series` (each its times and values) with keys 0, 1, …
pub fn chunk_of(id: u64, series: &[(Vec<f64>, Vec<f64>)]) -> Chunk {
    let mut b = ChunkBuilder::explicit(ChunkId(id));
    for (k, (ts, vs)) in series.iter().enumerate() {
        let meta = SeriesMeta {
            key_hash: k as u64,
            labels: vec![("pod".to_owned(), format!("p{k}"))].into(),
        };
        let _ = b.push_series(meta, Some(ts), vs);
    }
    b.finish()
}

/// `n` samples over the window at `v(k)`.
pub fn samples(n: usize, v: impl Fn(usize) -> f64) -> (Vec<f64>, Vec<f64>) {
    let ts = (0..n).map(|k| (k as f64 + 0.5) * SPAN / n as f64).collect();
    (ts, (0..n).map(v).collect())
}

/// A scene: the chunk under `style` (JSON), the value axis pinned to `y`, at `pose`; with its
/// plot and camera.
pub struct Scene {
    pub viewport: Viewport,
    pub plot: PlotRect,
    pub aspect: f64,
    pub y: Range64,
}

impl Scene {
    pub fn new(chunk: Chunk, style: &str, y: Range64, pose: Pose) -> Result<Self, String> {
        Self::with(chunk, style, y, pose, |_| {})
    }

    /// [`Scene::new`] with the spec edited by `edit` (its colour source, thresholds).
    pub fn with(
        chunk: Chunk,
        style: &str,
        y: Range64,
        pose: Pose,
        edit: impl FnOnce(&mut LineSpec),
    ) -> Result<Self, String> {
        Self::sized(chunk, style, y, pose, CSS, edit)
    }

    /// [`Scene::with`] at `css` CSS px.
    pub fn sized(
        chunk: Chunk,
        style: &str,
        y: Range64,
        pose: Pose,
        css: Size64,
        edit: impl FnOnce(&mut LineSpec),
    ) -> Result<Self, String> {
        let mut spec = LineSpec::new(Unit::None);
        spec.style = serde_json::from_str(style).map_err(|e| e.to_string())?;
        edit(&mut spec);
        let spec = VisSpec::Line(spec);
        let plot_cam = PlotCamera {
            x: Range64 { lo: 0.0, hi: SPAN },
            y: dash_scene::YRange::Manual(y),
        };
        let mut v = Viewport {
            id: 0,
            frame_id: None,
            css,
            dpr: 1.0,
            theme: Theme::Dark,
            camera: Camera::Plot2D(plot_cam),
            spec,
            data: Some(Arc::new(chunk)),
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
        let stage = build_frame(&v).stage.ok_or("no stage")?;
        let a = stage.plot.width / stage.plot.height;
        v.camera = camera(plot_cam, a, stage.box_depth, pose);
        if pose == Pose::Flat {
            v.view.p = 0.0;
        }
        Ok(Self {
            viewport: v,
            plot: stage.plot,
            aspect: a,
            y,
        })
    }

    /// The scene's draw list.
    pub fn list(&self) -> DrawList {
        build_frame(&self.viewport).list
    }

    /// CSS px of time `t`, value `v` on lane `lane` (its presented z: `spacing` per lane).
    pub fn at(&self, list: &DrawList, t: f64, v: f64, lane: f64) -> Option<[f64; 2]> {
        let world = glam::DVec3::new(
            t / SPAN * self.aspect,
            (v - self.y.lo) / (self.y.hi - self.y.lo),
            lane * f64::from(list.view.lane_spacing) * f64::from(list.view.morph_t),
        );
        world_to_css(&self.viewport.camera, self.viewport.css, &self.plot, world)
            .map(|p| [p.x, p.y])
    }
}

/// The camera of `pose` (as `depth::viewport_with`); `Pose::Yaw` orbits the default pose.
pub fn camera(plot: PlotCamera, a: f64, depth: f64, pose: Pose) -> Camera {
    let mut o = OrbitCamera::default_pose(plot, a, depth);
    match pose {
        Pose::Flat => Camera::Plot2D(plot),
        Pose::FrontOrtho => {
            o.yaw = 0.0;
            o.pitch = 0.0;
            o.target = glam::DVec3::new(a / 2.0, 0.5, 0.0);
            o.projection = Projection::Orthographic { half_height: 0.5 };
            Camera::Orbit3D(o)
        }
        Pose::Default => Camera::Orbit3D(OrbitCamera::oblique_pose(plot, a, depth)),
        Pose::Yaw(deg) => {
            o.yaw = deg.to_radians();
            Camera::Orbit3D(o)
        }
        Pose::Floor => Camera::Orbit3D(OrbitCamera::floor_pose(plot, a, depth)),
        Pose::FloorNear => {
            let mut f = OrbitCamera::floor_pose(plot, a, depth);
            f.distance *= 0.6;
            Camera::Orbit3D(f)
        }
    }
}

/// `list` keeping only its Line and Fill items, lane `k`'s stroke in `palette[k]`, `width` CSS px;
/// with `scene` false no scene (the dash checks read plain colours; the fills' look needs it).
pub fn plain(list: &mut DrawList, palette: &[[u8; 4]], width: f32, scene: bool) {
    for (k, c) in palette.iter().enumerate() {
        list.palette[k] = dash_tokens::Rgba8(*c);
    }
    if !scene {
        list.view.scene.strength = 0.0;
    }
    list.items
        .retain(|i| matches!(i, MarkItem::Line { .. } | MarkItem::Fill { .. }));
    for i in &mut list.items {
        if let MarkItem::Line {
            width_css,
            colour_slots,
            ..
        } = i
        {
            *width_css = width;
            *colour_slots = (0..palette.len() as u8).collect();
        }
    }
}

/// Renders `list` on a new renderer with `opts` (written to `$DUMP_DIR/<name>.png` when set, to
/// look at).
pub fn render_with(ctx: &GpuContext, list: &DrawList, opts: RendererOptions) -> (Image, Renderer) {
    let mut r = Renderer::new(ctx, wgpu::TextureFormat::Rgba8Unorm, opts);
    let img = render_list(ctx, &mut r, list);
    (img, r)
}

/// Writes `img` to `$DUMP_DIR/<name>.png` when `DUMP_DIR` is set (a preview, not a check).
pub fn dump(img: &Image, name: &str) {
    if let Ok(dir) = std::env::var("DUMP_DIR") {
        let name: String = name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let _ = img.write_png(&std::path::Path::new(&dir).join(format!("{name}.png")));
    }
}

/// The luma of pixel (x, y).
pub fn luma(img: &Image, p: [f64; 2]) -> f64 {
    let (x, y) = (p[0].round() as u32, p[1].round() as u32);
    if x >= img.w || y >= img.h {
        return 0.0;
    }
    let i = ((y * img.w + x) * 4) as usize;
    let [r, g, b] = [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]].map(f64::from);
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

/// The pixel's rgb.
pub fn rgb(img: &Image, p: [f64; 2]) -> [u8; 3] {
    let (x, y) = (p[0].round() as u32, p[1].round() as u32);
    let i = ((y.min(img.h - 1) * img.w + x.min(img.w - 1)) * 4) as usize;
    [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]]
}

/// The brightest luma across the stroke (±1 px) every 0.25 px along `a`→`b`.
pub fn profile_along(img: &Image, a: [f64; 2], b: [f64; 2]) -> Vec<f64> {
    let len = ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2)).sqrt();
    let steps = (len * 4.0) as usize;
    let n = [(a[1] - b[1]) / len.max(1e-9), (b[0] - a[0]) / len.max(1e-9)];
    (0..=steps)
        .map(|k| {
            let f = k as f64 / steps.max(1) as f64;
            let c = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
            [-1.0, -0.5, 0.0, 0.5, 1.0]
                .iter()
                .map(|o| luma(img, [c[0] + n[0] * o, c[1] + n[1] * o]))
                .fold(0.0f64, f64::max)
        })
        .collect()
}

/// The pattern's period along a profile (`profile_along`), CSS px: the shortest lag (2–60 px)
/// whose autocorrelation is within 80 % of the best, so neither the rasteriser's speckle nor a
/// harmonic counts; NaN for a flat profile.
pub fn period_of(profile: &[f64]) -> f64 {
    let n = profile.len();
    let mean = profile.iter().sum::<f64>() / n.max(1) as f64;
    let d: Vec<f64> = profile.iter().map(|v| v - mean).collect();
    let r = |lag: usize| -> f64 {
        (0..n.saturating_sub(lag))
            .map(|i| d[i] * d[i + lag])
            .sum::<f64>()
            / n.saturating_sub(lag).max(1) as f64
    };
    let lags: Vec<(usize, f64)> = (8..=240.min(n / 2)).map(|l| (l, r(l))).collect();
    let best = lags.iter().map(|x| x.1).fold(f64::MIN, f64::max);
    if best.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
        return f64::NAN;
    }
    // The first local maximum within 80 % of the best.
    for w in lags.windows(3) {
        if w[1].1 >= 0.8 * best && w[1].1 >= w[0].1 && w[1].1 >= w[2].1 {
            return w[1].0 as f64 / 4.0;
        }
    }
    f64::NAN
}

/// The 5th and 95th percentiles of a profile.
pub fn levels(profile: &[f64]) -> (f64, f64) {
    let mut all = profile.to_vec();
    all.sort_by(f64::total_cmp);
    if all.is_empty() {
        return (0.0, 0.0);
    }
    (all[all.len() / 20], all[all.len() * 19 / 20])
}

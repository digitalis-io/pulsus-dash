//! The scenes of boxes (ADR-0100): `engine/fixtures/boxes.json`, written from the client's
//! `dev/boxScenes.ts`, in a pose on a tier.

use std::path::Path;

use dash_gpu::{GpuContext, HeadlessTarget};
use dash_marks::boxes::{BoxAt, BoxData, BoxDraw, BoxPipelines, BoxRenderer};
use dash_scene::boxes::{BoxArrays, BoxCamera, BoxFit, BoxSpec, BoxView, draw_of, floors_of};
use dash_scene::{Size64, Theme};

use crate::Image;

/// The scenes of the fixture.
pub const BOX_SCENES: [&str; 2] = ["map", "landscape"];
/// The size of their goldens, CSS px.
pub const BOX_CSS: Size64 = Size64 {
    w: 1120.0,
    h: 620.0,
};

/// How a golden looks at a scene: its file's word and how far it stands.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum BoxPose {
    Plan,
    /// Half way up.
    Turn,
    Stand,
    /// Orbited, nearer and moved.
    Near,
}

impl BoxPose {
    pub const ALL: [BoxPose; 4] = [Self::Plan, Self::Turn, Self::Stand, Self::Near];

    pub fn name(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Turn => "turn",
            Self::Stand => "stand",
            Self::Near => "near",
        }
    }

    pub fn view(self, spec: &BoxSpec) -> BoxView {
        match self {
            Self::Plan => BoxView::home(spec, 0.0),
            Self::Turn => BoxView::home(spec, 0.5),
            Self::Stand => BoxView::home(spec, 1.0),
            Self::Near => BoxView {
                yaw: 0.6,
                pitch: 0.7,
                distance: 0.55,
                target: [0.05, 0.0, 0.04],
                ..BoxView::home(spec, 1.0)
            },
        }
    }
}

/// A scene fitted to a canvas.
#[derive(Clone, Debug)]
pub struct BoxPage {
    pub spec: BoxSpec,
    pub data: BoxData,
    pub floors: Vec<BoxAt>,
    pub fit: BoxFit,
    pub theme: Theme,
}

impl BoxPage {
    /// Scene `id` of the fixture.
    pub fn load(id: &str, theme: Theme, css: Size64) -> Result<Self, String> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/boxes.json");
        let text = std::fs::read_to_string(&path).map_err(|e| format!("boxes.json: {e}"))?;
        let rows: Vec<serde_json::Value> =
            serde_json::from_str(&text).map_err(|e| format!("boxes.json: {e}"))?;
        let word = match theme {
            Theme::Dark => "dark",
            Theme::Light => "light",
        };
        let row = rows
            .iter()
            .find(|r| r["id"] == id && r["theme"] == word)
            .ok_or_else(|| format!("boxes.json has no {id} {word}"))?;
        let nums = |k: &str| -> Vec<f64> {
            row["frame"][k]
                .as_array()
                .map(|a| a.iter().filter_map(serde_json::Value::as_f64).collect())
                .unwrap_or_default()
        };
        let f32s = |k: &str| -> Vec<f32> { nums(k).iter().map(|v| *v as f32).collect() };
        let u32s = |k: &str| -> Vec<u32> { nums(k).iter().map(|v| *v as u32).collect() };
        let bright: Vec<u8> = nums("bright").iter().map(|v| *v as u8).collect();
        let data = BoxArrays {
            plan: &f32s("box"),
            stand: &f32s("stand"),
            colour: &u32s("colour"),
            id: &u32s("id"),
            bright: &bright,
            ribbon: &f32s("ribbon"),
            ribbon_stand: &f32s("ribbonStand"),
            ribbon_of: &u32s("ribbonOf"),
            ribbon_px: &f32s("ribbonPx"),
            ribbon_colour: &u32s("ribbonColour"),
            ribbon_speed: &f32s("ribbonSpeed"),
        }
        .read(1)
        .map_err(|e| format!("{id}: {e}"))?;
        let spec =
            BoxSpec::from_json(&row["spec"].to_string()).map_err(|e| format!("{id}: {e}"))?;
        Self::new(spec, data, theme, css).ok_or_else(|| format!("{id}: no size"))
    }

    pub fn new(spec: BoxSpec, data: BoxData, theme: Theme, css: Size64) -> Option<Self> {
        let floors = floors_of(&spec, &data);
        let fit = BoxFit::new(&spec, &data, &floors, css)?;
        Some(Self {
            spec,
            data,
            floors,
            fit,
            theme,
        })
    }

    pub fn camera(&self, view: &BoxView) -> BoxCamera {
        BoxCamera::new(&self.fit, view)
    }

    pub fn draw(&self, view: &BoxView, dpr: f32, seconds: f64, hot: Option<u32>) -> BoxDraw {
        draw_of(
            &self.spec,
            &self.fit,
            &self.camera(view),
            &self.floors,
            self.theme,
            dpr,
            seconds,
            hot,
        )
    }
}

/// `draw` on a renderer of its own.
pub fn render_boxes(ctx: &GpuContext, data: &BoxData, draw: &BoxDraw) -> Image {
    let p = BoxPipelines::new(ctx, wgpu::TextureFormat::Rgba8Unorm);
    render_boxes_with(ctx, &mut BoxRenderer::new(ctx, &p), data, draw)
}

pub fn render_boxes_with(
    ctx: &GpuContext,
    r: &mut BoxRenderer,
    data: &BoxData,
    draw: &BoxDraw,
) -> Image {
    let (w, h) = crate::device_size(draw.css, draw.dpr);
    let mut t = HeadlessTarget::new(ctx, w, h);
    r.render(ctx, data, draw, &mut t);
    Image {
        w,
        h,
        rgba: t.read(ctx),
    }
}

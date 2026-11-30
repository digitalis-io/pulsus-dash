//! The latin atlas files (`client/src/assets/msdf/latin/<face>.json` and its PNG pages), written
//! by `cargo xtask gen-msdf` (#69 Part 1, plan §4.1).

/// The atlas's font: its file in `client/src/assets/fonts/` and its SHA-384 (base64, as the asset
/// manifest has it, ADR-0016).
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct AtlasSource {
    pub file: String,
    pub sha384: String,
}

/// One page: its PNG file (beside the JSON) and size.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct AtlasPage {
    pub file: String,
    pub w: u32,
    pub h: u32,
}

/// One glyph: `[id, page, x, y, w, h, left, bottom, right, top]` (texels, then em).
pub type AtlasGlyph = (u16, u32, u32, u32, u32, u32, f32, f32, f32, f32);

/// An atlas JSON.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct AtlasFile {
    pub version: u32,
    pub source: AtlasSource,
    /// Texels per em and the distance range, texels.
    pub em: f64,
    pub range: f64,
    pub pages: Vec<AtlasPage>,
    pub glyphs: Vec<AtlasGlyph>,
}

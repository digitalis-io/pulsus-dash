//! M8 text (#69 Part 1, plan §4.1): the latin MSDF atlases of the two UI faces, shaping and
//! measuring with rustybuzz, the Noto fallback chain with glyph pages generated at run time (fdsm),
//! and the last-resort box. One Rust path in the browser and natively; no 2D context anywhere.

pub mod sanitise;

pub use sanitise::sanitise;

/// The face of a shaped cluster (`probe-text`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Face {
    Inter,
    JetBrainsMono,
    NotoSans,
    NotoSymbols2,
    NotoCjk,
    NotoArabic,
    NotoHebrew,
    NotoDevanagari,
    NotoThai,
    /// The last-resort box holding the code point's hex value.
    LastResort,
}

/// Which UI face a run asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Family {
    Ui,
    Mono,
}

/// What can go wrong loading text resources.
#[derive(Debug, thiserror::Error)]
pub enum TextError {
    #[error("atlas: {0}")]
    Atlas(String),
    #[error("face: {0}")]
    Face(String),
    #[error("woff2: {0}")]
    Woff2(String),
}

/// One glyph of a shaped run, CSS px from the run's origin (baseline, pen start).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Glyph {
    pub face: Face,
    pub id: u16,
    pub x: f32,
    pub y: f32,
    /// The code point of a last-resort box.
    pub cp: u32,
}

/// A shaped run.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shaped {
    pub glyphs: Vec<Glyph>,
    /// CSS px.
    pub advance: f32,
    /// Per cluster, in order: its byte range and face.
    pub clusters: Vec<(std::ops::Range<usize>, Face)>,
    /// A fallback face this run needs is not loaded yet: draw it next frame.
    pub waiting: bool,
}

/// The loaded faces, atlases and runtime pages.
#[derive(Debug, Default)]
pub struct Fonts {}

impl Fonts {
    pub fn new() -> Self {
        Self::default()
    }

    /// Shapes `text` in `family` at `size_px`.
    pub fn shape(&mut self, text: &str, family: Family, size_px: f32) -> Shaped {
        let _ = (text, family, size_px);
        Shaped::default()
    }

    /// The run's advance, CSS px.
    pub fn measure(&mut self, text: &str, family: Family, size_px: f32) -> f32 {
        self.shape(text, family, size_px).advance
    }
}

/// The repository's text resources, read from disk (native: goldens and tests).
#[cfg(not(target_arch = "wasm32"))]
pub mod native {
    use super::{Fonts, TextError};

    /// The latin atlases and every fallback face under `client/` of `repo`.
    pub fn load(repo: &std::path::Path) -> Result<Fonts, TextError> {
        let _ = repo;
        Ok(Fonts::new())
    }
}

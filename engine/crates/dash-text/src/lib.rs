//! M8 text (#69 Part 1, plan §4.1): the latin MSDF atlases of the two UI faces, shaping and
//! measuring with rustybuzz (no cosmic-text), the Noto fallback chain with glyph pages generated at
//! run time (fdsm), and the last-resort box. One Rust path in the browser and natively; no 2D
//! context anywhere.
//!
//! The faces are the very fonts the DOM uses (`client/src/assets/fonts/*.woff2`, decoded with the
//! `woff2` crate), so shaping, advances and outlines are the DOM's; the atlas holds the common
//! glyphs' fields, and any other glyph of a loaded face is generated into one of four runtime pages
//! (1024², least recently used page evicted, never one the current frame drew from).

pub mod atlas;
pub mod msdf;
pub mod pages;
pub mod sanitise;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use rustybuzz::ttf_parser;

pub use atlas::{AtlasFile, AtlasSource};
pub use pages::{PAGE_PX, RUNTIME_PAGES, Slot, Upload};
pub use sanitise::sanitise;

/// The face of a shaped cluster (`probe-text`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Face {
    Inter,
    JetBrainsMono,
    NotoSans,
    NotoSymbols2,
    NotoMath,
    NotoCjk,
    NotoArabic,
    NotoHebrew,
    NotoDevanagari,
    NotoThai,
    /// The last-resort box holding the code point's hex value.
    LastResort,
}

impl Face {
    /// The name `probe-text` reports.
    pub fn name(self) -> &'static str {
        match self {
            Face::Inter => "Inter",
            Face::JetBrainsMono => "JetBrains Mono",
            Face::NotoSans => "Noto Sans",
            Face::NotoSymbols2 => "Noto Sans Symbols 2",
            Face::NotoMath => "Noto Sans Math",
            Face::NotoCjk => "Noto Sans CJK",
            Face::NotoArabic => "Noto Sans Arabic",
            Face::NotoHebrew => "Noto Sans Hebrew",
            Face::NotoDevanagari => "Noto Sans Devanagari",
            Face::NotoThai => "Noto Sans Thai",
            Face::LastResort => "last-resort",
        }
    }

    /// The fallback faces (plan §4.1): Noto Sans, Symbols 2, Math (so `∞`, `≤` and the arrows are
    /// glyphs, not boxes), then the per-script faces.
    pub const FALLBACK: [Face; 8] = [
        Face::NotoSans,
        Face::NotoSymbols2,
        Face::NotoMath,
        Face::NotoCjk,
        Face::NotoArabic,
        Face::NotoHebrew,
        Face::NotoDevanagari,
        Face::NotoThai,
    ];

    /// The face's font file: the UI faces in `client/src/assets/fonts/`, the fallback faces in
    /// its `fallback/`.
    pub fn file(self) -> Option<&'static str> {
        Some(match self {
            Face::Inter => "inter-latin-wght-normal.woff2",
            Face::JetBrainsMono => "jetbrains-mono-latin-wght-normal.woff2",
            Face::NotoSans => "noto-sans.woff2",
            Face::NotoSymbols2 => "noto-sans-symbols-2.woff2",
            Face::NotoMath => "noto-sans-math.woff2",
            Face::NotoCjk => "noto-sans-cjk.woff2",
            Face::NotoArabic => "noto-sans-arabic.woff2",
            Face::NotoHebrew => "noto-sans-hebrew.woff2",
            Face::NotoDevanagari => "noto-sans-devanagari.woff2",
            Face::NotoThai => "noto-sans-thai.woff2",
            Face::LastResort => return None,
        })
    }

    /// The face of a file name (`file`'s inverse).
    pub fn of_file(name: &str) -> Option<Face> {
        [Face::Inter, Face::JetBrainsMono]
            .into_iter()
            .chain(Face::FALLBACK)
            .find(|f| f.file() == Some(name))
    }

    /// The script face for code point `c` (CJK, Arabic, Hebrew, Devanagari, Thai), if any.
    fn script_of(c: u32) -> Option<Face> {
        Some(match c {
            0x2E80..=0x30FF | 0x3190..=0x31FF | 0x3400..=0x4DBF => Face::NotoCjk,
            0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF => Face::NotoCjk,
            0x0600..=0x06FF | 0x0750..=0x077F | 0x08A0..=0x08FF => Face::NotoArabic,
            0xFB50..=0xFDFF | 0xFE70..=0xFEFF => Face::NotoArabic,
            0x0590..=0x05FF | 0xFB1D..=0xFB4F => Face::NotoHebrew,
            0x0900..=0x097F | 0xA8E0..=0xA8FF => Face::NotoDevanagari,
            0x0E00..=0x0E7F => Face::NotoThai,
            _ => return None,
        })
    }
}

/// Which UI face a run asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Family {
    Ui,
    Mono,
}

impl Family {
    pub fn face(self) -> Face {
        match self {
            Family::Ui => Face::Inter,
            Family::Mono => Face::JetBrainsMono,
        }
    }
}

/// What can go wrong loading text resources.
#[derive(Debug, thiserror::Error)]
pub enum TextError {
    #[error("atlas: {0}")]
    Atlas(String),
    #[error("face {0}: not a font")]
    Face(&'static str),
    #[error("woff2: {0}")]
    Woff2(String),
}

/// One glyph of a shaped run, CSS px from the run's origin (the pen start on the baseline).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Glyph {
    pub face: Face,
    pub id: u16,
    pub x: f32,
    pub y: f32,
    /// The glyph's size relative to the run's (the last-resort box's hex digits are smaller).
    pub scale: f32,
    /// The code point of a last-resort box (`face` LastResort, `id` 0); its box is `advance` wide.
    pub cp: u32,
    pub advance: f32,
}

/// A shaped run.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shaped {
    pub glyphs: Vec<Glyph>,
    /// CSS px.
    pub advance: f32,
    /// Ascent and descent of the run's primary face, CSS px (positive).
    pub ascent: f32,
    pub descent: f32,
    /// Per segment, in order: its byte range and face.
    pub clusters: Vec<(std::ops::Range<usize>, Face)>,
    /// A fallback face this run needs is not loaded yet: draw it next frame.
    pub waiting: bool,
}

/// A face's state.
#[derive(Clone, Debug)]
enum FaceState {
    Ready(Arc<Vec<u8>>),
    /// Asked for (`take_wants`), not here yet.
    Loading,
    /// Did not load: its clusters draw last-resort boxes.
    Failed,
}

/// The faces' variation: the DOM's normal weight.
const WGHT: f32 = 400.0;

fn rb_face(bytes: &[u8]) -> Option<rustybuzz::Face<'_>> {
    let mut f = rustybuzz::Face::from_slice(bytes, 0)?;
    f.set_variations(&[rustybuzz::Variation {
        tag: ttf_parser::Tag::from_bytes(b"wght"),
        value: WGHT,
    }]);
    Some(f)
}

/// Decodes a font file: WOFF2 (any transform) or a plain sfnt.
pub fn decode_font(bytes: &[u8]) -> Result<Vec<u8>, TextError> {
    if woff2::decode::is_woff2(bytes) {
        let mut b = bytes;
        return woff2::decode::convert_woff2_to_ttf(&mut b)
            .map_err(|e| TextError::Woff2(e.to_string()));
    }
    Ok(bytes.to_vec())
}

/// The loaded faces, atlases and runtime pages.
#[derive(Debug, Default)]
pub struct Fonts {
    faces: BTreeMap<Face, FaceState>,
    wants: BTreeSet<Face>,
    pages: pages::Pages,
    cache: HashMap<(String, Family, u32), Shaped>,
}

/// A segment of a run: its byte range and face.
type Segment = (std::ops::Range<usize>, Face);

/// Combining marks and joiners stay with the cluster before them.
fn combining(c: u32) -> bool {
    matches!(
        c,
        0x0300..=0x036F
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0x200D
    )
}

fn has_glyph(bytes: &[u8], ch: char) -> bool {
    ttf_parser::Face::parse(bytes, 0)
        .ok()
        .and_then(|t| t.glyph_index(ch))
        .is_some_and(|g| g.0 != 0)
}

impl Fonts {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a face from its font file (WOFF2 or sfnt); drops the shaping cache.
    pub fn add_face(&mut self, face: Face, file: &[u8]) -> Result<(), TextError> {
        let bytes = decode_font(file)?;
        if rb_face(&bytes).is_none() {
            return Err(TextError::Face(face.name()));
        }
        self.faces.insert(face, FaceState::Ready(Arc::new(bytes)));
        self.cache.clear();
        Ok(())
    }

    /// A fallback face failed to load: its clusters draw last-resort boxes.
    pub fn face_failed(&mut self, face: Face) {
        self.faces.insert(face, FaceState::Failed);
        self.cache.clear();
    }

    /// The lazy faces shaping asked for since the last call (each once).
    pub fn take_wants(&mut self) -> Vec<Face> {
        let out: Vec<Face> = std::mem::take(&mut self.wants).into_iter().collect();
        for f in &out {
            self.faces.entry(*f).or_insert(FaceState::Loading);
        }
        out
    }

    /// Adds a latin atlas: its JSON and its pages' PNG bytes, in the JSON's page order.
    pub fn add_atlas(&mut self, json: &[u8], pngs: &[Vec<u8>]) -> Result<AtlasSource, TextError> {
        let file: AtlasFile =
            serde_json::from_slice(json).map_err(|e| TextError::Atlas(e.to_string()))?;
        let face = Face::of_file(&file.source.file)
            .ok_or_else(|| TextError::Atlas(format!("unknown font {}", file.source.file)))?;
        self.pages.add_atlas(face, &file, pngs)?;
        Ok(file.source)
    }

    /// Whether `face` is loaded.
    pub fn has(&self, face: Face) -> bool {
        matches!(self.faces.get(&face), Some(FaceState::Ready(_)))
    }

    fn bytes(&self, face: Face) -> Option<Arc<Vec<u8>>> {
        match self.faces.get(&face) {
            Some(FaceState::Ready(b)) => Some(b.clone()),
            _ => None,
        }
    }

    /// The face for `c` once the run's own face misses it: the chain's first face holding it;
    /// `waiting` when a face that may hold it is not loaded yet (asked for); LastResort when none.
    fn fallback(&mut self, ch: char, waiting: &mut bool) -> Face {
        let mut chain = vec![Face::NotoSans, Face::NotoSymbols2, Face::NotoMath];
        chain.extend(Face::script_of(u32::from(ch)));
        for f in chain {
            match self.faces.get(&f) {
                Some(FaceState::Ready(b)) => {
                    if has_glyph(b, ch) {
                        return f;
                    }
                }
                Some(FaceState::Failed) => {}
                Some(FaceState::Loading) => {
                    *waiting = true;
                    return Face::LastResort;
                }
                None => {
                    self.wants.insert(f);
                    *waiting = true;
                    return Face::LastResort;
                }
            }
        }
        Face::LastResort
    }

    /// The run's segments by face.
    fn segments(&mut self, text: &str, primary: Face, waiting: &mut bool) -> Vec<Segment> {
        let prim = self.bytes(primary);
        let mut out: Vec<Segment> = Vec::new();
        for (i, ch) in text.char_indices() {
            let end = i + ch.len_utf8();
            if combining(u32::from(ch))
                && let Some(last) = out.last_mut()
            {
                last.0.end = end;
                continue;
            }
            let in_primary = prim.as_ref().is_some_and(|b| has_glyph(b, ch));
            let face = if in_primary || ch == ' ' {
                primary
            } else {
                self.fallback(ch, waiting)
            };
            match out.last_mut() {
                Some(last) if last.1 == face && face != Face::LastResort => last.0.end = end,
                _ => out.push((i..end, face)),
            }
        }
        out
    }

    /// Shapes `text` (sanitised by the caller: glyph runs only) in `family` at `size_px`, cached
    /// once every face it needs is here.
    pub fn shape(&mut self, text: &str, family: Family, size_px: f32) -> Shaped {
        let key = (text.to_owned(), family, size_px.to_bits());
        if let Some(s) = self.cache.get(&key) {
            return s.clone();
        }
        let primary = family.face();
        let mut waiting = false;
        let segments = self.segments(text, primary, &mut waiting);
        let mut out = Shaped::default();
        if let Some(b) = self.bytes(primary)
            && let Some(f) = rb_face(&b)
        {
            let k = size_px / f.units_per_em() as f32;
            out.ascent = f32::from(f.ascender()) * k;
            out.descent = -f32::from(f.descender()) * k;
        }
        let mut pen = 0.0f32;
        for (range, face) in &segments {
            let s = &text[range.clone()];
            if *face == Face::LastResort {
                if !waiting {
                    for ch in s.chars() {
                        pen += self.last_resort(&mut out, ch, pen, size_px);
                    }
                }
                out.clusters.push((range.clone(), *face));
                continue;
            }
            let Some(bytes) = self.bytes(*face) else {
                continue;
            };
            let Some(f) = rb_face(&bytes) else {
                continue;
            };
            let k = size_px / f.units_per_em() as f32;
            let mut buf = rustybuzz::UnicodeBuffer::new();
            buf.push_str(s);
            buf.guess_segment_properties();
            let gb = rustybuzz::shape(&f, &[], buf);
            for (info, pos) in gb.glyph_infos().iter().zip(gb.glyph_positions()) {
                out.glyphs.push(Glyph {
                    face: *face,
                    id: info.glyph_id as u16,
                    x: pen + pos.x_offset as f32 * k,
                    y: -(pos.y_offset as f32) * k,
                    scale: 1.0,
                    cp: 0,
                    advance: pos.x_advance as f32 * k,
                });
                pen += pos.x_advance as f32 * k;
            }
            out.clusters.push((range.clone(), *face));
        }
        out.advance = pen;
        out.waiting = waiting;
        if !waiting {
            self.cache.insert(key, out.clone());
        }
        out
    }

    /// A last-resort box for `ch` at `pen`: the box and its hex digits in the mono face, two rows;
    /// returns its advance.
    fn last_resort(&mut self, out: &mut Shaped, ch: char, pen: f32, size: f32) -> f32 {
        let hex = format!("{:04X}", u32::from(ch));
        let per_row = hex.len().div_ceil(2);
        let digit = 0.6 * size * 0.42;
        let w = (per_row as f32 * digit + 0.3 * size).max(0.6 * size);
        out.glyphs.push(Glyph {
            face: Face::LastResort,
            id: 0,
            x: pen + 0.05 * size,
            y: 0.0,
            scale: 1.0,
            cp: u32::from(ch),
            advance: w - 0.1 * size,
        });
        if let Some(b) = self.bytes(Face::JetBrainsMono)
            && let Some(f) = rb_face(&b)
        {
            for (r, row) in [&hex[..per_row], &hex[per_row..]].iter().enumerate() {
                for (k, d) in row.chars().enumerate() {
                    if let Some(g) = f.glyph_index(d) {
                        out.glyphs.push(Glyph {
                            face: Face::JetBrainsMono,
                            id: g.0,
                            x: pen + 0.2 * size + k as f32 * digit,
                            y: if r == 0 { -0.38 * size } else { 0.02 * size },
                            scale: 0.42,
                            cp: 0,
                            advance: digit,
                        });
                    }
                }
            }
        }
        w
    }

    /// The run's advance, CSS px.
    pub fn measure(&mut self, text: &str, family: Family, size_px: f32) -> f32 {
        self.shape(text, family, size_px).advance
    }

    /// The page slot of a glyph's field, generated into a runtime page when the atlas lacks it;
    /// None for a glyph with no outline or a face not loaded. Marks its page used this frame.
    pub fn glyph(&mut self, face: Face, id: u16) -> Option<Slot> {
        if let Some(s) = self.pages.find(face, id) {
            return s;
        }
        let bytes = self.bytes(face)?;
        let f = rb_face(&bytes)?;
        let field = msdf::glyph_field(&f, id);
        self.pages.insert(face, id, field)
    }

    /// Starts a frame: pages used from now on are not evicted until the next call.
    pub fn begin_frame(&mut self) {
        self.pages.begin_frame();
    }

    /// The texels to upload since the last call (atlas pages first, then runtime glyphs).
    pub fn take_uploads(&mut self) -> Vec<Upload> {
        self.pages.take_uploads()
    }

    /// A new texture (a device restored, more layers): queue every page's texels again.
    pub fn replay(&mut self) {
        self.pages.replay();
    }

    /// The texture layers in use: the atlas pages, then the runtime pages.
    pub fn layers(&self) -> u32 {
        self.pages.layers()
    }

    /// Bumped whenever a page was cleared (an evicted glyph's slot is stale).
    pub fn generation(&self) -> u64 {
        self.pages.generation()
    }
}

/// The repository's text resources, read from disk (native: goldens and tests).
#[cfg(not(target_arch = "wasm32"))]
pub mod native {
    use super::{Face, Fonts, TextError};

    /// The two UI faces, their latin atlases and every fallback face under `client/` of `repo`.
    pub fn load(repo: &std::path::Path) -> Result<Fonts, TextError> {
        let assets = repo.join("client/src/assets");
        let mut f = Fonts::new();
        let read = |p: std::path::PathBuf| {
            std::fs::read(&p).map_err(|e| TextError::Atlas(format!("{}: {e}", p.display())))
        };
        for face in [Face::Inter, Face::JetBrainsMono] {
            let name = face.file().unwrap_or_default();
            f.add_face(face, &read(assets.join("fonts").join(name))?)?;
        }
        for face in Face::FALLBACK {
            let name = face.file().unwrap_or_default();
            f.add_face(face, &read(assets.join("fonts/fallback").join(name))?)?;
        }
        let dir = assets.join("msdf/latin");
        let mut jsons: Vec<_> = std::fs::read_dir(&dir)
            .map_err(|e| TextError::Atlas(format!("{}: {e}", dir.display())))?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .collect();
        jsons.sort();
        for j in jsons {
            let json = read(j.clone())?;
            let file: super::AtlasFile =
                serde_json::from_slice(&json).map_err(|e| TextError::Atlas(e.to_string()))?;
            let pngs = file
                .pages
                .iter()
                .map(|p| read(dir.join(&p.file)))
                .collect::<Result<Vec<_>, _>>()?;
            f.add_atlas(&json, &pngs)?;
        }
        Ok(f)
    }
}

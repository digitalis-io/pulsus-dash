//! The glyph pages (#69 Part 1, plan §4.1, §4.2): the latin atlas pages, then four runtime pages of
//! 1024² texels filled on demand (shelf packing). When none has room, the least recently used page
//! that the current frame has not drawn from is cleared and reused; a glyph that finds no page waits
//! for the next frame.

use std::collections::HashMap;

use crate::atlas::AtlasFile;
use crate::msdf::GlyphField;
use crate::{Face, TextError};

/// A page's side, texels.
pub const PAGE_PX: u32 = 1024;
/// The runtime pages (the glyph cache, plan §4.2).
pub const RUNTIME_PAGES: u32 = 4;

/// Where a glyph's field is: its texture layer, texel rect and plane box (em).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Slot {
    pub layer: u32,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub plane: [f32; 4],
}

/// Texels to write into a layer, RGBA8.
#[derive(Clone, Debug, PartialEq)]
pub struct Upload {
    pub layer: u32,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
struct Shelf {
    y: u32,
    h: u32,
    x: u32,
}

#[derive(Debug, Default)]
struct Runtime {
    shelves: Vec<Shelf>,
    glyphs: Vec<(Face, u16)>,
    /// The frame that last drew from it, and the clock of its last use.
    frame: u64,
    used: u64,
}

impl Runtime {
    fn place(&mut self, w: u32, h: u32) -> Option<(u32, u32)> {
        const GAP: u32 = 1;
        let (w, h) = (w + GAP, h + GAP);
        if w > PAGE_PX || h > PAGE_PX {
            return None;
        }
        for s in &mut self.shelves {
            if h <= s.h && s.x + w <= PAGE_PX {
                let at = (s.x, s.y);
                s.x += w;
                return Some(at);
            }
        }
        let y = self.shelves.last().map_or(0, |s| s.y + s.h);
        if y + h > PAGE_PX {
            return None;
        }
        self.shelves.push(Shelf { y, h, x: w });
        Some((0, y))
    }
}

/// The pages and where each glyph is.
#[derive(Debug, Default)]
pub struct Pages {
    /// The atlas pages' texels, kept to upload again into a new texture (`replay`).
    atlas_texels: Vec<Upload>,
    atlas_layers: u32,
    /// Atlas glyphs (never evicted).
    atlas: HashMap<(Face, u16), Slot>,
    /// Runtime glyphs; None: the glyph has no outline.
    runtime_map: HashMap<(Face, u16), Option<Slot>>,
    runtime: Vec<Runtime>,
    uploads: Vec<Upload>,
    frame: u64,
    clock: u64,
    generation: u64,
}

fn rgba_of_rgb(rgb: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rgb.len() / 3 * 4);
    for p in rgb.as_chunks::<3>().0 {
        out.extend_from_slice(&[p[0], p[1], p[2], 255]);
    }
    out
}

fn decode_png(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), TextError> {
    let err = |e: png::DecodingError| TextError::Atlas(e.to_string());
    let mut d = png::Decoder::new(std::io::Cursor::new(bytes));
    d.set_transformations(png::Transformations::EXPAND);
    let mut r = d.read_info().map_err(err)?;
    let mut buf = vec![0; r.output_buffer_size().unwrap_or(0)];
    let info = r.next_frame(&mut buf).map_err(err)?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgb => rgba_of_rgb(&buf),
        png::ColorType::Rgba => buf,
        other => return Err(TextError::Atlas(format!("page colour type {other:?}"))),
    };
    Ok((info.width, info.height, rgba))
}

impl Pages {
    /// Adds an atlas's pages as the next layers (any runtime glyph is generated again).
    pub fn add_atlas(
        &mut self,
        face: Face,
        file: &AtlasFile,
        pngs: &[Vec<u8>],
    ) -> Result<(), TextError> {
        if pngs.len() != file.pages.len() {
            return Err(TextError::Atlas("page count".to_owned()));
        }
        let base = self.atlas_layers;
        for (k, png) in pngs.iter().enumerate() {
            let (w, h, rgba) = decode_png(png)?;
            if w > PAGE_PX || h > PAGE_PX {
                return Err(TextError::Atlas(format!("page {w}×{h}")));
            }
            let up = Upload {
                layer: base + k as u32,
                x: 0,
                y: 0,
                w,
                h,
                rgba,
            };
            self.atlas_texels.push(up.clone());
            self.uploads.push(up);
        }
        for g in &file.glyphs {
            let (id, page, x, y, w, h, l, b, r, t) = *g;
            self.atlas.insert(
                (face, id),
                Slot {
                    layer: base + page,
                    x,
                    y,
                    w,
                    h,
                    plane: [l, b, r, t],
                },
            );
        }
        self.atlas_layers += pngs.len() as u32;
        // The runtime layers moved up.
        self.runtime.clear();
        self.runtime_map.clear();
        self.generation += 1;
        Ok(())
    }

    /// The layers in use.
    pub fn layers(&self) -> u32 {
        self.atlas_layers + RUNTIME_PAGES
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn begin_frame(&mut self) {
        self.frame += 1;
    }

    /// Some(slot) when the glyph is known (None inside: no outline); marks its page used.
    pub fn find(&mut self, face: Face, id: u16) -> Option<Option<Slot>> {
        if let Some(s) = self.atlas.get(&(face, id)) {
            return Some(Some(*s));
        }
        let s = *self.runtime_map.get(&(face, id))?;
        if let Some(slot) = s {
            self.touch(slot.layer);
        }
        Some(s)
    }

    fn touch(&mut self, layer: u32) {
        self.clock += 1;
        let (frame, clock) = (self.frame, self.clock);
        if let Some(p) = layer
            .checked_sub(self.atlas_layers)
            .and_then(|k| self.runtime.get_mut(k as usize))
        {
            p.frame = frame;
            p.used = clock;
        }
    }

    /// Places a generated field in a runtime page; None when it has no outline or no page has
    /// room this frame.
    pub fn insert(&mut self, face: Face, id: u16, field: Option<GlyphField>) -> Option<Slot> {
        let Some(f) = field else {
            self.runtime_map.insert((face, id), None);
            return None;
        };
        while self.runtime.len() < RUNTIME_PAGES as usize {
            self.runtime.push(Runtime::default());
        }
        let mut at = None;
        for (k, p) in self.runtime.iter_mut().enumerate() {
            if let Some(xy) = p.place(f.w, f.h) {
                at = Some((k, xy));
                break;
            }
        }
        if at.is_none() {
            // Evict the least recently used page the current frame has not drawn from.
            let frame = self.frame;
            let victim = self
                .runtime
                .iter()
                .enumerate()
                .filter(|(_, p)| p.frame != frame)
                .min_by_key(|(_, p)| p.used)
                .map(|(k, _)| k)?;
            let page = std::mem::take(&mut self.runtime[victim]);
            for g in page.glyphs {
                self.runtime_map.remove(&g);
            }
            self.generation += 1;
            at = self.runtime[victim].place(f.w, f.h).map(|xy| (victim, xy));
        }
        let (k, (x, y)) = at?;
        let layer = self.atlas_layers + k as u32;
        let slot = Slot {
            layer,
            x,
            y,
            w: f.w,
            h: f.h,
            plane: f.plane,
        };
        self.runtime[k].glyphs.push((face, id));
        self.runtime_map.insert((face, id), Some(slot));
        self.uploads.push(Upload {
            layer,
            x,
            y,
            w: f.w,
            h: f.h,
            rgba: rgba_of_rgb(&f.rgb),
        });
        self.touch(layer);
        Some(slot)
    }

    /// A new texture: every atlas page is uploaded again, every runtime glyph generated again.
    pub fn replay(&mut self) {
        self.uploads = self.atlas_texels.clone();
        self.runtime.clear();
        self.runtime_map.clear();
        self.generation += 1;
    }

    pub fn take_uploads(&mut self) -> Vec<Upload> {
        std::mem::take(&mut self.uploads)
    }
}

//! A glyph's MSDF (fdsm), the same at build time (`gen-msdf`) and for the runtime pages.

use fdsm::bezier::scanline::FillRule;
use fdsm::bezier::{Point, Segment};
use fdsm::shape::{Contour, Shape};
use rustybuzz::ttf_parser;

/// The atlas's em size in texels and its distance range (texels).
pub const EM_PX: f64 = 28.0;
pub const RANGE_PX: f64 = 3.5;

/// One glyph's distance field, rows top to bottom, RGB.
#[derive(Clone, Debug, PartialEq)]
pub struct GlyphField {
    pub w: u32,
    pub h: u32,
    pub rgb: Vec<u8>,
    /// The quad's plane box in em (left, bottom, right, top), padding included.
    pub plane: [f32; 4],
}

struct Builder {
    shape: Shape<Contour>,
    cur: Contour,
    at: Point,
    start: Point,
    scale: f64,
    dx: f64,
    dy: f64,
}

impl Builder {
    fn p(&self, x: f32, y: f32) -> Point {
        Point::new(
            f64::from(x) * self.scale + self.dx,
            f64::from(y) * self.scale + self.dy,
        )
    }
}

impl ttf_parser::OutlineBuilder for Builder {
    fn move_to(&mut self, x: f32, y: f32) {
        if !self.cur.segments.is_empty() {
            self.shape.contours.push(std::mem::take(&mut self.cur));
        }
        self.at = self.p(x, y);
        self.start = self.at;
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let p = self.p(x, y);
        if p != self.at {
            self.cur.segments.push(Segment::line(self.at, p));
        }
        self.at = p;
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let (c, p) = (self.p(x1, y1), self.p(x, y));
        self.cur.segments.push(Segment::quad(self.at, c, p));
        self.at = p;
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let (c1, c2, p) = (self.p(x1, y1), self.p(x2, y2), self.p(x, y));
        self.cur.segments.push(Segment::cubic(self.at, c1, c2, p));
        self.at = p;
    }
    fn close(&mut self) {
        if self.at != self.start {
            self.cur.segments.push(Segment::line(self.at, self.start));
            self.at = self.start;
        }
        if !self.cur.segments.is_empty() {
            self.shape.contours.push(std::mem::take(&mut self.cur));
        }
    }
}

/// The MSDF of glyph `gid` of `face` at [`EM_PX`]; None for a glyph without an outline (a space).
pub fn glyph_field(face: &ttf_parser::Face, gid: u16) -> Option<GlyphField> {
    let upem = f64::from(face.units_per_em());
    let scale = EM_PX / upem;
    let id = ttf_parser::GlyphId(gid);
    let bbox = face.glyph_bounding_box(id)?;
    let (x0, y0) = (f64::from(bbox.x_min) * scale, f64::from(bbox.y_min) * scale);
    let (x1, y1) = (f64::from(bbox.x_max) * scale, f64::from(bbox.y_max) * scale);
    let w = ((x1 - x0) + 2.0 * RANGE_PX).ceil().max(1.0) as u32;
    let h = ((y1 - y0) + 2.0 * RANGE_PX).ceil().max(1.0) as u32;
    let mut b = Builder {
        shape: Shape::default(),
        cur: Contour::default(),
        at: Point::origin(),
        start: Point::origin(),
        scale,
        dx: RANGE_PX - x0,
        dy: RANGE_PX - y0,
    };
    face.outline_glyph(id, &mut b)?;
    ttf_parser::OutlineBuilder::close(&mut b);
    if b.shape.contours.is_empty() {
        return None;
    }
    let colored = Shape::edge_coloring_simple(b.shape, 0.03, 69);
    let prepared = colored.prepare();
    let mut img = image::RgbImage::new(w, h);
    fdsm::generate::generate_msdf(&prepared, RANGE_PX, &mut img);
    fdsm::render::correct_sign_msdf(&mut img, &prepared, FillRule::Nonzero);
    // fdsm's rows run upward (font y); the atlas's run downward.
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    for y in (0..h).rev() {
        for x in 0..w {
            rgb.extend_from_slice(&img.get_pixel(x, y).0);
        }
    }
    let em = |v: f64| (v / EM_PX) as f32;
    Some(GlyphField {
        w,
        h,
        rgb,
        plane: [
            em(x0 - RANGE_PX),
            em(y0 - RANGE_PX),
            em(x0 - RANGE_PX + f64::from(w)),
            em(y0 - RANGE_PX + f64::from(h)),
        ],
    })
}

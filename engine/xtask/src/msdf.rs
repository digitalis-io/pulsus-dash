//! `cargo xtask gen-msdf [--check]` (#69 Part 1, plan §2.2, §4.1): the latin MSDF atlases of the
//! UI faces, `client/src/assets/fonts/*.woff2` → `client/src/assets/msdf/latin/<stem>.json` and
//! `<stem>-<page>.png`, each JSON recording the SHA-384 of the font it was made from. `--check`
//! compares each committed atlas's source hash with its font (a differing font is named and fails
//! at once), then regenerates in memory and compares the files.
//!
//! The glyph set is what the labels draw: every printable ASCII character alone and in every
//! ordered pair (so contextual alternates and ligatures are in), Latin-1, the punctuation and signs
//! of unit and time labels; any other glyph of the face is generated at run time (dash-text's
//! runtime pages). Fields are 28 texels per em, range 3.5 (dash-text `msdf`).

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use dash_text::atlas::{AtlasFile, AtlasPage, AtlasSource};
use dash_text::msdf::{EM_PX, GlyphField, RANGE_PX, glyph_field};
use rustybuzz::ttf_parser;
use sha2::Digest as _;

/// The atlas directory of an engine root.
pub fn out_dir(root: &Path) -> PathBuf {
    root.join("../client/src/assets/msdf/latin")
}

/// The fonts directory of an engine root.
pub fn fonts_dir(root: &Path) -> PathBuf {
    root.join("../client/src/assets/fonts")
}

/// The UI faces: (font file, atlas stem).
pub const FACES: [(&str, &str); 2] = [
    ("inter-latin-wght-normal.woff2", "inter"),
    ("jetbrains-mono-latin-wght-normal.woff2", "jetbrains-mono"),
];

/// Atlas pages are this wide; as tall as they need, at most 1024.
const PAGE_W: u32 = 1024;
const PAGE_H: u32 = 1024;

/// The base64 SHA-384 of `bytes` (the asset manifest's form).
pub fn sha384(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(sha2::Sha384::digest(bytes))
}

/// Bytes of `data` under Brotli (quality 11), as `ci:bundle-size` measures.
pub fn brotli_len(data: &[u8]) -> usize {
    let mut out = Vec::new();
    let params = brotli::enc::BrotliEncoderParams {
        quality: 11,
        ..Default::default()
    };
    match brotli::BrotliCompress(&mut std::io::Cursor::new(data), &mut out, &params) {
        Ok(_) => out.len(),
        Err(_) => data.len(),
    }
}

/// The code points whose glyphs the atlas holds, beside printable ASCII and its pairs.
fn extra_chars() -> impl Iterator<Item = char> {
    let ranges = [
        0x00A0..=0x00FF,
        0x2010..=0x2027,
        0x2030..=0x203A,
        0x2190..=0x2193,
        0x2212..=0x2212,
        0x20AC..=0x20AC,
        0x2122..=0x2122,
        0x221E..=0x221E,
    ];
    ranges.into_iter().flatten().filter_map(char::from_u32)
}

/// The glyph ids the labels draw in `face`.
fn glyph_set(face: &rustybuzz::Face) -> BTreeSet<u16> {
    let mut ids = BTreeSet::new();
    let mut shape = |s: &str| {
        let mut b = rustybuzz::UnicodeBuffer::new();
        b.push_str(s);
        b.guess_segment_properties();
        for g in rustybuzz::shape(face, &[], b).glyph_infos() {
            ids.insert(g.glyph_id as u16);
        }
    };
    let ascii: Vec<char> = (0x20u8..=0x7E).map(char::from).collect();
    for a in &ascii {
        shape(&a.to_string());
        for b in &ascii {
            shape(&format!("{a}{b}"));
        }
    }
    for c in extra_chars() {
        if face.glyph_index(c).is_some() {
            shape(&c.to_string());
        }
    }
    ids.remove(&0);
    ids
}

/// One packed atlas: its pages' RGB texels and the glyph table.
struct Packed {
    pages: Vec<(u32, u32, Vec<u8>)>,
    glyphs: Vec<dash_text::atlas::AtlasGlyph>,
}

/// Shelf-packs `fields` (tallest first) into pages of `PAGE_W` × ≤ `PAGE_H`.
fn pack(mut fields: Vec<(u16, GlyphField)>) -> Packed {
    fields.sort_by(|a, b| b.1.h.cmp(&a.1.h).then(a.0.cmp(&b.0)));
    let mut pages: Vec<(u32, u32, Vec<u8>)> = Vec::new();
    let mut glyphs = Vec::new();
    let (mut x, mut y, mut shelf) = (0u32, 0u32, 0u32);
    for (id, f) in fields {
        if x + f.w + 1 > PAGE_W {
            x = 0;
            y += shelf + 1;
            shelf = 0;
        }
        if pages.is_empty() || y + f.h > PAGE_H {
            pages.push((PAGE_W, 0, Vec::new()));
            x = 0;
            y = 0;
            shelf = 0;
        }
        let k = pages.len() - 1;
        let page = &mut pages[k];
        let need = y + f.h;
        if need > page.1 {
            page.2.resize((PAGE_W * need * 3) as usize, 0);
            page.1 = need;
        }
        for row in 0..f.h {
            let src = (row * f.w * 3) as usize;
            let dst = (((y + row) * PAGE_W + x) * 3) as usize;
            page.2[dst..dst + (f.w * 3) as usize]
                .copy_from_slice(&f.rgb[src..src + (f.w * 3) as usize]);
        }
        let [l, b, r, t] = f.plane;
        glyphs.push((id, k as u32, x, y, f.w, f.h, l, b, r, t));
        x += f.w + 1;
        shelf = shelf.max(f.h);
    }
    glyphs.sort_by_key(|g| g.0);
    Packed { pages, glyphs }
}

fn png(w: u32, h: u32, rgb: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut e = png::Encoder::new(&mut out, w, h);
        e.set_color(png::ColorType::Rgb);
        e.set_depth(png::BitDepth::Eight);
        e.set_filter(png::Filter::Adaptive);
        e.set_compression(png::Compression::High);
        let mut wr = e.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(rgb).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

/// The atlas files of one face: (file name, bytes).
fn atlas_of(font_file: &str, stem: &str, bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let sfnt = dash_text::decode_font(bytes).map_err(|e| format!("{font_file}: {e}"))?;
    let mut face =
        rustybuzz::Face::from_slice(&sfnt, 0).ok_or_else(|| format!("{font_file}: not a font"))?;
    face.set_variations(&[rustybuzz::Variation {
        tag: ttf_parser::Tag::from_bytes(b"wght"),
        value: 400.0,
    }]);
    let fields: Vec<(u16, GlyphField)> = glyph_set(&face)
        .into_iter()
        .filter_map(|id| glyph_field(&face, id).map(|f| (id, f)))
        .collect();
    let packed = pack(fields);
    let mut files = Vec::new();
    let mut pages = Vec::new();
    for (k, (w, h, rgb)) in packed.pages.iter().enumerate() {
        let name = format!("{stem}-{k}.png");
        files.push((name.clone(), png(*w, *h, rgb)?));
        pages.push(AtlasPage {
            file: name,
            w: *w,
            h: *h,
        });
    }
    let json = AtlasFile {
        version: 1,
        source: AtlasSource {
            file: font_file.to_owned(),
            sha384: sha384(bytes),
        },
        em: EM_PX,
        range: RANGE_PX,
        pages,
        glyphs: packed.glyphs,
    };
    let mut text = serde_json::to_string(&json).map_err(|e| e.to_string())?;
    text.push('\n');
    files.insert(0, (format!("{stem}.json"), text.into_bytes()));
    Ok(files)
}

/// Ok(true): written (or, with `check`, equal); Ok(false) with the differing files on stderr.
pub fn run(root: &Path, check: bool) -> Result<bool, String> {
    let out = out_dir(root);
    let fonts = fonts_dir(root);
    let mut ok = true;
    let mut expected: BTreeSet<String> = BTreeSet::new();
    for (font_file, stem) in FACES {
        let path = fonts.join(font_file);
        let bytes = std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        if check {
            // The committed atlas must name this font's hash (unit:atlas-font-hash).
            let json = out.join(format!("{stem}.json"));
            let committed: Option<AtlasFile> = std::fs::read(&json)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok());
            match committed {
                Some(a) if a.source.sha384 == sha384(&bytes) && a.source.file == font_file => {}
                Some(_) => {
                    eprintln!(
                        "error[gen-msdf] {font_file}: the atlas {stem}.json was made from another font: run cargo xtask gen-msdf"
                    );
                    ok = false;
                    continue;
                }
                None => {
                    eprintln!("error[gen-msdf] {}: missing or unreadable", json.display());
                    ok = false;
                    continue;
                }
            }
        }
        for (name, data) in atlas_of(font_file, stem, &bytes)? {
            expected.insert(name.clone());
            let p = out.join(&name);
            if check {
                if std::fs::read(&p).ok().as_deref() != Some(data.as_slice()) {
                    eprintln!(
                        "error[gen-msdf] {}: differs from its font {font_file}",
                        p.display()
                    );
                    ok = false;
                }
            } else {
                std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
                std::fs::write(&p, &data).map_err(|e| format!("{}: {e}", p.display()))?;
            }
        }
    }
    // No stale page of an earlier generation stays.
    if let Ok(entries) = std::fs::read_dir(&out) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !expected.contains(&name) && ok {
                if check {
                    eprintln!("error[gen-msdf] {name}: not generated");
                    ok = false;
                } else {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }
    Ok(ok)
}

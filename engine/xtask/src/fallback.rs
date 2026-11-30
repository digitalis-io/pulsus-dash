//! `cargo xtask gen-fallback --src DIR` (#69 Part 1, plan §4.1, §2.2): the lazy Noto fallback
//! faces, `client/src/assets/fonts/fallback/*.woff2`, from the OFL sources named in
//! `client/src/assets/fonts/SOURCES.md`. Each face is a WOFF2 with the null transform on every
//! table (one Brotli stream, quality 11), without hinting or bitmap tables. Two faces keep only the
//! outlines of a subset: the CJK face those of `xtask/data/cjk-subset.txt` (JIS X 0208 level 1
//! kanji, kana, punctuation and the fullwidth forms), the math face its operators and arrows; their
//! other glyphs stay, empty, so glyph ids, `cmap` and the layout tables are unchanged.

use std::collections::BTreeSet;
use std::path::Path;

use rustybuzz::ttf_parser;

/// Which outlines a face keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keep {
    All,
    /// `xtask/data/cjk-subset.txt`.
    Cjk,
    /// Mathematical operators, technical signs, arrows.
    Math,
}

/// (source file in `--src`, output file, the outlines kept).
pub const FACES: [(&str, &str, Keep); 8] = [
    ("NotoSans-Regular.ttf", "noto-sans.woff2", Keep::All),
    (
        "NotoSansSymbols2-Regular.ttf",
        "noto-sans-symbols-2.woff2",
        Keep::All,
    ),
    (
        "NotoSansMath-Regular.ttf",
        "noto-sans-math.woff2",
        Keep::Math,
    ),
    ("NotoSansJP-wght.ttf", "noto-sans-cjk.woff2", Keep::Cjk),
    (
        "NotoSansArabic-Regular.ttf",
        "noto-sans-arabic.woff2",
        Keep::All,
    ),
    (
        "NotoSansHebrew-Regular.ttf",
        "noto-sans-hebrew.woff2",
        Keep::All,
    ),
    (
        "NotoSansDevanagari-Regular.ttf",
        "noto-sans-devanagari.woff2",
        Keep::All,
    ),
    (
        "NotoSansThai-Regular.ttf",
        "noto-sans-thai.woff2",
        Keep::All,
    ),
];

/// The math face's code points.
const MATH: [std::ops::RangeInclusive<u32>; 5] = [
    0x2190..=0x21FF,
    0x2200..=0x22FF,
    0x2300..=0x23FF,
    0x27C0..=0x27EF,
    0x2980..=0x2AFF,
];

/// One sfnt table: its tag and data.
pub type Table = ([u8; 4], Vec<u8>);

fn be16(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*b.get(at)?, *b.get(at + 1)?]))
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *b.get(at)?,
        *b.get(at + 1)?,
        *b.get(at + 2)?,
        *b.get(at + 3)?,
    ]))
}

/// The tables of an sfnt, in directory order: (tag, data).
pub fn tables(sfnt: &[u8]) -> Option<(u32, Vec<Table>)> {
    let flavor = be32(sfnt, 0)?;
    let n = usize::from(be16(sfnt, 4)?);
    let mut out = Vec::with_capacity(n);
    for k in 0..n {
        let rec = 12 + 16 * k;
        let tag: [u8; 4] = sfnt.get(rec..rec + 4)?.try_into().ok()?;
        let off = be32(sfnt, rec + 8)? as usize;
        let len = be32(sfnt, rec + 12)? as usize;
        out.push((tag, sfnt.get(off..off + len)?.to_vec()));
    }
    Some((flavor, out))
}

/// WOFF2's known table tags (index = the flag's low 6 bits).
const KNOWN: [&[u8; 4]; 63] = [
    b"cmap", b"head", b"hhea", b"hmtx", b"maxp", b"name", b"OS/2", b"post", b"cvt ", b"fpgm",
    b"glyf", b"loca", b"prep", b"CFF ", b"VORG", b"EBDT", b"EBLC", b"gasp", b"hdmx", b"kern",
    b"LTSH", b"PCLT", b"VDMX", b"vhea", b"vmtx", b"BASE", b"GDEF", b"GPOS", b"GSUB", b"EBSC",
    b"JSTF", b"MATH", b"CBDT", b"CBLC", b"COLR", b"CPAL", b"SVG ", b"sbix", b"acnt", b"avar",
    b"bdat", b"bloc", b"bsln", b"cvar", b"fdsc", b"feat", b"fmtx", b"fvar", b"gvar", b"hsty",
    b"just", b"lcar", b"mort", b"morx", b"opbd", b"prop", b"trak", b"Zapf", b"Silf", b"Glat",
    b"Gloc", b"Feat", b"Sill",
];

fn base128(mut v: u32, out: &mut Vec<u8>) {
    let mut bytes = Vec::new();
    loop {
        bytes.push((v & 0x7F) as u8);
        v >>= 7;
        if v == 0 {
            break;
        }
    }
    for (i, b) in bytes.iter().rev().enumerate() {
        out.push(if i + 1 < bytes.len() { b | 0x80 } else { *b });
    }
}

/// A WOFF2 of `tables` with the null transform on each (glyf and loca: version 3).
pub fn woff2(flavor: u32, tables: &[Table]) -> Result<Vec<u8>, String> {
    let mut dir = Vec::new();
    let mut stream = Vec::new();
    let mut sfnt_size = 12 + 16 * tables.len() as u32;
    for (tag, data) in tables {
        let known = KNOWN.iter().position(|k| *k == tag);
        let transform: u8 = if tag == b"glyf" || tag == b"loca" {
            3
        } else {
            0
        };
        match known {
            Some(i) => dir.push(i as u8 | (transform << 6)),
            None => {
                dir.push(63 | (transform << 6));
                dir.extend_from_slice(tag);
            }
        }
        base128(data.len() as u32, &mut dir);
        stream.extend_from_slice(data);
        sfnt_size += (data.len() as u32).next_multiple_of(4);
    }
    let mut compressed = Vec::new();
    let params = brotli::enc::BrotliEncoderParams {
        quality: 11,
        lgwin: 22,
        ..Default::default()
    };
    brotli::BrotliCompress(&mut std::io::Cursor::new(&stream), &mut compressed, &params)
        .map_err(|e| e.to_string())?;
    let header_len = 48u32;
    let total = (header_len + dir.len() as u32 + compressed.len() as u32).next_multiple_of(4);
    let mut out = Vec::with_capacity(total as usize);
    out.extend_from_slice(b"wOF2");
    out.extend_from_slice(&flavor.to_be_bytes());
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(&(tables.len() as u16).to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    out.extend_from_slice(&sfnt_size.to_be_bytes());
    out.extend_from_slice(&(compressed.len() as u32).to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    // No metadata or private data.
    out.extend_from_slice(&[0u8; 20]);
    out.extend_from_slice(&dir);
    out.extend_from_slice(&compressed);
    out.resize(total as usize, 0);
    Ok(out)
}

/// The glyphs to keep: those of `cps` and the components of composites among them.
fn keep_set(sfnt: &[u8], cps: &[u32]) -> Result<BTreeSet<u16>, String> {
    let face = ttf_parser::Face::parse(sfnt, 0).map_err(|e| e.to_string())?;
    let mut keep: BTreeSet<u16> = BTreeSet::from([0]);
    for c in cps.iter().filter_map(|c| char::from_u32(*c)) {
        if let Some(g) = face.glyph_index(c) {
            keep.insert(g.0);
        }
    }
    Ok(keep)
}

/// `glyf`, `loca` and `gvar` with every glyph not in `keep` emptied (ids kept).
fn hollow(tables: &mut [Table], keep: &BTreeSet<u16>) -> Result<(), String> {
    let find = |t: &[Table], tag: &[u8; 4]| t.iter().position(|(g, _)| g == tag);
    let head = find(tables, b"head").ok_or("no head")?;
    let long = be16(&tables[head].1, 50).ok_or("head")? == 1;
    let (glyf, loca) = (
        find(tables, b"glyf").ok_or("no glyf")?,
        find(tables, b"loca").ok_or("no loca")?,
    );
    let loca_data = tables[loca].1.clone();
    let n = if long {
        loca_data.len() / 4
    } else {
        loca_data.len() / 2
    } - 1;
    let off = |k: usize| -> Option<usize> {
        if long {
            be32(&loca_data, 4 * k).map(|v| v as usize)
        } else {
            be16(&loca_data, 2 * k).map(|v| 2 * v as usize)
        }
    };
    // Composite glyphs pull in their components.
    let src = tables[glyf].1.clone();
    let mut keep = keep.clone();
    let mut todo: Vec<u16> = keep.iter().copied().collect();
    while let Some(g) = todo.pop() {
        let (a, b) = (
            off(g as usize).ok_or("loca")?,
            off(g as usize + 1).ok_or("loca")?,
        );
        if b <= a || be16(&src, a).map(|c| c as i16) != Some(-1) {
            continue;
        }
        let mut p = a + 10;
        loop {
            let flags = be16(&src, p).ok_or("glyf")?;
            let comp = be16(&src, p + 2).ok_or("glyf")?;
            if keep.insert(comp) {
                todo.push(comp);
            }
            p += 4 + if flags & 1 != 0 { 4 } else { 2 };
            p += if flags & 8 != 0 {
                2
            } else if flags & 0x40 != 0 {
                4
            } else if flags & 0x80 != 0 {
                8
            } else {
                0
            };
            if flags & 0x20 == 0 {
                break;
            }
        }
    }
    let mut glyf_out = Vec::new();
    let mut loca_out = Vec::with_capacity(4 * (n + 1));
    for g in 0..n {
        loca_out.extend_from_slice(&(glyf_out.len() as u32).to_be_bytes());
        if keep.contains(&(g as u16)) {
            let (a, b) = (off(g).ok_or("loca")?, off(g + 1).ok_or("loca")?);
            glyf_out.extend_from_slice(src.get(a..b).ok_or("glyf")?);
            while glyf_out.len() % 4 != 0 {
                glyf_out.push(0);
            }
        }
    }
    loca_out.extend_from_slice(&(glyf_out.len() as u32).to_be_bytes());
    tables[glyf].1 = glyf_out;
    tables[loca].1 = loca_out;
    // head.indexToLocFormat = 1 (long offsets).
    tables[head].1[50..52].copy_from_slice(&1u16.to_be_bytes());
    if let Some(gv) = find(tables, b"gvar") {
        let d = tables[gv].1.clone();
        let count = usize::from(be16(&d, 12).ok_or("gvar")?);
        let flags = be16(&d, 14).ok_or("gvar")?;
        let data_at = be32(&d, 16).ok_or("gvar")? as usize;
        let long_off = flags & 1 != 0;
        let goff = |k: usize| -> Option<usize> {
            if long_off {
                be32(&d, 20 + 4 * k).map(|v| v as usize)
            } else {
                be16(&d, 20 + 2 * k).map(|v| 2 * v as usize)
            }
        };
        let header_end = 20 + if long_off { 4 } else { 2 } * (count + 1);
        let shared = d.get(header_end..data_at).ok_or("gvar")?.to_vec();
        let mut body = Vec::new();
        let mut offs = Vec::with_capacity(count + 1);
        for g in 0..count {
            offs.push(body.len() as u32);
            if keep.contains(&(g as u16)) {
                let (a, b) = (goff(g).ok_or("gvar")?, goff(g + 1).ok_or("gvar")?);
                body.extend_from_slice(d.get(data_at + a..data_at + b).ok_or("gvar")?);
                while body.len() % 2 != 0 {
                    body.push(0);
                }
            }
        }
        offs.push(body.len() as u32);
        let mut out = d[..20].to_vec();
        // Long offsets.
        out[14..16].copy_from_slice(&(flags | 1).to_be_bytes());
        for o in &offs {
            out.extend_from_slice(&o.to_be_bytes());
        }
        let new_shared_at = out.len() as u32;
        out.extend_from_slice(&shared);
        let new_data_at = out.len() as u32;
        out.extend_from_slice(&body);
        // sharedTuplesOffset (8) moves with the longer offset array.
        if be32(&d, 8).is_some_and(|s| s as usize >= header_end) {
            let rel = be32(&d, 8).unwrap_or(0) as usize - header_end;
            out[8..12].copy_from_slice(&(new_shared_at + rel as u32).to_be_bytes());
        }
        out[16..20].copy_from_slice(&new_data_at.to_be_bytes());
        tables[gv].1 = out;
    }
    // Hinting tables are not needed (the fields are generated from outlines).
    Ok(())
}

/// Writes every fallback face from the sources in `src`.
pub fn run(root: &Path, src: &Path) -> Result<(), String> {
    let out = root.join("../client/src/assets/fonts/fallback");
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let list = std::fs::read_to_string(root.join("xtask/data/cjk-subset.txt"))
        .map_err(|e| e.to_string())?;
    let cps: Vec<u32> = list
        .lines()
        .filter(|l| !l.starts_with('#') && !l.is_empty())
        .filter_map(|l| u32::from_str_radix(l.trim(), 16).ok())
        .collect();
    let math: Vec<u32> = MATH.iter().flat_map(|r| r.clone()).collect();
    for (from, to, keep) in FACES {
        let p = src.join(from);
        let sfnt = std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        let (flavor, mut t) = tables(&sfnt).ok_or_else(|| format!("{from}: not an sfnt"))?;
        // Drop the hinting, bitmap and math-layout tables: the engine draws distance fields of
        // linear text.
        t.retain(|(tag, _)| {
            !matches!(
                tag,
                b"fpgm"
                    | b"prep"
                    | b"cvt "
                    | b"hdmx"
                    | b"LTSH"
                    | b"VDMX"
                    | b"gasp"
                    | b"DSIG"
                    | b"MATH"
            )
        });
        let subset = match keep {
            Keep::All => None,
            Keep::Cjk => Some(&cps),
            Keep::Math => Some(&math),
        };
        if let Some(list) = subset {
            let keep = keep_set(&sfnt, list)?;
            hollow(&mut t, &keep)?;
        }
        let w = woff2(flavor, &t)?;
        std::fs::write(out.join(to), &w).map_err(|e| e.to_string())?;
        println!("{to}: {} bytes", w.len());
    }
    Ok(())
}

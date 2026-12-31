//! The WGSL sources parse and validate with naga (part of `ci:spec-lint`'s WGSL rule, T02-001).
use naga::valid::{Capabilities, ValidationFlags, Validator};

#[test]
fn shaders_validate() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/line");
    let mut seen = 0;
    for name in [
        "decimate.wgsl",
        "link.wgsl",
        "scan.wgsl",
        "line.wgsl",
        "area.wgsl",
        "dim.wgsl",
    ] {
        let src = match name {
            "line.wgsl" => dash_marks::line::LINE_WGSL.to_owned(),
            "area.wgsl" => dash_marks::line::AREA_WGSL.to_owned(),
            _ => std::fs::read_to_string(dir.join(name)).unwrap_or_default(),
        };
        assert!(!src.is_empty(), "{name} missing");
        let module = match naga::front::wgsl::parse_str(&src) {
            Ok(m) => m,
            Err(e) => panic!("{name}: {}", e.emit_to_string(&src)),
        };
        let v = Validator::new(ValidationFlags::all(), Capabilities::empty()).validate(&module);
        assert!(v.is_ok(), "{name}: {v:?}");
        seen += 1;
    }
    assert_eq!(seen, 6);
}

/// T2 draws with `line.wgsl` on WebGL2: it must translate to GLSL ES 3.00 (plan #68 C1 §5).
#[test]
fn line_wgsl_translates_to_glsl_es_300() {
    translates_src_to_glsl_es_300("line.wgsl", dash_marks::line::LINE_WGSL);
}

/// The area is drawn on T2 too (#282 Part 2b §4.1).
#[test]
fn area_wgsl_translates_to_glsl_es_300() {
    translates_src_to_glsl_es_300("area.wgsl", dash_marks::line::AREA_WGSL);
}

/// The dim layer's composite is drawn on T2 too (plan #68 C2c2 §3.3).
#[test]
fn dim_wgsl_translates_to_glsl_es_300() {
    translates_to_glsl_es_300("src/line/dim.wgsl");
}

/// The overlay is drawn on T2 too (plan #68 C2b §3.2).
#[test]
fn overlay_wgsl_translates_to_glsl_es_300() {
    translates_to_glsl_es_300("src/overlay/overlay.wgsl");
}

/// The styled fill is drawn on T2 too (#405): it validates and translates to GLSL ES 3.00.
#[test]
fn fill_wgsl_translates_to_glsl_es_300() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/fill/fill.wgsl");
    let src = std::fs::read_to_string(path).unwrap_or_default();
    assert!(!src.is_empty(), "fill.wgsl missing");
    let module = match naga::front::wgsl::parse_str(&src) {
        Ok(m) => m,
        Err(e) => panic!("fill.wgsl: {}", e.emit_to_string(&src)),
    };
    let v = Validator::new(ValidationFlags::all(), Capabilities::empty()).validate(&module);
    assert!(v.is_ok(), "fill.wgsl: {v:?}");
    translates_to_glsl_es_300("src/fill/fill.wgsl");
}

/// The boxes, their ribbons and floors are drawn on T2 too (ADR-0100).
#[test]
fn boxes_wgsl_translates_to_glsl_es_300() {
    let src = dash_marks::boxes::BOXES_WGSL;
    entries_translate_to_glsl_es_300("boxes.wgsl", src, "vs_box", "fs_box");
    entries_translate_to_glsl_es_300("boxes.wgsl", src, "vs_ribbon", "fs_ribbon");
}

fn translates_to_glsl_es_300(rel: &str) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(rel);
    let src = std::fs::read_to_string(path).unwrap_or_default();
    translates_src_to_glsl_es_300(rel, &src);
}

fn translates_src_to_glsl_es_300(rel: &str, src: &str) {
    entries_translate_to_glsl_es_300(rel, src, "vs", "fs");
}

fn entries_translate_to_glsl_es_300(rel: &str, src: &str, vs: &str, fs: &str) {
    use naga::back::glsl;
    let src = src.to_owned();
    assert!(!src.is_empty(), "{rel} missing");
    let module = match naga::front::wgsl::parse_str(&src) {
        Ok(m) => m,
        Err(e) => panic!("{rel}: {}", e.emit_to_string(&src)),
    };
    let info = Validator::new(ValidationFlags::all(), Capabilities::empty()).validate(&module);
    let Ok(info) = info else {
        panic!("{rel}: {info:?}")
    };
    let options = glsl::Options {
        version: glsl::Version::new_gles(300),
        ..glsl::Options::default()
    };
    for (stage, entry) in [
        (naga::ShaderStage::Vertex, vs),
        (naga::ShaderStage::Fragment, fs),
    ] {
        let pipeline = glsl::PipelineOptions {
            shader_stage: stage,
            entry_point: entry.into(),
            multiview: None,
        };
        let mut out = String::new();
        let w = glsl::Writer::new(
            &mut out,
            &module,
            &info,
            &options,
            &pipeline,
            naga::proc::BoundsCheckPolicies::default(),
        );
        let written = w.and_then(|mut w| w.write());
        assert!(written.is_ok(), "{entry}: {written:?}");
        assert!(
            out.starts_with("#version 300 es"),
            "{entry}: {}",
            &out[..out.len().min(40)]
        );
    }
}

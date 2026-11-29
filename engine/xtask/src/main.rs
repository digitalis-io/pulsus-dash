//! Workspace tasks (exit 0 success, 1 a violation or difference on stderr, 2 when the task
//! cannot run):
//!
//! - `spec-lint [--root <engine dir>]`;
//! - `gen-layout [--check] [--root <engine dir>]`: `client/src/engine/wasm/layout.gen.ts`;
//! - `build-wasm [--st] [--probe] [--out DIR]`: the threaded engine (`xtask::wasm`); `--st` the
//!   single-thread engine (plan #68 C2d2); `--probe` the probe build's engine (plan #68 C2a1);
//! - `gen-msdf [--check] [--root <engine dir>]`: the latin MSDF atlases (#69 Part 1, `xtask::msdf`);
//! - `gen-fallback --src DIR`: the Noto fallback faces from their OFL sources (`xtask::fallback`).

use std::path::PathBuf;
use std::process::ExitCode;

fn spec_lint(root: &std::path::Path) -> ExitCode {
    match xtask::metadata(root) {
        Ok(meta) => {
            let v = xtask::spec_lint(root, &meta);
            for line in &v {
                eprintln!("error[spec-lint] {line}");
            }
            if v.is_empty() {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Err(e) => {
            eprintln!("error[spec-lint] {e}");
            ExitCode::from(2)
        }
    }
}

fn gen_layout(root: &std::path::Path, check: bool) -> ExitCode {
    match xtask::layout::run(root, check) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => {
            eprintln!(
                "error[gen-layout] {} differs from dash-protocol: run cargo xtask gen-layout",
                xtask::layout::path(root).display()
            );
            ExitCode::from(1)
        }
        Err(e) => {
            eprintln!("error[gen-layout] {e}");
            ExitCode::from(2)
        }
    }
}

fn build_wasm(root: &std::path::Path, out: Option<PathBuf>, st: bool, probe: bool) -> ExitCode {
    let out = out.unwrap_or_else(|| xtask::wasm::default_out(root, st, probe));
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map_or_else(|| root.join("target"), PathBuf::from)
        .join(match (st, probe) {
            (false, false) => "wasm-mt",
            (false, true) => "wasm-mt-probe",
            (true, false) => "wasm-st",
            (true, true) => "wasm-st-probe",
        });
    match xtask::wasm::build(root, &out, &target, st, probe) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error[build-wasm] {e}");
            ExitCode::from(1)
        }
    }
}

fn gen_msdf(root: &std::path::Path, check: bool) -> ExitCode {
    match xtask::msdf::run(root, check) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(e) => {
            eprintln!("error[gen-msdf] {e}");
            ExitCode::from(2)
        }
    }
}

fn gen_fallback(root: &std::path::Path, src: Option<PathBuf>) -> ExitCode {
    let Some(src) = src else {
        eprintln!(
            "error[gen-fallback] --src DIR (the OFL sources of fonts/SOURCES.md) is required"
        );
        return ExitCode::from(2);
    };
    match xtask::fallback::run(root, &src) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error[gen-fallback] {e}");
            ExitCode::from(1)
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .map(PathBuf::from)
    };
    let root =
        value("--root").unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."));
    match args.first().map(String::as_str) {
        Some("spec-lint") => spec_lint(&root),
        Some("gen-layout") => gen_layout(&root, args.iter().any(|a| a == "--check")),
        Some("gen-msdf") => gen_msdf(&root, args.iter().any(|a| a == "--check")),
        Some("gen-fallback") => gen_fallback(&root, value("--src")),
        Some("build-wasm") => build_wasm(
            &root,
            value("--out"),
            args.iter().any(|a| a == "--st"),
            args.iter().any(|a| a == "--probe"),
        ),
        _ => {
            eprintln!(
                "usage: cargo xtask spec-lint | gen-layout [--check] | gen-msdf [--check] | gen-fallback --src DIR | build-wasm [--st] [--probe] [--out DIR] [--root <engine dir>]"
            );
            ExitCode::from(2)
        }
    }
}

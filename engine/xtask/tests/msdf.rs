//! unit:atlas-font-hash, ci:msdf-gen (#69 Part 1, plan §4.1, §5; VL-011, T03 §7.3): the committed
//! latin atlases equal `gen-msdf`'s output and record the SHA-384 of the font they were made from;
//! `--check` against a font copy with one byte flipped exits 1 naming that font; the committed
//! atlases are at most 250 KB under Brotli.
use std::path::{Path, PathBuf};
use std::process::Command;

fn xtask(args: &[&str], root: &Path) -> (i32, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_xtask"))
        .args(args)
        .arg("--root")
        .arg(root)
        .output();
    let Ok(out) = out else { panic!("run xtask") };
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn engine() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn copy_dir(from: &Path, to: &Path) {
    assert!(std::fs::create_dir_all(to).is_ok(), "{}", to.display());
    let Ok(entries) = std::fs::read_dir(from) else {
        panic!("{}", from.display())
    };
    for e in entries.flatten() {
        if e.path().is_file() {
            assert!(std::fs::copy(e.path(), to.join(e.file_name())).is_ok());
        }
    }
}

#[test]
fn committed_atlases_are_generated() {
    let (code, err) = xtask(&["gen-msdf", "--check"], &engine());
    assert_eq!(code, 0, "{err}");
}

#[test]
fn a_changed_font_fails_the_check_naming_it() {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("gen-msdf");
    let _ = std::fs::remove_dir_all(&dir);
    let root = dir.join("engine");
    assert!(std::fs::create_dir_all(&root).is_ok());
    let fonts = dir.join("client/src/assets/fonts");
    copy_dir(&engine().join("../client/src/assets/fonts"), &fonts);
    copy_dir(
        &engine().join("../client/src/assets/msdf/latin"),
        &dir.join("client/src/assets/msdf/latin"),
    );
    let font = fonts.join("jetbrains-mono-latin-wght-normal.woff2");
    let Ok(mut bytes) = std::fs::read(&font) else {
        panic!("{}", font.display())
    };
    let last = bytes.len() - 1;
    bytes[last] ^= 0x01;
    assert!(std::fs::write(&font, &bytes).is_ok());
    let (code, err) = xtask(&["gen-msdf", "--check"], &root);
    assert_eq!(code, 1, "{err}");
    assert!(
        err.contains("jetbrains-mono-latin-wght-normal.woff2"),
        "{err}"
    );
    assert!(!err.contains("inter-latin-wght-normal.woff2"), "{err}");
}

#[test]
fn atlases_fit_their_budget() {
    let dir = engine().join("../client/src/assets/msdf/latin");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        panic!("no atlases in {}", dir.display())
    };
    let mut total = 0usize;
    let mut files = 0;
    for e in entries.flatten() {
        let Ok(bytes) = std::fs::read(e.path()) else {
            continue;
        };
        total += xtask::msdf::brotli_len(&bytes);
        files += 1;
    }
    assert!(files >= 4, "{files} atlas files");
    assert!(total <= 250_000, "{total} bytes under Brotli");
}

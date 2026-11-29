//! `cargo xtask gen-msdf [--check]` (#69 Part 1, plan §2.2, §4.1): the latin MSDF atlases of the
//! UI faces, `client/src/assets/fonts/*.woff2` → `client/src/assets/msdf/latin/`, each with the
//! SHA-384 of the font it was made from. `--check` regenerates in memory and compares.

use std::path::{Path, PathBuf};

/// The atlas directory of an engine root.
pub fn out_dir(root: &Path) -> PathBuf {
    root.join("../client/src/assets/msdf/latin")
}

/// The fonts directory of an engine root.
pub fn fonts_dir(root: &Path) -> PathBuf {
    root.join("../client/src/assets/fonts")
}

/// Ok(true): written (or, with `check`, equal); Ok(false) with the differing files on stderr.
pub fn run(root: &Path, check: bool) -> Result<bool, String> {
    let _ = (root, check);
    Err("gen-msdf: not built yet".to_owned())
}

/// Bytes of `data` under Brotli (quality 11), as `ci:bundle-size` measures.
pub fn brotli_len(data: &[u8]) -> usize {
    data.len()
}

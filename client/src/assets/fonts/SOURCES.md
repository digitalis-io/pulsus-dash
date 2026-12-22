# Font sources

Self-hosted WOFF2 files (VL-010, ADR-0014 §1), made by `tools/fonts/slim.py` from the npm packages
below. They are not npm dependencies of the client: the files are committed and imported by
`styles/fonts.css`.

| File | Package | Version | Licence | SHA-256 |
|---|---|---|---|---|
| `inter-latin-wght-normal.woff2` | `@fontsource-variable/inter` | 5.3.0 | OFL-1.1 (`OFL-Inter.txt`) | `754e711db6bf31d637d1b7bb6a35a0f598b90e5c236a843fa4d24bc4e17bff24` |
| `jetbrains-mono-latin-wght-normal.woff2` | `@fontsource-variable/jetbrains-mono` | 5.3.0 | OFL-1.1 (`OFL-JetBrainsMono.txt`) | `79a3289fe23cf9e29b699a2f7ad1874d39dc636c99db88fd06b99fbcb59c4614` |

Verify with `sha256sum src/assets/fonts/*.woff2`.

**Changed from the packages' files (#810):** the weights below 400 and the glyphs' names are gone,
nothing else. The packages' files have the SHA-256
`3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62` (Inter) and
`18be452724bfdc236c074ca94a249a7f41a86752c7d04ab258ce9ed5651f6a7e` (JetBrains Mono), which the tool
checks. Both licences allow modified versions under the same licence, and neither reserves a font
name, so the names stay; the copyright and licence entries are still in the files.

## Fallback faces (engine text, #69 Part 1)

The chart engine's text falls back, per cluster, to these faces when the UI face lacks a glyph
(`docs/client/engine-text.md`): Noto Sans, Noto Sans Symbols 2, Noto Sans Math, then the face of the
cluster's script. They are loaded lazily, verified by the asset manifest like every asset (T03 §7.3),
and never used by the DOM. `cargo xtask gen-fallback --src DIR` writes them from the sources below
(OFL-1.1, the Noto project's unhinted TTFs and Google Fonts' Noto Sans JP): every table but the
hinting, bitmap and math-layout ones, as a WOFF2 with the null transform; Noto Sans Math keeps the
outlines of its operators, technical signs and arrows, and Noto Sans CJK those of
`engine/xtask/data/cjk-subset.txt` (JIS X 0208 level 1 kanji, kana, CJK punctuation, the fullwidth
forms). Hangul and the Chinese characters outside that list draw the last-resort box.

| File | Source | Source SHA-256 | Licence | SHA-256 |
|---|---|---|---|---|
| `fallback/noto-sans.woff2` | Noto project, unhinted `NotoSans-Regular.ttf` | `f3961a9cde016d41a4879aecda1474d3a36d6bf54fa0e4643de029cc2248b0e8` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `5f7c2fc306bfa766652a6ecb1ad157efd48f6b5c4ef72bc3f05efb83c50656e5` |
| `fallback/noto-sans-symbols-2.woff2` | Noto project, unhinted `NotoSansSymbols2-Regular.ttf` | `c4a0a80f0041ce4be81e2478faad22776d23edb98ae3f0d19bd37044820ecf9d` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `b080fa2c16ae1384238e83588b5cfeb52d78a3e46bdc7d38ce4489a691d6d3d1` |
| `fallback/noto-sans-math.woff2` | Noto project, unhinted `NotoSansMath-Regular.ttf` | `b127e84699212b6b2ef50aff58e0ebebeec04ffe6db1b9eb9e209c8c3d97b4aa` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `00fa021ff2308942a2494aa0f44cc18ab21f070833077e22c623e082ebbd8522` |
| `fallback/noto-sans-cjk.woff2` | Google Fonts, `ofl/notosansjp/NotoSansJP[wght].ttf` | `c2f3b4d463500a2ddcd3849cded1fceeb9fd6d1c32e6cbecd568453ba50fc68f` | OFL-1.1 (`fallback/OFL-NotoSansJP.txt`) | `94211eea44a3a625747ad8f2b103069caa56b9df8e32fcae62edf99908111201` |
| `fallback/noto-sans-arabic.woff2` | Noto project, unhinted `NotoSansArabic-Regular.ttf` | `bd86ca02f087d7f3c3788ba458fb6b73744c7639ed276b8d870dba6def6c40d0` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `cd81c991b810fa546ce2cebbea52518f439965398afd3e136f72c7523a160c9a` |
| `fallback/noto-sans-hebrew.woff2` | Noto project, unhinted `NotoSansHebrew-Regular.ttf` | `04272f5600d0ec816d31d0df73b23aa8d3501ea359ebe820da31c11ffcf00853` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `1813291256e903d91881a7044e5ee4aaec589693b98ce9902bf55cb02a056fd7` |
| `fallback/noto-sans-devanagari.woff2` | Noto project, unhinted `NotoSansDevanagari-Regular.ttf` | `9c7d935139ea6a1e6ad9dbac4f6d27ece1e04bca8123c8888d00a0f9df4724cd` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `a7b7a09c9332ea4a0310e5f11f92910a18727c917db477522dfacd42d5cc7087` |
| `fallback/noto-sans-thai.woff2` | Noto project, unhinted `NotoSansThai-Regular.ttf` | `d4303fe9c63ebb72759ca8b6d2040c8ae81689f7d08d7b91c656154382b49313` | OFL-1.1 (`fallback/OFL-Noto.txt`) | `c53f6165a791d679b292add13fbe2695b58d71b8048d90139ac05dc3c84e6c23` |

The latin MSDF atlases of the two UI faces (`src/assets/msdf/latin/`) are generated from the files
above by `cargo xtask gen-msdf`; each atlas records its font's SHA-384, checked at boot.

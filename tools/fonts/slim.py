#!/usr/bin/env python3
"""tools/fonts/slim.py (#810): the two UI faces without the data nothing in the app can draw.

    python3 tools/fonts/slim.py SRC_DIR            write client/src/assets/fonts/{face}.woff2
    python3 tools/fonts/slim.py SRC_DIR --check    rebuild in memory and compare byte for byte

SRC_DIR holds the two files as their npm packages ship them (client/src/assets/fonts/SOURCES.md);
their SHA-256 is checked first. Needs fonttools 4.69.1 and brotli 1.2.1, which are not dependencies
of the client or of its build: the result is committed.

Left out: the weights below 400 (the app's lightest, `font.weight` in design/tokens.toml; the
maximum stays, because `bolder` inside bold text asks for 900) and the glyphs' names. Every glyph
with its number, character, OpenType feature, kerning pair and ligature stays, and so do the
font-wide metrics, which size a text field that has no CSS width. The outlines and advances of every
glyph from 400 up and those metrics are compared with the source's, exactly, before anything is
written.

Exit: 0 written or identical; 1 --check found a differing file; 2 usage or an error.
"""

from __future__ import annotations

import hashlib
import io
import sys
from pathlib import Path

import brotli
import fontTools
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

FONTTOOLS, BROTLI = "4.69.1", "1.2.1"
OUT = Path(__file__).resolve().parents[2] / "client/src/assets/fonts"
MIN = 400
# file -> SHA-256 of the package's file
FACES = {
    "inter-latin-wght-normal.woff2": "3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62",
    "jetbrains-mono-latin-wght-normal.woff2": "18be452724bfdc236c074ca94a249a7f41a86752c7d04ab258ce9ed5651f6a7e",
}


# Tables of font-wide metrics -> their fields that belong to the file, not the design.
METRICS = {"head": {"checkSumAdjustment"}, "hhea": set(), "OS/2": set(), "post": {"formatType"}}


class FontError(Exception):
    pass


def open_font(data: bytes) -> TTFont:
    # recalcBBoxes would take the font's box and widest advance from the glyphs that are left.
    return TTFont(io.BytesIO(data), recalcBBoxes=False, recalcTimestamp=False)


def metrics(font: TTFont) -> dict:
    out = {}
    for table, own in METRICS.items():
        for field, value in vars(font[table]).items():
            if field in own or field in ("tableTag", "extraNames", "mapping", "glyphOrder"):
                continue
            out[table, field] = vars(value) if hasattr(value, "__dict__") else value
    return out


def slim(data: bytes) -> bytes:
    font = open_font(data)
    # The deltas towards heavier weights as the source has them: the instancer rounds some again.
    kept = {
        g: [v for v in vs if v.axes["wght"][1] > 0] for g, vs in font["gvar"].variations.items()
    }
    top = font["fvar"].axes[0].maxValue
    average = font["OS/2"].xAvgCharWidth
    font = instantiateVariableFont(font, {"wght": (MIN, MIN, top)})
    font["gvar"].variations = kept
    font["OS/2"].xAvgCharWidth = average
    font["post"].formatType = 3.0
    font.flavor = "woff2"
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()


def drawn(font: TTFont, weight: float) -> list:
    glyphs = font.getGlyphSet(location={"wght": weight})
    out = []
    for g in font.getGlyphOrder():
        pen = DecomposingRecordingPen(glyphs)
        glyphs[g].draw(pen)
        out.append((pen.value, glyphs[g].width))
    return out


def verify(file: str, source: bytes, result: bytes) -> None:
    a, b = open_font(source), open_font(result)
    b.setGlyphOrder(a.getGlyphOrder())  # numbers, not names: `b` has none
    ma, mb = metrics(a), metrics(b)
    differ = [f"{t}.{f}" for t, f in ma.keys() | mb.keys() if ma.get((t, f)) != mb.get((t, f))]
    if differ:
        raise FontError(f"{file}: the font-wide metrics differ: {', '.join(sorted(differ))}")
    if a.getBestCmap() != b.getBestCmap():
        raise FontError(f"{file}: the characters differ")
    for t in ("GSUB", "GPOS"):
        fa, fb = ([r.FeatureTag for r in f[t].table.FeatureList.FeatureRecord] for f in (a, b))
        if fa != fb:
            raise FontError(f"{file}: the {t} features differ")
    top = int(a["fvar"].axes[0].maxValue)
    for weight in range(MIN, top + 1, 50):
        if drawn(a, weight) != drawn(b, weight):
            raise FontError(f"{file}: a glyph differs at weight {weight}")


def main(argv: list[str]) -> int:
    args = [a for a in argv if a != "--check"]
    if len(args) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    if (fontTools.version, brotli.__version__) != (FONTTOOLS, BROTLI):
        raise FontError(f"needs fonttools {FONTTOOLS} and brotli {BROTLI}")
    differ = 0
    for file, sha in FACES.items():
        source = (Path(args[0]) / file).read_bytes()
        if hashlib.sha256(source).hexdigest() != sha:
            raise FontError(f"{file}: not the file SOURCES.md names")
        result = slim(source)
        verify(file, source, result)
        if "--check" not in argv:
            (OUT / file).write_bytes(result)
        elif (OUT / file).read_bytes() != result:
            differ = 1
            print(f"fonts: {file} differs from the rebuild")
            continue
        print(f"{file}: {len(source)} -> {len(result)} bytes, sha256 {hashlib.sha256(result).hexdigest()}")
    return differ


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (FontError, OSError) as e:
        print(f"fonts: {e}", file=sys.stderr)
        sys.exit(2)

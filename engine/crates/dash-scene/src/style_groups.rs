//! The styles of a panel's series (#565, ADR-0090; T27-006, T27-010, T28-001): each series' own
//! style, and the series drawn together. A port of the client's `vis/style.ts` (`styleFor`,
//! `styleGroups`, `plainOf`); both read `engine/fixtures/style-groups.json`.

use std::borrow::Cow;

use dash_wire::{Chunk, ChunkId};

use crate::draw_style::{DEFAULT_POINT_SIZE, PointsMode};
use crate::spec::LineSpec;
use crate::style::{Fill, FillValue, Gradient, LineStyle};

/// Series drawn together: one axis, one style; `series` are their indices, ascending.
#[derive(Clone, Debug, PartialEq)]
pub struct StyleGroup {
    /// On the second axis in use (the right one, but for a late left group in 3D).
    pub second: bool,
    pub style: LineStyle,
    pub series: Vec<usize>,
}

/// Whether any series of `spec` has a style of its own.
pub fn has_own(spec: &LineSpec) -> bool {
    spec.series_style.values().any(|s| s.own.is_some())
}

/// How a second-axis series without an own style is drawn (T27-010): a plain line of the panel's
/// width (the token's when that is 0), stack, transform and missing data; no fill, no points.
pub fn plain_of(s: &LineStyle) -> LineStyle {
    LineStyle {
        fill: Fill::None,
        stack: s.stack.clone(),
        points: PointsMode::Never,
        width: s.width.filter(|w| *w > 0.0),
        negate_y: s.negate_y,
        nulls: s.nulls,
        gap_above_ms: s.gap_above_ms,
        ..LineStyle::default()
    }
}

/// The style the series `key` is drawn with: its own; else the panel's, or the plain line on the
/// `second` axis in use.
pub fn style_for(spec: &LineSpec, key: u64, second: bool) -> Cow<'_, LineStyle> {
    let own = spec
        .series_style
        .get(&format!("{key:016x}"))
        .and_then(|s| s.own.as_ref());
    match own {
        Some(s) => Cow::Borrowed(s),
        None if second => Cow::Owned(plain_of(&spec.style)),
        None => Cow::Borrowed(&spec.style),
    }
}

/// `s` with every default written out: equal ones draw the same.
fn written(s: &LineStyle) -> LineStyle {
    LineStyle {
        width: Some(s.width.unwrap_or(f64::from(dash_tokens::size::CHART_LINE))),
        point_size: Some(s.point_size.unwrap_or(DEFAULT_POINT_SIZE)),
        gap_above_ms: crate::interpolation::gap_above_of(s),
        ..s.clone()
    }
}

/// The series `keys` (in legend order) by axis (`second`) and style, in drawing order: the first
/// axis before the second, then the group its axis draws without an own style, then by first
/// series. An own style equal to its axis's joins that group.
pub fn style_groups(
    spec: &LineSpec,
    keys: &[u64],
    second: impl Fn(usize) -> bool,
) -> Vec<StyleGroup> {
    if spec.series_style.is_empty() {
        return vec![StyleGroup {
            second: false,
            style: spec.style.clone(),
            series: (0..keys.len()).collect(),
        }];
    }
    let base = [written(&spec.style), written(&plain_of(&spec.style))];
    // (rank, its written style, the group)
    let mut out: Vec<(u8, LineStyle, StyleGroup)> = Vec::new();
    for (i, key) in keys.iter().enumerate() {
        let on = second(i);
        let style = style_for(spec, *key, on);
        let w = written(&style);
        let found = out.iter_mut().find(|(_, k, g)| g.second == on && *k == w);
        if let Some((.., g)) = found {
            g.series.push(i);
            continue;
        }
        let rank = 2 * u8::from(on) + u8::from(w != base[usize::from(on)]);
        let g = StyleGroup {
            second: on,
            style: style.into_owned(),
            series: vec![i],
        };
        out.push((rank, w, g));
    }
    // Stable: the groups of a rank stay by their first series.
    out.sort_by_key(|(rank, ..)| *rank);
    out.into_iter().map(|(.., g)| g).collect()
}

/// An FNV-1a hash of `words` (cache keys and chunk ids).
pub(crate) fn hash_words(words: impl IntoIterator<Item = u64>) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for w in words {
        for byte in w.to_le_bytes() {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    h
}

/// What of `spec`'s own styles changes the values drawn (a stack, the negative-Y transform, the
/// missing data; T27-002, T27-004, T27-005), as a cache key; 0 without any own style.
pub fn own_values_key(spec: &LineSpec) -> u64 {
    use crate::interpolation::{Nulls, gap_above_of};
    use crate::style::StackMode;
    if !has_own(spec) {
        return 0;
    }
    let words = spec.series_style.iter().flat_map(|(key, s)| {
        let mut w = Vec::new();
        if let Some(o) = &s.own {
            w.extend(key.bytes().map(u64::from));
            match &o.stack {
                None => w.push(0),
                Some(st) => {
                    w.push(match st.mode {
                        StackMode::Normal => 1,
                        StackMode::Percent => 2,
                        StackMode::Band => 3,
                    });
                    w.extend(st.group.bytes().map(u64::from));
                }
            }
            w.push(u64::from(o.negate_y));
            match o.nulls {
                Nulls::Gap => w.push(0),
                Nulls::Zero => w.push(1),
                Nulls::Connect { below_ms } => {
                    w.extend([2, below_ms.unwrap_or(f64::INFINITY).to_bits()]);
                }
            }
            w.push(gap_above_of(o).unwrap_or(f64::NAN).to_bits());
        }
        w
    });
    hash_words(words).max(1)
}

/// The id of the chunk holding the series `idx` of the chunk `parent`.
pub(crate) fn group_id(parent: ChunkId, idx: &[usize]) -> ChunkId {
    let h = hash_words(std::iter::once(parent.0).chain(idx.iter().map(|s| *s as u64)));
    ChunkId(h)
}

/// The series `idx` of `c`, in that order, as a chunk of their own.
pub(crate) fn group_chunk(c: &Chunk, idx: &[usize]) -> Chunk {
    crate::forms::subset_as(c, idx, group_id(c.id, idx))
}

impl LineSpec {
    /// What draws one group of the spec: its settings with `style`, without the per-series maps but their colours.
    /// The steps and the colour source are the first axis's (T27-007, T30-004): on the `second`
    /// one a `scheme` fill fades as `opacity`.
    pub(crate) fn of_group(&self, style: &LineStyle, second: bool) -> Self {
        let mut style = style.clone();
        if second
            && let Fill::Value(FillValue {
                gradient: g @ Gradient::Scheme,
                ..
            }) = &mut style.fill
        {
            *g = Gradient::Opacity;
        }
        Self {
            style,
            area: self.area,
            thresholds: if second {
                Vec::new()
            } else {
                self.thresholds.clone()
            },
            threshold_display: self.threshold_display,
            threshold_direction: self.threshold_direction,
            colour_by: self.colour_by.filter(|_| !second),
            colour_domain: self.colour_domain,
            band_patterns: self.band_patterns && !second,
            glow: self.glow,
            colours: self.colours.clone(),
            max_series: self.max_series,
            ..Self::new(self.unit.clone())
        }
    }
}

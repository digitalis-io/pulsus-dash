//! The field resolver and the field format (#421; VIZ-057, T28-001 to T28-003, T28-006): the
//! image of the client's `client/src/vis/fields.ts` `resolveFields` and `formatField`, held equal
//! by the shared corpus `api/fixtures/field-config/` (`resolve.json`, `format.json`, `regex.json`).
//!
//! A field is one series of a line or one tile of a stat. Its properties are, lowest first: the
//! panel unit (`vis.unit`, rated per the field's own ref, T22-017), a stat's `options.min`/`max`,
//! `vis.fields.defaults` (min and max on a line only), then every override whose matcher selects
//! the field, in list order. Matchers read normalised names (U+000A, U+000D, U+2028 and U+2029 as a
//! space): `name` the shown name or the label text, `regex` a full match of the shown name with the
//! portable subset (`regex`, linear; `\d \D \w \W` rewritten as ASCII classes; a subject over 256
//! code points never matches; a pattern that does not compile matches nothing), `type`, `query`.

use std::collections::BTreeMap;

use dash_units::{Prefix, TimeBase, Unit, format_tick, format_value};
use serde_json::Value;

/// A regex subject over this many code points never matches.
pub const MAX_SUBJECT: usize = 256;

/// The ref and rate of the query that produced a field.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldSource {
    #[serde(rename = "ref")]
    pub query_ref: String,
    pub rate_applied: bool,
}

/// One field of a panel's result, as the matchers read it.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldInfo {
    pub key: String,
    pub shown_name: String,
    pub label_text: String,
    pub labels: BTreeMap<String, String>,
    #[serde(rename = "type")]
    pub field_type: String,
    pub source: FieldSource,
}

/// Where a line field is drawn (T27-006).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisPlacement {
    Left,
    Right,
    Hidden,
}

/// A field's resolved properties (the TS `ResolvedField`).
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedField {
    pub key: String,
    pub unit: Unit,
    pub decimals: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub no_value: Option<String>,
    pub display_name: String,
    pub axis_placement: AxisPlacement,
    pub placement_set: bool,
    pub matched_by: Vec<usize>,
}

/// A field's value format (the seam's `FieldFormat`, ADR-0071).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldFormat {
    pub unit: Unit,
    pub decimals: Option<f64>,
    pub no_value: Option<String>,
}

/// `s` with each line terminator (U+000A, U+000D, U+2028, U+2029) as a space.
pub fn normalise_name(s: &str) -> String {
    s.chars()
        .map(|c| {
            if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                c
            }
        })
        .collect()
}

/// A field value's text (TS `formatField`): a missing value (None or NaN) is the field's
/// `no_value`, else `missing`; with decimals that many fraction digits after the unit's scaling,
/// without the unit's three significant digits.
pub fn format_field(v: Option<f64>, f: &FieldFormat, missing: &str) -> String {
    match v {
        Some(x) if !x.is_nan() => match f.decimals {
            None => format_value(x, &f.unit),
            Some(d) => format_tick(x, &f.unit, Some(d)),
        },
        _ => f.no_value.clone().unwrap_or_else(|| missing.to_owned()),
    }
}

/// The runtime unit of a stored `PanelUnit` (TS `unitOf`): custom is its suffix, an unknown id none.
fn unit_of(stored: &Value) -> Unit {
    let suffix = |s: &str| Unit::Suffix {
        suffix: s.to_owned(),
    };
    let bytes = |prefix, per_second| Unit::Bytes { prefix, per_second };
    let bits = |prefix, per_second| Unit::Bits { prefix, per_second };
    let time = |base| Unit::Time { base };
    match stored["id"].as_str().unwrap_or_default() {
        "custom" => suffix(stored["suffix"].as_str().unwrap_or_default()),
        "none" => Unit::Plain,
        "seconds" => time(TimeBase::S),
        "milliseconds" => time(TimeBase::Ms),
        "microseconds" => time(TimeBase::Us),
        "nanoseconds" => time(TimeBase::Ns),
        "bytes" => bytes(None, false),
        "bytesSI" => bytes(Some(Prefix::Si), false),
        "bits" => bits(Prefix::Si, false),
        "bitsIEC" => bits(Prefix::Iec, false),
        "perSecond" => suffix("/s"),
        "reqPerSecond" => suffix("req/s"),
        "bytesPerSecond" => bytes(None, true),
        "bytesSIPerSecond" => bytes(Some(Prefix::Si), true),
        "bitsPerSecond" => bits(Prefix::Si, true),
        "bitsIECPerSecond" => bits(Prefix::Iec, true),
        "percent" => Unit::Percent,
        "percentUnit" => Unit::Percentunit,
        _ => Unit::None,
    }
}

/// T22-017 (TS `rated`): none is `/s`; a suffix gains `/s`; bytes and bits are per second.
fn rated(u: Unit) -> Unit {
    match u {
        Unit::None => Unit::Suffix {
            suffix: "/s".into(),
        },
        Unit::Suffix { suffix } if !suffix.ends_with("/s") => Unit::Suffix {
            suffix: format!("{suffix}/s"),
        },
        Unit::Bytes { prefix, .. } => Unit::Bytes {
            prefix,
            per_second: true,
        },
        Unit::Bits { prefix, .. } => Unit::Bits {
            prefix,
            per_second: true,
        },
        other => other,
    }
}

/// The panel's value unit (TS `panelUnits(…).value` on a line or stat).
fn panel_unit(vis: &Value, rate: bool) -> Unit {
    let u = vis.get("unit").map_or(Unit::None, unit_of);
    if rate { rated(u) } else { u }
}

/// JavaScript's `\s`.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// The `{{ name }}` placeholder at the start of `s`: its label name and length in chars.
fn placeholder(s: &[char]) -> Option<(String, usize)> {
    if s.first() != Some(&'{') || s.get(1) != Some(&'{') {
        return None;
    }
    let mut j = 2;
    while s.get(j).copied().is_some_and(js_space) {
        j += 1;
    }
    let start = j;
    if !s
        .get(j)
        .is_some_and(|c| c.is_ascii_alphabetic() || *c == '_')
    {
        return None;
    }
    while s
        .get(j)
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
    {
        j += 1;
    }
    let name: String = s.get(start..j)?.iter().collect();
    while s.get(j).copied().is_some_and(js_space) {
        j += 1;
    }
    (s.get(j) == Some(&'}') && s.get(j + 1) == Some(&'}')).then_some((name, j + 2))
}

/// TS `renderLegendFormat`: each `{{label}}` replaced by the label's value, '' when absent.
fn render_legend_format(format: &str, labels: &BTreeMap<String, String>) -> String {
    let chars: Vec<char> = format.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while let Some(c) = chars.get(i) {
        if let Some((name, len)) = chars.get(i..).and_then(placeholder) {
            out.push_str(labels.get(&name).map_or("", String::as_str));
            i += len;
        } else {
            out.push(*c);
            i += 1;
        }
    }
    out
}

/// A portable pattern in Rust's syntax: `\d \D \w \W` as ASCII classes (inside a class, their
/// ranges), `\/` as `/`; every other character as it is.
fn rust_pattern(p: &str) -> String {
    let mut out = String::new();
    let mut in_class = false;
    let mut class_start = false;
    let mut chars = p.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            let Some(e) = chars.next() else {
                out.push(c);
                break;
            };
            class_start = false;
            let class = match (in_class, e) {
                (false, 'd') => "[0-9]",
                (false, 'D') => "[^0-9]",
                (false, 'w') => "[0-9A-Za-z_]",
                (false, 'W') => "[^0-9A-Za-z_]",
                (true, 'd') => "0-9",
                (true, 'w') => "0-9A-Za-z_",
                (_, '/') => "/",
                _ => {
                    out.push('\\');
                    out.push(e);
                    continue;
                }
            };
            out.push_str(class);
            continue;
        }
        match c {
            '[' if !in_class => {
                in_class = true;
                class_start = true;
                out.push(c);
                continue;
            }
            '^' if class_start => {
                out.push(c);
                continue;
            }
            ']' if in_class && !class_start => in_class = false,
            _ => {}
        }
        class_start = false;
        out.push(c);
    }
    out
}

/// The compiled full match of a portable pattern, or None when it does not compile.
fn compile(pattern: &str) -> Option<regex::Regex> {
    regex::Regex::new(&format!("^(?:{})$", rust_pattern(pattern))).ok()
}

/// One override's matcher, compiled.
#[derive(Debug)]
enum Matcher {
    Name(String),
    Regex(Option<regex::Regex>),
    Type(String),
    Query(String),
    Nothing,
}

fn matcher(m: &Value) -> Matcher {
    let text = |k: &str| m[k].as_str().map(str::to_owned);
    match m["by"].as_str() {
        Some("name") => {
            text("name").map_or(Matcher::Nothing, |n| Matcher::Name(normalise_name(&n)))
        }
        Some("regex") => Matcher::Regex(text("pattern").and_then(|p| compile(&p))),
        Some("type") => text("type").map_or(Matcher::Nothing, Matcher::Type),
        Some("query") => text("ref").map_or(Matcher::Nothing, Matcher::Query),
        _ => Matcher::Nothing,
    }
}

fn selects(m: &Matcher, f: &FieldInfo, shown: &str, label: &str) -> bool {
    match m {
        Matcher::Name(n) => n == shown || n == label,
        Matcher::Regex(Some(re)) => shown.chars().count() <= MAX_SUBJECT && re.is_match(shown),
        Matcher::Type(t) => *t == f.field_type,
        Matcher::Query(r) => *r == f.source.query_ref,
        Matcher::Regex(None) | Matcher::Nothing => false,
    }
}

fn placement(v: &Value) -> Option<AxisPlacement> {
    match v.as_str() {
        Some("left") => Some(AxisPlacement::Left),
        Some("right") => Some(AxisPlacement::Right),
        Some("hidden") => Some(AxisPlacement::Hidden),
        _ => None,
    }
}

/// Every field's resolved properties (TS `resolveFields`, T28-001): see the crate comment. `vis`
/// is the panel's `vis` JSON, `kind` `line` or `stat`.
pub fn resolve_fields(vis: &Value, kind: &str, fields: &[FieldInfo]) -> Vec<ResolvedField> {
    let line = kind == "line";
    let cfg = &vis["fields"];
    let d = &cfg["defaults"];
    let overrides: Vec<(&Value, Matcher)> = cfg["overrides"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| (&o["set"], matcher(&o["match"])))
        .collect();
    let (base_min, base_max) = if line {
        (d["min"].as_f64(), d["max"].as_f64())
    } else {
        (
            vis["options"]["min"].as_f64(),
            vis["options"]["max"].as_f64(),
        )
    };
    fields
        .iter()
        .map(|f| {
            let rate = f.source.rate_applied;
            let mut r = ResolvedField {
                key: f.key.clone(),
                unit: panel_unit(vis, rate),
                decimals: d["decimals"].as_f64(),
                min: base_min,
                max: base_max,
                no_value: d["noValue"].as_str().map(str::to_owned),
                display_name: f.shown_name.clone(),
                axis_placement: AxisPlacement::Left,
                placement_set: false,
                matched_by: Vec::new(),
            };
            let shown = normalise_name(&f.shown_name);
            let label = normalise_name(&f.label_text);
            for (i, (set, m)) in overrides.iter().enumerate() {
                if !selects(m, f, &shown, &label) {
                    continue;
                }
                r.matched_by.push(i);
                if let Some(u) = set.get("unit") {
                    r.unit = if rate { rated(unit_of(u)) } else { unit_of(u) };
                }
                if let Some(x) = set["decimals"].as_f64() {
                    r.decimals = Some(x);
                }
                if let Some(x) = set["min"].as_f64() {
                    r.min = Some(x);
                }
                if let Some(x) = set["max"].as_f64() {
                    r.max = Some(x);
                }
                if let Some(x) = set["noValue"].as_str() {
                    r.no_value = Some(x.to_owned());
                }
                if let Some(x) = set["displayName"].as_str() {
                    r.display_name = render_legend_format(x, &f.labels);
                }
                if line && let Some(p) = placement(&set["axisPlacement"]) {
                    r.axis_placement = p;
                    r.placement_set = true;
                }
            }
            r
        })
        .collect()
}

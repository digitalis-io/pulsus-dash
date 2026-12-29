//! The field resolver and the field format (#421; VIZ-057, T28-001 to T28-003, T28-006): the
//! image of the client's `client/src/vis/fields.ts` `resolveFields` and `formatField`, held equal
//! by the shared corpus `api/fixtures/field-config/` (`resolve.json`, `format.json`, `regex.json`).
//!
//! A field is one series of a line or one tile of a stat. Its properties are, lowest first: the
//! panel unit (`vis.unit`, rated per the field's own ref, T22-017), a stat's `options.min`/`max`,
//! `vis.fields.defaults` (min and max on a line only), then every override whose matcher selects
//! the field, in list order. Matchers read normalised names (U+000A, U+000D, U+2028 and U+2029 as a
//! space): `name` the shown name or the label text, `regex` a full match of the shown name with the
//! portable subset (`regex`, linear; R1 to R6 checked first, so a stored pattern outside the subset
//! matches nothing in every engine; `\d \D \w \W` rewritten as ASCII classes; a subject over 256
//! code points never matches), `type`, `query`.

use std::collections::BTreeMap;

use dash_units::{Prefix, TimeBase, Unit, format_tick, format_value};
use serde_json::{Map, Value};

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
    /// A line series' own style (#565): the option keys its overrides set, merged one by one.
    #[serde(default)]
    pub style: Option<Map<String, Value>>,
    /// 0..7: a colour of its own (board spec v42, T28-004).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colour: Option<u8>,
    /// Its colour is its value's on its scale, in place of one of its own (board spec v45, T28-004).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_value: bool,
    /// What its values show (board spec v43, T28-005): the last override's list, else the defaults'.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mappings: Vec<FieldMapping>,
    /// Thresholds of its own as they are stored (board spec v44, T28-003): the last override's; `None`: the
    /// panel's judge it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thresholds: Option<Thresholds>,
}

/// A panel's or a field's threshold steps, as they are stored (board spec v44).
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct Thresholds {
    pub direction: String,
    /// `percent`: the steps are percents of the field's limits; `None`: values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub steps: Vec<ThresholdStep>,
}

/// One step of [`Thresholds`].
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct ThresholdStep {
    pub value: f64,
    pub state: String,
    pub label: String,
}

/// What a [`FieldMapping`] matches: exactly the members of its kind, checked when it is stored.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct FieldMatch {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gte: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lte: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
}

impl FieldMatch {
    /// Whether a finite `v` is what a value or a range says; a text and a pattern take no number.
    fn takes(&self, v: f64) -> bool {
        match self.kind.as_str() {
            "value" => self.value == Some(v),
            "range" => {
                self.gt.is_none_or(|x| v > x)
                    && self.gte.is_none_or(|x| v >= x)
                    && self.lt.is_none_or(|x| v < x)
                    && self.lte.is_none_or(|x| v <= x)
            }
            _ => false,
        }
    }
}

/// What one of a field's values shows (VIZ-141): a text, a colour or both.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct FieldMapping {
    #[serde(rename = "match")]
    pub matches: FieldMatch,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colour: Option<Value>,
}

/// The first of `mappings` that takes `v`; none takes a value that is missing, NaN or infinite
/// (TS `mappingOf`).
pub fn mapping_of(v: Option<f64>, mappings: &[FieldMapping]) -> Option<&FieldMapping> {
    let v = v.filter(|x| x.is_finite())?;
    mappings.iter().find(|m| m.matches.takes(v))
}

/// Whether `t` is a number as people write one: no exponent, and no leading zero, which an id has.
fn plain_number(t: &str) -> Option<f64> {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let rest = t.strip_prefix('-').unwrap_or(t);
    let (whole, fraction) = match rest.split_once('.') {
        Some((w, f)) => (w, Some(f)),
        None => (rest, None),
    };
    let plain =
        digits(whole) && (whole == "0" || !whole.starts_with('0')) && fraction.is_none_or(digits);
    if plain { t.parse().ok() } else { None }
}

/// For each of `texts`, the cells of a table's text column, the first of `mappings` that takes it
/// (TS `textLooks`, T28-005). An empty text is a missing label or an empty one, which no pattern
/// takes: only the empty `text` is about it.
pub fn text_looks<'a>(
    texts: &[&str],
    mappings: &'a [FieldMapping],
) -> Vec<Option<&'a FieldMapping>> {
    let programs: Vec<Option<regex::Regex>> = mappings
        .iter()
        .map(|m| match m.matches.kind.as_str() {
            "regex" => m.matches.pattern.as_deref().and_then(compile),
            _ => None,
        })
        .collect();
    texts
        .iter()
        .map(|text| {
            let number = plain_number(text);
            let subject = normalise_name(text);
            let subject_fits = !text.is_empty() && subject.chars().count() <= MAX_SUBJECT;
            mappings
                .iter()
                .zip(&programs)
                .find(|(m, program)| match m.matches.kind.as_str() {
                    "value" => number.is_some() && m.matches.value == number,
                    "text" => m.matches.text.as_deref() == Some(*text),
                    _ => subject_fits && program.as_ref().is_some_and(|p| p.is_match(&subject)),
                })
                .map(|(m, _)| m)
        })
        .collect()
}

/// The defaults' mappings that a column of texts takes: those about numbers are for the number
/// columns (TS `aboutTexts`, T28-005).
fn about_texts(m: Vec<FieldMapping>) -> Vec<FieldMapping> {
    m.into_iter()
        .filter(|m| matches!(m.matches.kind.as_str(), "text" | "regex"))
        .collect()
}

/// A stored list of mappings; `None` where it sets none.
fn mapping_list(v: &Value) -> Option<Vec<FieldMapping>> {
    serde_json::from_value(v.clone()).ok()
}

/// A field's value format (the seam's `FieldFormat`, ADR-0071).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldFormat {
    pub unit: Unit,
    pub decimals: Option<f64>,
    pub no_value: Option<String>,
    /// What its values show in place of the number (T28-005).
    #[serde(default)]
    pub mappings: Vec<FieldMapping>,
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
/// `no_value`, else `missing`; a mapped one its mapping's text (T28-005); with decimals that many fraction digits after the unit's scaling,
/// without the unit's three significant digits.
pub fn format_field(v: Option<f64>, f: &FieldFormat, missing: &str) -> String {
    if let Some(text) = mapping_of(v, &f.mappings).and_then(|m| m.text.clone()) {
        return text;
    }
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

/// The longest pattern, code points (R1), and the largest repeat bound (R5).
const MAX_PATTERN: usize = 200;
const MAX_REPEAT: u32 = 16;
/// The characters a backslash may escape outside a class (R3), and inside one.
const ESCAPES: &str = "dDwWtfv^$\\.*+?()[]{}|/";
const CLASS_ESCAPES: &str = "dwtfv^$\\.*+?()[]{}|/-";

fn terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// The length of `{n}`, `{n,}` or `{n,m}` at `r[i]` with n ≤ m ≤ 16 and no leading zero, or 0.
fn repeat_length(r: &[char], i: usize) -> usize {
    let mut j = i + 1;
    let num = |j: &mut usize| -> Option<u32> {
        let from = *j;
        while r.get(*j).is_some_and(char::is_ascii_digit) {
            *j += 1;
        }
        let len = *j - from;
        if len == 0 || len > 3 || (len > 1 && r.get(from) == Some(&'0')) {
            return None;
        }
        r.get(from..*j)?.iter().collect::<String>().parse().ok()
    };
    let Some(n) = num(&mut j).filter(|n| *n <= MAX_REPEAT) else {
        return 0;
    };
    if r.get(j) == Some(&',') {
        j += 1;
        if r.get(j) != Some(&'}') {
            match num(&mut j) {
                Some(m) if m <= MAX_REPEAT && m >= n => {}
                _ => return 0,
            }
        }
    }
    if r.get(j) == Some(&'}') { j + 1 - i } else { 0 }
}

/// The index after the class starting at `r[i]`, or None when R3 or R4 refuses it; an unclosed
/// class ends the pattern (the compile refuses it, R7).
fn class_end(r: &[char], i: usize) -> Option<usize> {
    let mut j = i + 1;
    if r.get(j) == Some(&'^') {
        j += 1;
    }
    if r.get(j) == Some(&']') {
        return None;
    }
    while let Some(&c) = r.get(j) {
        if terminator(c) || c == '[' {
            return None;
        }
        if c == '\\' {
            if !r.get(j + 1).is_some_and(|e| CLASS_ESCAPES.contains(*e)) {
                return None;
            }
            j += 2;
            continue;
        }
        if c == ']' {
            return Some(j + 1);
        }
        if matches!(c, '&' | '-' | '~') && r.get(j + 1) == Some(&c) {
            return None;
        }
        j += 1;
    }
    Some(r.len())
}

/// Whether R1 to R6 accept `p` (T28-002; the client's `syntaxIssue`, the server's
/// `portableSyntax`), plus the nested repetition R7 refuses (`a**`, `a{2}{3}`).
fn portable_syntax(p: &str) -> bool {
    let r: Vec<char> = p.chars().collect();
    if r.is_empty() || r.len() > MAX_PATTERN {
        return false;
    }
    let mut groups: Vec<bool> = Vec::new();
    let mut quantified_group = false;
    let mut after_repeat = false;
    let mut i = 0;
    while let Some(&c) = r.get(i) {
        if terminator(c) {
            return false;
        }
        let mut closed = false;
        let mut repeat = false;
        match c {
            '\\' => {
                if !r.get(i + 1).is_some_and(|e| ESCAPES.contains(*e)) {
                    return false;
                }
                i += 2;
            }
            '[' => match class_end(&r, i) {
                Some(end) => i = end,
                None => return false,
            },
            ']' | '}' => return false,
            '(' => {
                if r.get(i + 1) == Some(&'?') {
                    if r.get(i + 2) != Some(&':') {
                        return false;
                    }
                    i += 3;
                } else {
                    i += 1;
                }
                groups.push(false);
            }
            ')' => {
                if let Some(q) = groups.pop() {
                    if q && let Some(top) = groups.last_mut() {
                        *top = true;
                    }
                    quantified_group = q;
                    closed = true;
                }
                i += 1;
            }
            '*' | '+' | '?' | '{' => {
                let len = if c == '{' { repeat_length(&r, i) } else { 1 };
                if len == 0 || quantified_group || after_repeat {
                    return false;
                }
                if let Some(top) = groups.last_mut() {
                    *top = true;
                }
                i += len;
                if r.get(i) == Some(&'?') {
                    i += 1;
                }
                repeat = true;
            }
            _ => i += 1,
        }
        if !closed {
            quantified_group = false;
        }
        after_repeat = repeat;
    }
    true
}

/// The compiled full match of a portable pattern, or None when the portable rules refuse it or
/// it does not compile: a stored pattern outside the subset matches nothing, as in the browser.
fn compile(pattern: &str) -> Option<regex::Regex> {
    if !portable_syntax(pattern) {
        return None;
    }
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

/// The index, 0..7, of a stored colour (T28-004): its token is `series-1` to `series-8`.
fn colour_index(c: &Value) -> Option<u8> {
    let n = c["token"].as_str()?.strip_prefix("series-")?;
    // One digit, as the validators take it: neither `01` nor `+1`.
    let at = ["1", "2", "3", "4", "5", "6", "7", "8"]
        .iter()
        .position(|x| *x == n)?;
    u8::try_from(at).ok()
}

/// Whether a stored colour is its value's on its scale (T28-004).
fn by_value(c: &Value) -> bool {
    c["mode"].as_str() == Some("value")
}

/// Every field's resolved properties (TS `resolveFields`, T28-001): see the crate comment. `vis`
/// is the panel's `vis` JSON, `kind` `line`, `stat` or `table`.
pub fn resolve_fields(vis: &Value, kind: &str, fields: &[FieldInfo]) -> Vec<ResolvedField> {
    let line = kind == "line";
    let bargauge = vis["kind"] == "bargauge";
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
                style: None,
                colour: if kind == "stat" || bargauge {
                    colour_index(&d["colour"])
                } else {
                    None
                },
                by_value: bargauge && by_value(&d["colour"]),
                mappings: {
                    let all = mapping_list(&d["mappings"]).unwrap_or_default();
                    if f.field_type == "string" {
                        about_texts(all)
                    } else {
                        all
                    }
                },
                thresholds: None,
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
                if let Some(c) = colour_index(&set["colour"]) {
                    r.colour = Some(c);
                    r.by_value = false;
                } else if by_value(&set["colour"]) {
                    r.colour = None;
                    r.by_value = true;
                }
                if let Some(list) = mapping_list(&set["mappings"]) {
                    r.mappings = list;
                }
                if let Some(own) = set
                    .get("thresholds")
                    .and_then(|t| serde_json::from_value::<Thresholds>(t.clone()).ok())
                {
                    r.thresholds = Some(own);
                }
                if line && let Some(own) = set["style"].as_object() {
                    let style = r.style.get_or_insert_default();
                    // A choice of missing values brings its span with it.
                    if own.contains_key("nulls") {
                        style.remove("connectBelowMs");
                    }
                    style.extend(own.iter().map(|(k, v)| (k.clone(), v.clone())));
                }
            }
            r
        })
        .collect()
}

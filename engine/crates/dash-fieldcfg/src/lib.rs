//! The field resolver and the field format (stub).
use std::collections::BTreeMap;

use dash_units::Unit;

/// The ref and rate of the query that produced a field.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldSource {
    #[serde(rename = "ref")]
    pub query_ref: String,
    pub rate_applied: bool,
}

/// One field of a panel's result.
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

/// Where a line field is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisPlacement {
    Left,
    Right,
    Hidden,
}

/// A field's resolved properties.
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

/// A field's value format.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldFormat {
    pub unit: Unit,
    pub decimals: Option<f64>,
    pub no_value: Option<String>,
}

pub fn resolve_fields(
    vis: &serde_json::Value,
    kind: &str,
    fields: &[FieldInfo],
) -> Vec<ResolvedField> {
    let _ = (vis, kind, fields);
    Vec::new()
}

pub fn format_field(v: Option<f64>, f: &FieldFormat, missing: &str) -> String {
    let _ = (v, f);
    missing.to_owned()
}

pub fn normalise_name(s: &str) -> String {
    s.to_owned()
}

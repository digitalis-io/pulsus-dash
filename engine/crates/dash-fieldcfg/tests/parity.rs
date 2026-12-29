//! unit:field-format-parity (#421; VIZ-057, T28-002, T28-003): the shared corpus
//! `api/fixtures/field-config/` gives the client's `resolveFields` and `formatField` results here
//! too: every `resolve.json` case's `want`, every `format.json` row's `out`, every
//! `mappings.json` text's mapping, and every `regex.json` valid pattern's matches and misses on normalised names.
use dash_fieldcfg::{
    FieldFormat, FieldInfo, FieldMapping, ResolvedField, format_field, resolve_fields, text_looks,
};
use serde_json::{Value, json};

fn rows(name: &str) -> Vec<Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../api/fixtures/field-config")
        .join(name);
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Array(rows)) => rows,
        _ => Vec::new(),
    }
}

/// A fixture value: null, a JSON number or one of the non-finite strings.
fn value(v: &Value) -> Option<f64> {
    match v {
        Value::Null => None,
        Value::Number(n) => n.as_f64(),
        Value::String(s) if s == "Infinity" => Some(f64::INFINITY),
        Value::String(s) if s == "-Infinity" => Some(f64::NEG_INFINITY),
        _ => Some(f64::NAN),
    }
}

#[test]
fn resolve_matches_ts() {
    let cases = rows("resolve.json");
    assert!(cases.len() >= 15, "resolve.json has {} cases", cases.len());
    for c in &cases {
        let name = c["name"].as_str().unwrap_or_default();
        let fields: Vec<FieldInfo> = match serde_json::from_value(c["fields"].clone()) {
            Ok(f) => f,
            Err(e) => panic!("{name}: fields {e}"),
        };
        let want: Vec<ResolvedField> = match serde_json::from_value(c["want"].clone()) {
            Ok(w) => w,
            Err(e) => panic!("{name}: want {e}"),
        };
        let kind = c["kind"].as_str().unwrap_or_default();
        assert_eq!(resolve_fields(&c["vis"], kind, &fields), want, "{name}");
    }
}

#[test]
fn format_matches_ts() {
    let rows = rows("format.json");
    assert!(rows.len() >= 12_000, "format.json has {} rows", rows.len());
    let mapped = rows.iter().filter(|r| !r["mappings"].is_null()).count();
    assert_eq!(mapped, 200);
    let mut bad = Vec::new();
    for r in &rows {
        let f = FieldFormat {
            unit: match serde_json::from_value(r["unit"].clone()) {
                Ok(u) => u,
                Err(e) => panic!("unit {}: {e}", r["unit"]),
            },
            decimals: r["decimals"].as_f64(),
            no_value: r["noValue"].as_str().map(str::to_owned),
            mappings: serde_json::from_value(r["mappings"].clone()).unwrap_or_default(),
        };
        let got = format_field(
            value(&r["v"]),
            &f,
            r["missing"].as_str().unwrap_or_default(),
        );
        let want = r["out"].as_str().unwrap_or_default();
        if got != want {
            bad.push(format!(
                "{} {:?} {:?}: {got:?} != {want:?}",
                r["v"], f.unit, f.decimals
            ));
        }
    }
    assert!(
        bad.is_empty(),
        "{} mismatches, first: {:?}",
        bad.len(),
        &bad[..bad.len().min(10)]
    );
}

#[test]
fn text_mappings_match_ts() {
    let rows = rows("mappings.json");
    assert!(rows.len() >= 10, "mappings.json has {} rows", rows.len());
    for r in &rows {
        let name = r["name"].as_str().unwrap_or_default();
        let list: Vec<FieldMapping> = match serde_json::from_value(r["mappings"].clone()) {
            Ok(m) => m,
            Err(e) => panic!("{name}: mappings {e}"),
        };
        let takes = r["takes"].as_array().cloned().unwrap_or_default();
        let texts: Vec<&str> = takes
            .iter()
            .map(|x| x["text"].as_str().unwrap_or_default())
            .collect();
        for (x, got) in takes.iter().zip(text_looks(&texts, &list)) {
            let want = x["at"]
                .as_u64()
                .and_then(|i| usize::try_from(i).ok())
                .and_then(|i| list.get(i));
            assert_eq!(got, want, "{name}: {}", x["text"]);
        }
    }
}

#[test]
fn regex_corpus_matches_ts() {
    let rows = rows("regex.json");
    assert!(rows.len() >= 33, "regex.json has {} rows", rows.len());
    let selects = |pattern: &str, name: &str| -> bool {
        let vis = json!({"kind": "line", "fields": {"overrides": [
            {"match": {"by": "regex", "pattern": pattern}, "set": {"decimals": 1}}
        ]}});
        let field = FieldInfo {
            key: "k".into(),
            shown_name: name.into(),
            label_text: name.into(),
            labels: Default::default(),
            field_type: "number".into(),
            source: dash_fieldcfg::FieldSource {
                query_ref: "A".into(),
                rate_applied: false,
            },
        };
        resolve_fields(&vis, "line", &[field])
            .first()
            .is_some_and(|f| f.matched_by == [0])
    };
    for r in rows.iter().filter(|r| r["valid"] == json!(true)) {
        let p = r["pattern"].as_str().unwrap_or_default();
        for n in r["matches"].as_array().into_iter().flatten() {
            let n = n.as_str().unwrap_or_default();
            assert!(selects(p, n), "{p:?} must match {n:?}");
        }
        for n in r["misses"].as_array().into_iter().flatten() {
            let n = n.as_str().unwrap_or_default();
            assert!(!selects(p, n), "{p:?} must miss {n:?}");
        }
    }
}

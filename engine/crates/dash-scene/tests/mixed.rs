//! unit:mixed-styles (#565, ADR-0090; T27-003, T27-004, T27-006, T27-010, T27-011, T27-014): a panel
//! whose series have styles of their own.
//!
//! - the groups equal the client's on `engine/fixtures/style-groups.json`;
//! - each series' values are transformed by its own style, each stack apart;
//! - the draw list: fills, areas, bars, strokes, whatever the series' order; one dim layer under a
//!   selection; a hover per axis; the crossfade and the range morph under both data;
//! - the lanes: the same passes, each fill and its marks naming their Line item, the bars picked
//!   first.
#[path = "../../../tests-common/fixture.rs"]
mod fixture;

use std::sync::Arc;

use dash_marks::desc::EmphasisMode;
use dash_marks::{DrawList, MarkItem, OverlayShape};
use dash_scene::style::stack_spec;
use dash_scene::style_groups::style_groups;
use dash_scene::{
    Band, Built, Camera, Fade, LineSpec, OrbitCamera, PlotCamera, Range64, SelectionIn, Theme,
    Viewport, VisSpec, build_frame, emphasise_2d,
};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};
use serde_json::{Value, json};

const W: Range64 = Range64 { lo: 0.0, hi: 100.0 };

fn chunk(id: u64, series: &[&[f64]]) -> Arc<Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(id));
    for (s, vs) in series.iter().enumerate() {
        let step = 100.0 / (vs.len() - 1) as f64;
        let ts: Vec<f64> = (0..vs.len()).map(|k| k as f64 * step).collect();
        let meta = SeriesMeta {
            key_hash: s as u64 + 1,
            labels: vec![("s".to_owned(), s.to_string())].into(),
        };
        assert!(b.push_series(meta, Some(&ts), vs).is_ok());
    }
    Arc::new(b.finish())
}

fn line(spec: &Value) -> LineSpec {
    match VisSpec::from_json(&spec.to_string()) {
        Ok(VisSpec::Line(s)) => s,
        other => panic!("{other:?}"),
    }
}

/// A spec with `style`, both axes and each series' entry (null: none).
fn spec(style: Value, series: &[Value]) -> Value {
    let map: serde_json::Map<String, Value> = series
        .iter()
        .enumerate()
        .filter(|(_, v)| !v.is_null())
        .map(|(s, v)| (format!("{:016x}", s + 1), v.clone()))
        .collect();
    json!({"kind": "line", "title": "T", "unit": {"kind": "none"}, "area": true, "style": style,
           "axes": [{"side": "left"}, {"side": "right"}], "seriesStyle": map})
}

fn viewport(spec: &Value, data: &Arc<Chunk>) -> Viewport {
    let spec = VisSpec::Line(line(spec));
    Viewport {
        id: 1,
        frame_id: None,
        css: dash_scene::Size64 { w: 800.0, h: 240.0 },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(W, &spec)),
        spec,
        data: Some(data.clone()),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    }
}

fn orbit(v: &Viewport) -> Built {
    let Camera::Plot2D(cam) = v.camera else {
        panic!("not 2D")
    };
    let mut v = v.clone();
    v.camera = Camera::Orbit3D(OrbitCamera::default_pose(cam, 800.0 / 240.0, 1.0));
    v.view.p = 1.0;
    build_frame(&v)
}

/// The series of `c` by their place in the data (key 1 is series 0).
fn of(c: &Chunk) -> String {
    c.series
        .iter()
        .map(|m| (m.key_hash - 1).to_string())
        .collect()
}

/// The list's marks by name, a Line item with its series: "Line 03", with its area "Line 03 area".
fn passes(l: &DrawList) -> Vec<String> {
    l.items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { chunk, area, .. } => {
                let a = if area.is_some() { " area" } else { "" };
                Some(format!("Line {}{a}", of(chunk)))
            }
            MarkItem::Fill { .. } => Some("Fill".to_owned()),
            MarkItem::Marks { series: 0, .. } => Some("Points".to_owned()),
            MarkItem::Marks { series, .. } => Some(format!("Marks {series}")),
            MarkItem::Sweep => Some("Sweep".to_owned()),
            _ => None,
        })
        .collect()
}

const UP: &[f64] = &[1.0, 2.0, 3.0, 4.0, 5.0];
const DOWN: &[f64] = &[5.0, 4.0, 3.0, 2.0, 1.0];

fn own(style: Value) -> Value {
    json!({ "own": style })
}

fn right(style: Value) -> Value {
    json!({"axis": "right", "own": style})
}

fn auto() -> Value {
    json!({"fill": "auto", "stack": null})
}

fn filled(opacity: u32) -> Value {
    json!({"fill": {"opacity": opacity, "gradient": "none"}, "stack": null})
}

fn bars() -> Value {
    json!({"fill": "auto", "stack": null, "draw": "bars"})
}

fn dashed() -> Value {
    json!({"fill": null, "stack": null, "dash": [8, 4]})
}

#[test]
fn groups_equal_the_fixture() {
    let rows = fixture::load("style-groups.json");
    assert!(rows.len() >= 5);
    for r in &rows {
        let name = r["case"].as_str().unwrap_or_default();
        let series = r["series"].as_array().cloned().unwrap_or_default();
        let s = line(&spec(r["style"].clone(), &series));
        let is_right: Vec<bool> = series.iter().map(|s| s["axis"] == "right").collect();
        let split = is_right.contains(&true) && is_right.contains(&false);
        let keys: Vec<u64> = (1..=series.len() as u64).collect();
        let got: Vec<Value> = style_groups(&s, &keys, |i| split && is_right[i])
            .iter()
            .map(|g| {
                let on_right = g.series.iter().all(|i| is_right[*i]);
                json!({"side": if on_right { "right" } else { "left" }, "series": g.series})
            })
            .collect();
        assert_eq!(Value::from(got), r["groups"], "{name}");
    }
}

/// T27-004, T27-005: a stack and a sign of their own; the others' values are the data's.
#[test]
fn each_series_values_take_its_own_style() {
    let c = chunk(
        1,
        &[&[1.0, 1.0], &[2.0, f64::NAN], &[3.0, 3.0], &[4.0, 4.0]],
    );
    let pile = json!({"fill": null, "stack": {"mode": "normal", "group": "A"}});
    let s = line(&spec(
        auto(),
        &[
            own(pile.clone()),
            own(json!({"fill": null, "stack": null, "nulls": {"mode": "zero"}})),
            own(pile),
            own(json!({"fill": null, "stack": null, "negateY": true})),
        ],
    ));
    let Some(st) = stack_spec(&s, &c, None, || Some(ChunkId(9))) else {
        panic!("not stacked")
    };
    assert_eq!(st.chunk.series_values(0), [1.0, 1.0]);
    assert_eq!(st.chunk.series_values(1), [2.0, 0.0]);
    assert_eq!(st.chunk.series_values(2), [4.0, 4.0], "on series 0");
    assert_eq!(st.chunk.series_values(3), [-4.0, -4.0]);
    assert!(st.bases[2].is_some() && st.bases[1].is_none() && st.bases[3].is_none());
    assert!(
        st.raw[3].is_nan(),
        "the zeroed sample has no value of its own"
    );
    // The cache: the same styles hit, another own style or none does not.
    let again = stack_spec(&s, &c, Some(&st), || None);
    assert!(again.is_some_and(|a| Arc::ptr_eq(&a, &st)));
    let mut other = s.clone();
    if let Some(e) = other.series_style.get_mut("0000000000000004") {
        e.own = None;
    }
    let Some(o) = stack_spec(&other, &c, Some(&st), || Some(ChunkId(10))) else {
        panic!("not stacked")
    };
    assert_eq!(o.chunk.series_values(3), [4.0, 4.0]);
    // Built without the cache, two maps never share an id.
    let id = |s: &LineSpec| {
        let mut v = viewport(&spec(auto(), &[]), &c);
        v.spec = VisSpec::Line(s.clone());
        build_frame(&v).pick.map(|p| p.chunk.id)
    };
    assert_ne!(id(&s), id(&other));
}

/// §4.3: every fill and area lies under every bar, and those under every line, in one order
/// whatever the series'.
#[test]
fn the_passes_run_over_every_group() {
    let c = chunk(1, &[UP, DOWN, UP, DOWN]);
    let v = viewport(
        &spec(
            auto(),
            &[own(dashed()), own(bars()), Value::Null, right(filled(40))],
        ),
        &c,
    );
    let l = build_frame(&v).list;
    assert_eq!(
        passes(&l),
        [
            "Fill",
            "Sweep",
            "Marks 1",
            "Line 2 area",
            "Marks 1",
            "Line 3"
        ]
    );
    // The automatic area counts every series shown: five have none, and there is no sweep.
    let c5 = chunk(2, &[UP, DOWN, UP, DOWN, UP]);
    let v5 = viewport(&spec(auto(), &[Value::Null, own(bars())]), &c5);
    assert_eq!(passes(&build_frame(&v5).list), ["Marks 1", "Line 0234"]);
    // Without a style of its own a right series is a plain line, at a panel width of 0 too.
    let panel = json!({"fill": {"opacity": 30, "gradient": "none"}, "stack": null, "width": 0});
    let plain = spec(panel, &[Value::Null, json!({"axis": "right"})]);
    let l = build_frame(&viewport(&plain, &chunk(3, &[UP, DOWN]))).list;
    assert_eq!(passes(&l), ["Fill", "Marks 1", "Line 1"]);
    let width = l.items.iter().find_map(|i| match i {
        MarkItem::Line { width_css, .. } => Some(*width_css),
        _ => None,
    });
    assert_eq!(width, Some(dash_tokens::size::CHART_LINE));
}

/// An own style equal to the panel's, and one own style for all, draw the panel's own picture.
#[test]
fn one_style_is_one_item() {
    let c = chunk(1, &[UP, DOWN]);
    let panel = json!({"fill": "auto", "stack": null, "width": 3, "points": "always"});
    let want = build_frame(&viewport(&spec(panel.clone(), &[]), &c)).list;
    assert_eq!(passes(&want), ["Line 01 area", "Points"]);
    for (style, series) in [
        (panel.clone(), vec![Value::Null, own(panel.clone())]),
        (auto(), vec![own(panel.clone()), own(panel.clone())]),
    ] {
        let got = build_frame(&viewport(&spec(style, &series), &c)).list;
        assert_eq!(passes(&got), passes(&want));
        assert_eq!(got.items.len(), want.items.len());
        let widths = |l: &DrawList| -> Vec<f32> {
            l.items
                .iter()
                .filter_map(|i| match i {
                    MarkItem::Line { width_css, .. } => Some(*width_css),
                    _ => None,
                })
                .collect()
        };
        assert_eq!(widths(&got), widths(&want));
    }
}

type Dim = (String, Vec<bool>, Option<u8>, EmphasisMode);

fn dims(l: &DrawList) -> Vec<Dim> {
    l.items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line {
                chunk,
                emphasis: Some(e),
                ..
            } => Some((of(chunk), e.matched.clone(), e.layer, e.mode)),
            _ => None,
        })
        .collect()
}

/// ADR-0032: a selection dims the lines of every group and axis together, a match on either; the
/// matched line's points stay over it.
#[test]
fn a_selection_has_one_dim_layer() {
    let c = chunk(1, &[UP, DOWN, UP]);
    let points = json!({"fill": "auto", "stack": null, "points": "always"});
    let plain = spec(
        points,
        &[Value::Null, Value::Null, json!({"axis": "right"})],
    );
    let mut v = viewport(&plain, &c);
    let mode = EmphasisMode::Selection;
    for (key, left, r) in [
        ("0000000000000001", [true, false], false),
        ("0000000000000003", [false, false], true),
    ] {
        v.selection = Arc::new(SelectionIn::new([key], None, None));
        let l = build_frame(&v).list;
        assert_eq!(
            dims(&l),
            [
                ("01".to_owned(), left.to_vec(), Some(0), mode),
                ("2".to_owned(), vec![r], Some(0), mode)
            ],
            "{key}"
        );
        assert_eq!(passes(&l), ["Line 01", "Line 2", "Sweep", "Points"]);
    }
    // One item is dimmed on its own, as before.
    let mut one = viewport(&spec(auto(), &[]), &c);
    one.selection = v.selection.clone();
    let all = vec![false, false, true];
    assert_eq!(
        dims(&build_frame(&one).list),
        [("012".to_owned(), all, None, mode)]
    );
}

/// T27-014: a hover dims the plain lines of its axis together; a series that replaces its stroke
/// neither starts it nor takes it; the problem pass goes.
#[test]
fn a_hover_dims_its_axis() {
    let c = chunk(1, &[UP, DOWN, UP, DOWN, UP]);
    let wide = json!({"fill": null, "stack": null, "width": 4, "points": "always"});
    let mut s = spec(
        auto(),
        &[
            Value::Null,
            own(wide.clone()),
            own(bars()),
            right(wide),
            json!({"axis": "right"}),
        ],
    );
    s["alerts"] = json!({"problem": ["0000000000000001", "0000000000000003"]});
    let l = build_frame(&viewport(&s, &c)).list;
    let settled = [
        "Marks 1", "Line 0", "Line 1", "Points", "Line 4", "Line 3", "Points",
    ];
    let problem = ["Line 0", "Points"];
    assert_eq!(passes(&l), [&settled[..], &problem[..]].concat());
    let hover = |key: u64| {
        let mut l = l.clone();
        emphasise_2d(&mut l, key, Theme::Dark);
        l
    };
    let mode = EmphasisMode::Hover;
    let on_left = hover(2);
    assert_eq!(
        dims(&on_left),
        [
            ("0".to_owned(), vec![false], Some(0), mode),
            ("1".to_owned(), vec![true], Some(0), mode)
        ]
    );
    // The points of the dimmed axis over its lit line.
    assert_eq!(
        passes(&on_left),
        [
            "Marks 1", "Line 0", "Line 1", "Line 4", "Line 3", "Points", "Sweep", "Points"
        ]
    );
    let on_right = dims(&hover(5));
    assert_eq!(on_right.len(), 2);
    assert!(on_right.iter().all(|d| d.2 == Some(1)), "{on_right:?}");
    // The bars' series: nothing changes.
    assert_eq!(passes(&hover(3)), passes(&l));
    assert!(dims(&hover(3)).is_empty());
}

/// ADR-0039: the data before under the new, each in its series' styles; no area in a crossfade.
#[test]
fn a_range_change_keeps_each_style() {
    let (prev, c) = (chunk(1, &[DOWN, UP, UP]), chunk(2, &[UP, DOWN, DOWN]));
    let s = spec(auto(), &[Value::Null, own(bars()), own(filled(40))]);
    let at = |now_ms: f64, sweep_ms: f64| {
        let mut v = viewport(&s, &c);
        v.fade = Some(Fade {
            prev: prev.clone(),
            prev_fit: None,
            started_ms: 0.0,
            now_ms,
            sweep_ms,
            prev_stacked: None,
        });
        build_frame(&v).list
    };
    let old = ["Points", "Line 0", "Line 2"];
    let new = ["Fill", "Sweep", "Marks 1", "Line 0 area", "Line 2"];
    let fade = at(75.0, 0.0);
    assert_eq!(
        passes(&fade),
        [&old[..], &["Fill", "Marks 1", "Line 0", "Line 2"]].concat()
    );
    let layers: Vec<_> = dims(&fade).into_iter().map(|d| d.2).collect();
    assert_eq!(layers, [Some(1), Some(1), Some(0), Some(0)]);
    // The sweep: the new areas over the lines before.
    let sweep = at(100.0, 400.0);
    assert_eq!(passes(&sweep), [&old[..], &new[..]].concat());
    assert!(dims(&sweep).is_empty());
}

/// §4.4: the lanes' passes: fills and marks before the strokes name their Line item, and the pick
/// reads the bars first (review r3 row 6).
#[test]
fn the_lanes_keep_the_passes() {
    let c = chunk(1, &[UP, DOWN, UP, DOWN]);
    let v = viewport(
        &spec(
            auto(),
            &[Value::Null, own(bars()), right(filled(40)), own(filled(20))],
        ),
        &c,
    );
    let b = orbit(&v);
    assert_eq!(
        passes(&b.list),
        [
            "Fill",
            "Fill",
            "Sweep",
            "Points",
            "Line 0 area",
            "Line 1",
            "Line 3",
            "Line 2"
        ]
    );
    let owners: Vec<_> = b
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Fill { lanes, .. } => lanes.as_ref().map(|l| ("fill", l.owner)),
            MarkItem::Marks { lanes, .. } => lanes.as_ref().map(|l| ("marks", l.owner)),
            _ => None,
        })
        .collect();
    assert_eq!(
        owners,
        [("fill", Some(2)), ("fill", Some(3)), ("marks", Some(1))]
    );
    // Each group on its series' own lanes, which are the natural ones: left, the gap, right.
    let lanes: Vec<_> = b
        .list
        .items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { lanes, .. } => lanes.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(lanes, [vec![0], vec![1], vec![2], vec![4]]);
    let Some(p3) = b.pick.as_ref().and_then(|p| p.three_d.clone()) else {
        panic!("no 3D pick")
    };
    let picks: Vec<_> = p3.items.iter().map(|i| of(&i.chunk)).collect();
    assert_eq!(picks, ["1", "0", "3", "2"]);
    assert!(p3.items[0].marks.is_some());
    // Without an own style nothing names an owner and nothing is swept.
    let plain = orbit(&viewport(
        &spec(filled(30), &[Value::Null, json!({"axis": "right"})]),
        &chunk(2, &[UP, DOWN]),
    ));
    assert_eq!(passes(&plain.list), ["Fill", "Line 0", "Line 1"]);
}

/// T27-004 in the lanes: a total for each stack, none for a pile of one.
#[test]
fn each_stack_has_its_total() {
    let c = chunk(1, &[UP, UP, DOWN, DOWN, UP]);
    let pile = |group: &str| {
        json!({"fill": {"opacity": 40, "gradient": "none"},
               "stack": {"mode": "normal", "group": group}})
    };
    let v = viewport(
        &spec(
            auto(),
            &[
                own(pile("A")),
                own(pile("A")),
                own(pile("B")),
                own(pile("B")),
                own(pile("C")),
            ],
        ),
        &c,
    );
    let totals = orbit(&v)
        .list
        .items
        .iter()
        .filter(|i| {
            matches!(i, MarkItem::Line { colour_slots, .. }
                if colour_slots[..] == [dash_marks::MUTED_SLOT])
        })
        .count();
    assert_eq!(totals, 2);
}

/// Code review B1, 7: every series in the same stack of its own is one style, and has the total that
/// the same stack set on the panel has.
#[test]
fn a_stack_every_series_has_of_its_own_has_its_total() {
    let c = chunk(1, &[UP, UP, UP]);
    let stacked = json!({"fill": null, "stack": {"mode": "normal", "group": "A"}});
    let totals = |s: &Value| {
        orbit(&viewport(s, &c))
            .list
            .items
            .iter()
            .filter(|i| {
                matches!(i, MarkItem::Line { colour_slots, .. }
                    if colour_slots[..] == [dash_marks::MUTED_SLOT])
            })
            .count()
    };
    assert_eq!(totals(&spec(stacked.clone(), &[])), 1);
    let own_all = [
        own(stacked.clone()),
        own(stacked.clone()),
        own(stacked.clone()),
    ];
    let plain = json!({"fill": null, "stack": null});
    assert_eq!(totals(&spec(plain.clone(), &own_all)), 1);
    assert_eq!(totals(&spec(plain, &[])), 0);
}

/// T27-005, T27-006: 0 is the top of the axis with a negated series, and of no other: the same
/// values drawn, negated or the data's own.
#[test]
fn an_axis_hangs_from_0_for_its_own_series() {
    const FAR: &[f64] = &[100.0, 104.0, 101.0];
    const NEG: &[f64] = &[-100.0, -104.0, -101.0];
    let negated = json!({"fill": null, "stack": null, "negateY": true});
    let tops = |data: [&[f64]; 2], series: &[Value]| {
        let Some(p) = build_frame(&viewport(&spec(auto(), series), &chunk(1, &data))).pick else {
            panic!("no pick")
        };
        let second = p.second.as_ref().map(|s| s.axis.domain.hi);
        (p.axis.domain.hi, second)
    };
    let (left, second) = tops(
        [FAR, NEG],
        &[own(negated.clone()), json!({"axis": "right"})],
    );
    assert_eq!(left, 0.0);
    assert!(second.is_some_and(|hi| hi < 0.0), "{second:?}");
    let (left, second) = tops([NEG, FAR], &[Value::Null, right(negated)]);
    assert!(left < 0.0, "{left}");
    assert_eq!(second, Some(0.0));
}

/// T27-006: with own styles each axis shows the unit the host wrote, percent included.
#[test]
fn an_axis_shows_the_unit_it_is_given() {
    let c = chunk(1, &[UP, UP, &[2048.0, 1024.0]]);
    let share = json!({"fill": null, "stack": {"mode": "percent", "group": "A"}});
    let mut s = spec(
        share.clone(),
        &[
            Value::Null,
            Value::Null,
            right(json!({"fill": null, "stack": null})),
        ],
    );
    s["axes"] = json!([{"side": "left", "unit": {"kind": "percent"}},
                       {"side": "right", "unit": {"kind": "suffix", "suffix": "rps"}}]);
    let Some(p) = build_frame(&viewport(&s, &c)).pick else {
        panic!("no pick")
    };
    assert!(p.axis.labels.iter().all(|l| l.text.contains('%')));
    let Some(second) = &p.second else {
        panic!("one axis")
    };
    assert!(second.axis.labels.iter().all(|l| l.text.contains("rps")));
}

/// Code review B1, 1: a right-axis series alone (isolated from the legend) in a percent stack, with
/// no style per series, reads in percent whatever its axis's own unit.
#[test]
fn a_right_series_alone_keeps_percent() {
    let share = json!({"fill": null, "stack": {"mode": "percent", "group": "A"}});
    let mut s = spec(share, &[json!({"axis": "right"})]);
    s["axes"] = json!([{"side": "left"}, {"side": "right", "unit": {"kind": "bytes"}}]);
    let Some(p) = build_frame(&viewport(&s, &chunk(1, &[UP]))).pick else {
        panic!("no pick")
    };
    assert!(!p.axis.labels.is_empty());
    assert!(p.axis.labels.iter().all(|l| l.text.contains('%')));
}

/// The slots of the list's Line items, one list each.
fn slots(l: &DrawList) -> Vec<Vec<u8>> {
    l.items
        .iter()
        .filter_map(|i| match i {
            MarkItem::Line { colour_slots, .. } => Some(colour_slots.clone()),
            _ => None,
        })
        .collect()
}

fn coloured(mut entry: Value, colour: u8) -> Value {
    entry["colour"] = json!(colour);
    entry
}

/// unit:series-colour-engine (T28-004): a colour alone makes no style group and no second axis, and
/// changes nothing but the colours: the passes, the stack and the hover's values are as before.
#[test]
fn a_colour_makes_no_group() {
    let c = chunk(1, &[UP, DOWN, UP]);
    let plain = spec(auto(), &[]);
    let given = spec(
        auto(),
        &[coloured(json!({}), 7), Value::Null, coloured(json!({}), 5)],
    );
    let keys = [1, 2, 3];
    let of_plain = style_groups(&line(&plain), &keys, |_| false);
    assert_eq!(style_groups(&line(&given), &keys, |_| false), of_plain);
    assert_eq!(of_plain.len(), 1);
    let (a, b) = (
        build_frame(&viewport(&plain, &c)),
        build_frame(&viewport(&given, &c)),
    );
    assert_eq!(passes(&a.list), passes(&b.list));
    // Keys 1, 2 and 3 have the slots 1, 2 and 3 of their own.
    assert_eq!(slots(&a.list), [[1, 2, 3]]);
    assert_eq!(slots(&b.list), [[7, 2, 5]]);
    // In 3D the same, where a uniform style drops the per-series map.
    assert_eq!(
        passes(&orbit(&viewport(&plain, &c)).list),
        passes(&orbit(&viewport(&given, &c)).list)
    );
    for s in slots(&orbit(&viewport(&given, &c)).list) {
        assert_eq!(s, [7, 2, 5]);
    }
}

/// T28-004, T27-010: groups of own styles, and a right axis, keep each series' colour; so do the hover's rows.
#[test]
fn colours_hold_over_groups_axes_and_hover() {
    use dash_scene::hover::{HoverAt, hover_at};
    let c = chunk(1, &[UP, DOWN, UP, DOWN]);
    let s = spec(
        auto(),
        &[
            coloured(json!({}), 7),
            coloured(own(dashed()), 0),
            coloured(json!({"axis": "right"}), 5),
            coloured(own(bars()), 6),
        ],
    );
    let v = viewport(&s, &c);
    let built = build_frame(&v);
    let mut of_key = std::collections::BTreeMap::new();
    for i in &built.list.items {
        if let MarkItem::Line {
            chunk,
            colour_slots,
            ..
        } = i
        {
            for (m, slot) in chunk.series.iter().zip(colour_slots) {
                of_key.insert(m.key_hash, *slot);
            }
        }
    }
    assert_eq!(of_key.get(&1), Some(&7));
    assert_eq!(of_key.get(&3), Some(&5));
    // The dashes and the bars are shapes, in their series' colours too.
    let paints = |slot: usize| {
        let want = dash_tokens::series_palette(Theme::Dark)[slot].0;
        built.list.items.iter().any(|i| match i {
            MarkItem::Marks { shapes, .. } => shapes.iter().any(|s| {
                let (OverlayShape::Rect { colour, .. }
                | OverlayShape::Disc { colour, .. }
                | OverlayShape::Segment { colour, .. }) = s;
                colour.0[..3] == want[..3]
            }),
            _ => false,
        })
    };
    assert!(paints(0), "the dashes of key 2");
    assert!(paints(6), "the bars of key 4");
    assert!(!paints(2) && !paints(4), "nothing in the keys' own colours");
    let Some(pick) = built.pick.as_ref() else {
        panic!("no pick")
    };
    let rows: Vec<(String, u8)> = hover_at(pick, HoverAt::Key(2))
        .map(|h| {
            h.rows
                .iter()
                .map(|r| (r.key.clone(), r.colour_index))
                .collect()
        })
        .unwrap_or_default();
    let want: Vec<(String, u8)> = [(1, 7), (2, 0), (3, 5), (4, 6)]
        .iter()
        .map(|(k, n)| (format!("{k:016x}"), *n))
        .collect();
    assert_eq!(rows, want);
    // The bars of series 3 are in its colour, in 2D and on its lane.
    let want = dash_tokens::series_palette(Theme::Dark)[6].0;
    let has = |l: &DrawList| {
        l.items.iter().any(|i| match i {
            MarkItem::Marks { lanes: Some(l), .. } => l.series.iter().any(|s| s[..3] == want[..3]),
            _ => false,
        })
    };
    assert!(has(&orbit(&v).list), "the bars on their lane");
}

/// T27-004: what a stack leaves out is drawn in `category-other`, past the eight of the series.
#[test]
fn the_rest_of_a_stack_is_no_series_colour() {
    let c = chunk(1, &[UP, DOWN]);
    let other = dash_tokens::OTHER_COLOUR;
    let s = spec(
        auto(),
        &[coloured(json!({}), 2), coloured(json!({}), other)],
    );
    let list = build_frame(&viewport(&s, &c)).list;
    let slots: Vec<u8> = (list.items.iter())
        .filter_map(|i| match i {
            MarkItem::Line { colour_slots, .. } => Some(colour_slots.clone()),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(slots, [2, dash_marks::OTHER_SLOT]);
    let grey = list.palette[usize::from(dash_marks::OTHER_SLOT)];
    assert_eq!(grey, dash_tokens::colour::dark::CATEGORY_OTHER);
    assert!(!dash_tokens::SERIES_PALETTE[0].contains(&grey));
}
